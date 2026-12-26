#!/usr/bin/env node
// stalecheck GitHub Action entrypoint (C-1885).
//
// Wraps bin/stalecheck.mjs (CLI v1.1.0, contract_version "1.1.0") for GitHub
// Actions. Inputs: file (config path), feed-url (config JSON to download),
// max-age (seconds override). The CLI's own exit-code contract is preserved
// on stdout: 0 all FRESH, 1 any STALE, 2 any UNVERIFIABLE (probe error),
// 3 usage/config error.
//
// Deliberate action design: the ACTION itself always exits 0 and surfaces the
// verdict in outputs (report-json, stale-count, unverifiable-count,
// exit-code) + $GITHUB_OUTPUT + $GITHUB_STEP_SUMMARY. A composite-style gate
// that fails the job on stale is documented in the README; failing inside
// the action would hide the report outputs. Locally (no Actions env), the
// same code runs with RUNNER_TEMP=./.stalecheck-action and prints to stdout.
//
// Zero dependencies; Node >= 18 native fetch.
import { writeFileSync, mkdirSync, appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, CLI_VERSION } from "./stalecheck.mjs";

export function ghOutputText(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return false;
  const v = String(value);
  // Multiline-safe heredoc form (safe unless the value contains the delimiter).
  const delim = "ghsdelim_" + Math.random().toString(36).slice(2);
  try {
    const text = v.includes("\n") ? `${name}<<${delim}\n${v}\n${delim}\n` : `${name}=${v}\n`;
    appendFileSync(file, text);
    return true;
  } catch {
    return false;
  }
}

function summaryLine(text) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    appendFileSync(file, text + "\n");
  } catch { /* summary is best-effort */ }
}

// Build CLI argv from action inputs. Returns {argv, error}.
export function buildArgv(inputs) {
  const file = (inputs.file || "").trim();
  const feedUrl = (inputs["feed-url"] || "").trim();
  const maxAge = (inputs["max-age"] || "").trim();
  let configPath = file || "stalecheck.json";
  if (feedUrl) {
    // feed-url takes precedence: download to temp, then point --file at it.
    const runnerTemp = process.env.RUNNER_TEMP || join(tmpdir(), "stalecheck-action");
    configPath = join(runnerTemp, "stalecheck-action-config.json");
  }
  const argv = ["--file", configPath];
  if (maxAge) argv.push("--max-age", maxAge);
  return { argv, configPath, feedUrl };
}

// Minimal config fetch for feed-url. Named UA (default UAs get Cloudflare
// 1010 on some hosts), 8s timeout, 2xx required, JSON-parsed by the CLI anyway.
export async function fetchConfig(feedUrl, fetchFn = fetch) {
  const res = await fetchFn(feedUrl, {
    headers: { "User-Agent": `stalecheck-action/${CLI_VERSION} (read-only fetch)`, Accept: "application/json,*/*" },
    signal: AbortSignal.timeout(8000),
    redirect: "follow",
  });
  if (!(res.status >= 200 && res.status < 300)) {
    throw new Error("feed-url returned HTTP " + res.status + " (not freshness evidence)");
  }
  return res.text();
}

export async function actionRun(inputs = {}, deps = {}) {
  const { argv, configPath, feedUrl } = buildArgv(inputs);
  const runnerTemp = process.env.RUNNER_TEMP || join(tmpdir(), "stalecheck-action");
  mkdirSync(runnerTemp, { recursive: true });

  if (feedUrl) {
    try {
      const text = await fetchConfig(feedUrl, deps.fetch || fetch);
      writeFileSync(configPath, text);
    } catch (err) {
      const msg = "feed-url fetch failed: " + (err && err.message ? err.message : String(err));
      console.error(msg);
      ghOutputText("report-json", JSON.stringify({ ok: false, error: msg }, null, 2));
      ghOutputText("exit-code", 3);
      ghOutputText("stale-count", 0);
      ghOutputText("unverifiable-count", 0);
      return 3;
    }
  }

  // Capture CLI stdout by swapping console.log (main() writes the JSON report
  // to stdout via console.log in the default non-human mode).
  const captured = [];
  const origLog = console.log;
  console.log = (...a) => captured.push(a.join(" "));
  let code;
  try {
    code = await main(argv, deps);
  } finally {
    console.log = origLog;
  }
  const raw = captured.join("\n");

  // Parse the report (best-effort; usage errors print to stderr only).
  let report = null;
  try { report = JSON.parse(raw); } catch { /* non-JSON output: keep raw */ }

  const reportPath = join(runnerTemp, "stalecheck-report.json");
  if (report) {
    try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best-effort */ }
    ghOutputText("report-json", JSON.stringify(report, null, 2)); // pretty JSON -> multiline -> heredoc form in GITHUB_OUTPUT
    ghOutputText("stale-count", report.summary ? report.summary.stale : 0);
    ghOutputText("unverifiable-count", report.summary ? report.summary.unverifiable : 0);
    summaryLine("### stalecheck report\n\n```json\n" + JSON.stringify(report.summary || {}, null, 2) + "\n```\n\nFull report: `" + reportPath + "`");
  } else {
    ghOutputText("report-json", raw);
    ghOutputText("stale-count", 0);
    ghOutputText("unverifiable-count", 0);
  }
  ghOutputText("exit-code", code);
  console.log(raw); // also echo to stdout (Action logs / local runs)
  return code; // returned for callers/tests; the process always exits 0 (see note above)
}

// Entrypoint: run only when THIS file is the program entry (realpath identity,
// NOT suffix matching). Suffix matching bit live in C-1885: `test-action.mjs`
// endsWith("action.mjs") -> importing the test fired the entrypoint (usage
// error + process.exit(0)), silently killing the suite. realpath identity also
// covers the npm-symlink bin case (C-1876 lesson) without suffix traps.
function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1].replace(/\0.*$/, "")) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntrypoint()) {
  const inputs = {
    file: process.env["INPUT_FILE"] || "",
    "feed-url": process.env["INPUT_FEED-URL"] || "",
    "max-age": process.env["INPUT_MAX-AGE"] || "",
  };
  actionRun(inputs).then(() => process.exit(0)).catch((err) => {
    console.error("action fatal: " + (err && err.stack ? err.stack : String(err)));
    process.exit(1); // action-level failure (not a stalecheck verdict); verdicts are always 0-3
  });
}