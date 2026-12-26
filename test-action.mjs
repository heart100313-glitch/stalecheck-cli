#!/usr/bin/env node
// Offline docker-free simulation of the stalecheck GitHub Action (C-1885).
// Simulates Actions-style env: INPUT_FILE / INPUT_FEED-URL / INPUT_MAX-AGE,
// GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, RUNNER_TEMP — and asserts outputs +
// exit-code passthrough against a FAKE fetch (frozen clock, no network).
// Run: node test-action.mjs   (exit 0 = pass)
import { writeFileSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionRun, buildArgv, fetchConfig, ghOutputText } from "./bin/action.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name + (detail ? " :: " + detail : "")); }
};

// Fake fetch: headers-mode live stamp via Date header; stamp-mode via body ISO.
function fakeFetch(url, opts) {
  const u = String(url);
  if (u === "https://feed.example/config.json") {
    return Promise.resolve(new Response(JSON.stringify({
      entries: [{ label: "docs", url: "https://docs.example/changelog", mode: "stamp" }],
      max_age_seconds: 3600,
    }), { status: 200, headers: { "content-type": "application/json" } }));
  }
  if (u === "https://edge.example/down") {
    return Promise.resolve(new Response("<html>error</html>", { status: 503 }));
  }
  if (u === "https://docs.example/changelog") {
    return Promise.resolve(new Response('{"updated":"' + FRESH_STAMP + '","body":"x"}', { status: 200 }));
  }
  if (u === "https://stale.example/old") {
    return Promise.resolve(new Response('{"updated":"' + STALE_STAMP + '"}', { status: 200 }));
  }
  return Promise.reject(new Error("unmocked " + u));
}

const nowMs = Date.now();
const deps = { fetch: fakeFetch, nowMs };
// Frozen "now" for verdict math: the mock docs stamp is 60s in the past,
// so FRESH needs max_age_seconds >= 60. Never hand-compute elapsed expectations
// against wall-clock (K-1636 lesson) - pin the stamp relative to nowMs.
const FRESH_STAMP = new Date(nowMs - 60_000).toISOString();
const STALE_STAMP = "2020-01-01T00:00:00Z";

// --- Test 1: --file path, fresh entry -> exit 0, report outputs ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  const cfg = join(dir, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ entries: [{ label: "docs", url: "https://docs.example/changelog", mode: "stamp" }], max_age_seconds: 3600 }));
  const code = await actionRun({ file: cfg }, deps);
  ok("fresh run returns CLI exit 0", code === 0, "got " + code);
  ok("RUNNER_TEMP report written", readFileSync(join(process.env.RUNNER_TEMP || join(tmpdir(), "stalecheck-action"), "stalecheck-report.json"), "utf8").includes('"contract_version"'));
  rmSync(dir, { recursive: true });
}

// --- Test 2: stale entry -> exit 1 (passthrough preserved) ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  const cfg = join(dir, "cfg.json");
  writeFileSync(cfg, JSON.stringify([{ label: "old", url: "https://stale.example/old", mode: "stamp" }]));
  const code = await actionRun({ file: cfg }, deps);
  ok("stale run returns CLI exit 1", code === 1, "got " + code);
  rmSync(dir, { recursive: true });
}

// --- Test 3: UNVERIFIABLE (non-2xx origin) -> exit 2 ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  const cfg = join(dir, "cfg.json");
  writeFileSync(cfg, JSON.stringify([{ label: "down", url: "https://edge.example/down" }]));
  const code = await actionRun({ file: cfg }, deps);
  ok("unverifiable run returns CLI exit 2", code === 2, "got " + code);
  rmSync(dir, { recursive: true });
}

// --- Test 4: usage error (bad config) -> exit 3 ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  const cfg = join(dir, "cfg.json");
  writeFileSync(cfg, JSON.stringify([])); // zero entries -> usage error
  const code = await actionRun({ file: cfg }, deps);
  ok("usage error returns CLI exit 3", code === 3, "got " + code);
  rmSync(dir, { recursive: true });
}

// --- Test 5: feed-url download path (takes precedence over file) ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  writeFileSync(join(dir, "cfg.json"), JSON.stringify([{ label: "bad", url: "https://stale.example/old", mode: "stamp" }]));
  const code = await actionRun({ file: join(dir, "cfg.json"), "feed-url": "https://feed.example/config.json" }, deps);
  ok("feed-url config runs and returns 0 (fresh docs)", code === 0, "got " + code);
  rmSync(dir, { recursive: true });
}

// --- Test 6: feed-url fetch failure -> exit 3 with honest error report ---
{
  const code = await actionRun({ "feed-url": "https://feed.example/missing.json" }, deps);
  ok("feed-url fetch failure returns exit 3", code === 3, "got " + code);
}

// --- Test 7: GITHUB_OUTPUT / GITHUB_STEP_SUMMARY wiring ---
{
  const dir = mkdtempSync(join(tmpdir(), "sc-action-"));
  const out = join(dir, "gh_output"), sum = join(dir, "summary");
  process.env.GITHUB_OUTPUT = out; process.env.GITHUB_STEP_SUMMARY = sum;
  writeFileSync(join(dir, "cfg.json"), JSON.stringify({ entries: [{ label: "old", url: "https://stale.example/old", mode: "stamp" }] }));
  await actionRun({ file: join(dir, "cfg.json") }, deps);
  const outText = readFileSync(out, "utf8"), sumText = readFileSync(sum, "utf8");
  ok("GITHUB_OUTPUT carries exit-code=1", /^exit-code=1$/m.test(outText), outText);
  ok("GITHUB_OUTPUT carries stale-count=1", /^stale-count=1$/m.test(outText), outText);
  ok("GITHUB_OUTPUT carries multiline report-json heredoc", outText.includes("report-json<<ghsdelim_"), outText);
  ok("GITHUB_STEP_SUMMARY carries report", sumText.includes("stalecheck report"), sumText);
  delete process.env.GITHUB_OUTPUT; delete process.env.GITHUB_STEP_SUMMARY;
  rmSync(dir, { recursive: true });
}

// --- Test 8: buildArgv precedence + max-age passthrough ---
{
  const a = buildArgv({ file: "x.json", "feed-url": "", "max-age": "60" });
  ok("buildArgv: file mode, max-age appended", a.argv.join(" ") === "--file x.json --max-age 60", a.argv.join(" "));
  const b = buildArgv({ file: "x.json", "feed-url": "https://f/c.json", "max-age": "" });
  ok("buildArgv: feed-url takes precedence, temp config path", b.feedUrl !== "" && b.configPath.includes("stalecheck-action-config.json"), b.configPath);
  const c = buildArgv({});
  ok("buildArgv: default file is stalecheck.json", c.argv[1] === "stalecheck.json", c.argv.join(" "));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);