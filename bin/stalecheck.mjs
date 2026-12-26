#!/usr/bin/env node
// stalecheck — portable staleness checker CLI (C-1870 v1.0.0; C-1879 v1.1.0 CI contract).
//
// Reads a local stalecheck.json (or --file path), probes each {label,url}
// entry against its LIVE origin, and reports a per-entry verdict:
//   FRESH | STALE | UNVERIFIABLE
// Exit-code contract (v1.1.0): 0 = all FRESH, 1 = any STALE,
// 2 = any UNVERIFIABLE (probe error), 3 = usage/input error. UNVERIFIABLE is
// still reported honestly per-entry and never silently trusted as fresh; but
// a run with zero evidence exits 2 (v1.0.x exited 0 there — deliberate breaking
// change so CI gates never go green on "no evidence either way", C-1879).
//
// Verdict math is ported from the hosted staleness-check worker
// (heartwood-staleness-check v1.2.0, POST /check): exact elapsed ms floored
// to seconds, STALE only on strict > max_age_seconds, never a calendar-day
// guess (K-1636). No dependencies; Node >=18 native fetch only.
//
// Hosted counterpart (same contract, no local install):
//   https://heartwood-staleness-check.g7rgjskkw6.workers.dev/  POST /check
import { readFileSync } from "node:fs";

export const CLI_VERSION = "1.1.0";
const USER_AGENT = `stalecheck-cli/${CLI_VERSION} (read-only probe)`;
const ENTRY_TIMEOUT_MS = 8000;
const MAX_ENTRIES = 50; // local runs may be larger than the hosted 20-entry cap
const DEFAULT_MAX_AGE_SECONDS = 86400; // 24h default freshness window

const USAGE = `stalecheck — portable staleness checker (FRESH | STALE | UNVERIFIABLE)

Usage:
  stalecheck [--file stalecheck.json] [--max-age <seconds>] [--human]

Input file (default ./stalecheck.json):
  {"entries":[{"label":"optional name","url":"https://...","mode":"headers|stamp"}],
   "max_age_seconds":86400}
  mode=headers (default): freshest of Last-Modified / Date, then ISO stamp in body.
  mode=stamp:            scan first 8KB of the body for an ISO/HTTP-date stamp.

Verdicts (verdict math ported from heartwood-staleness-check v1.2.0):
  FRESH        age_seconds <= max_age_seconds (or future-dated stamp)
  STALE        age_seconds >  max_age_seconds (strict >, exact elapsed seconds)
  UNVERIFIABLE no readable stamp, non-2xx origin, or fetch failure —
               reported honestly; never trusted as fresh (exits 2, not 0)

Output:
  default: machine-readable JSON on stdout (contract_version "1.1.0": {ok, cli, version,
           checked_at, max_age_seconds, summary, results, hosted}); --human: one verdict per line.

Exit code contract (CI-usable, v1.1.0): 0 = every entry FRESH, 1 = at least one STALE,
2 = probe error (any entry UNVERIFIABLE), 3 = usage/input error. UNVERIFIABLE alone -> 2
(v1.0.x exited 0 there — a breaking CI-gate change, deliberate: 'no evidence' must not gate green).
`;

// Pure verdict math (frozen-input testable): exact elapsed ms, floor to seconds.
export function stampVerdict(stampIso, nowMs, maxAgeSeconds) {
  if (!stampIso) return { verdict: "UNVERIFIABLE", age_seconds: null };
  const t = Date.parse(stampIso);
  if (Number.isNaN(t)) return { verdict: "UNVERIFIABLE", age_seconds: null };
  const age = Math.floor((nowMs - t) / 1000);
  if (age < 0) return { verdict: "FRESH", age_seconds: age }; // future-dated: honest negative age
  return { verdict: age > maxAgeSeconds ? "STALE" : "FRESH", age_seconds: age };
}

// Extract a stamp from a body string. Pure. {stamp, source, error} or honest nulls.
export function extractStamp(text) {
  if (typeof text !== "string" || text.length === 0) return { stamp: null, source: null, error: "empty body" };
  const m = text.slice(0, 2000).match(/"((?:\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)"/);
  if (m) {
    const t = Date.parse(m[1].replace(" ", "T"));
    if (!Number.isNaN(t)) return { stamp: m[1], source: "iso_in_body", error: null };
  }
  const head = text.slice(0, 200).trimStart();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(head)) {
    const cand = head.split(/\s+/)[0].replace(" ", "T");
    if (!Number.isNaN(Date.parse(cand))) return { stamp: cand, source: "iso_line_start", error: null };
  }
  const httpDates = text.match(/[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT/g);
  if (httpDates) {
    for (const d of httpDates) {
      if (!Number.isNaN(Date.parse(d))) return { stamp: d, source: "http_date", error: null };
    }
  }
  return { stamp: null, source: null, error: "no readable stamp in body" };
}

async function checkEntry(entry, nowMs, maxAgeSeconds, fetchFn = fetch) {
  const base = { label: entry.label || entry.url, url: entry.url };
  let res;
  try {
    res = await fetchFn(entry.url, {
      headers: { "User-Agent": USER_AGENT, Accept: "*/*" }, // named UA: default UAs get Cloudflare 1010 on some hosts
      signal: AbortSignal.timeout(ENTRY_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (err) {
    return { ...base, http_status: null, live_stamp: null, stamp_source: null, age_seconds: null, verdict: "UNVERIFIABLE", reason: "fetch failed: " + (err && err.message ? err.message : String(err)) };
  }
  const originOk = res.status >= 200 && res.status < 300; // edge error pages are not freshness evidence
  if (entry.mode === "stamp") {
    const text = (await res.text().catch(() => "")).slice(0, 8192);
    const ex = extractStamp(text);
    const v = originOk ? stampVerdict(ex.stamp, nowMs, maxAgeSeconds) : { verdict: "UNVERIFIABLE", age_seconds: null };
    const reason = !originOk ? "origin returned HTTP " + res.status + " - edge error pages are not freshness evidence" : (ex.error ? ex.error : null);
    return { ...base, http_status: res.status, live_stamp: originOk ? ex.stamp : null, stamp_source: originOk ? ex.source : null, age_seconds: v.age_seconds, verdict: v.verdict, ...(reason ? { reason } : {}) };
  }
  // default mode=headers: freshest of Last-Modified / Date, then ISO-in-body (origin 2xx only)
  let stampIso = null, source = null, ex = null;
  if (originOk) {
    const lm = res.headers.get("last-modified");
    const dt = res.headers.get("date");
    stampIso = lm && !Number.isNaN(Date.parse(lm)) ? lm : (dt && !Number.isNaN(Date.parse(dt)) ? dt : null);
    source = stampIso ? "last_modified_or_date" : null;
    if (!stampIso) {
      ex = extractStamp(await res.text().catch(() => ""));
      stampIso = ex.stamp;
      source = ex.source;
    }
  }
  const v = originOk ? stampVerdict(stampIso, nowMs, maxAgeSeconds) : { verdict: "UNVERIFIABLE", age_seconds: null };
  const reason = !originOk ? "origin returned HTTP " + res.status + " - edge error pages are not freshness evidence" : (!stampIso ? (ex && ex.error ? ex.error : "no readable stamp in headers or body") : null);
  return { ...base, http_status: res.status, live_stamp: originOk ? stampIso : null, stamp_source: source, age_seconds: v.age_seconds, verdict: v.verdict, ...(reason ? { reason } : {}) };
}

function parseArgs(argv) {
  let file = "stalecheck.json", maxAge = null, human = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--human") human = true;
    else if (a === "--file") file = argv[++i] || file;
    else if (a === "--max-age") maxAge = Number(argv[++i]);
    else return { error: "unknown argument: " + a };
  }
  if (maxAge !== null && (!Number.isFinite(maxAge) || maxAge < 0 || Math.floor(maxAge) !== maxAge)) {
    return { error: "--max-age must be a non-negative integer" };
  }
  return { file, maxAge, human };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const args = parseArgs(argv);
  if (args.help) { console.log(USAGE); return 0; }
  if (args.error) { console.error(args.error + "\n" + USAGE); return 3; }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(args.file, "utf8"));
  } catch (err) {
    console.error("cannot read " + args.file + ": " + err.message + "\n" + USAGE);
    return 3;
  }
  const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.entries) ? parsed.entries : null);
  if (!entries || entries.length === 0) {
    console.error("input must be a JSON array of entries or {entries:[...]} with >=1 entry");
    return 3;
  }
  if (entries.length > MAX_ENTRIES) { console.error("too many entries: max " + MAX_ENTRIES); return 3; }
  let maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS;
  if (!Array.isArray(parsed) && parsed.max_age_seconds !== undefined) {
    const n = Number(parsed.max_age_seconds);
    if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) { console.error("max_age_seconds must be a non-negative integer"); return 3; }
    maxAgeSeconds = n;
  }
  const nowMs = deps.nowMs !== undefined ? deps.nowMs : Date.now();
  const results = [];
  for (const e of entries) { // sequential: polite to origins, no bursts
    if (!e || typeof e !== "object" || typeof e.url !== "string" || !/^https?:\/\/.+/i.test(e.url)) {
      console.error("every entry needs an http(s) url");
      return 3;
    }
    const mode = e.mode === undefined ? "headers" : String(e.mode);
    if (mode !== "headers" && mode !== "stamp") { console.error('mode must be "headers" or "stamp"'); return 3; }
    results.push(await checkEntry({ label: e.label, url: e.url, mode }, nowMs, maxAgeSeconds, fetchFn));
  }

  const stale = results.filter((r) => r.verdict === "STALE").length;
  const unverifiable = results.filter((r) => r.verdict === "UNVERIFIABLE").length;

  if (args.human) {
    for (const r of results) {
      console.log(`${r.verdict.padEnd(12)} ${r.label}  (HTTP ${r.http_status ?? "ERR"}${r.age_seconds !== null ? ", age " + r.age_seconds + "s" : ""}${r.reason ? ", " + r.reason : ""})`);
    }
    console.log(`\n${results.length} entries: ${results.length - stale - unverifiable} FRESH, ${stale} STALE, ${unverifiable} UNVERIFIABLE`);
  } else {
    console.log(JSON.stringify({
      ok: stale === 0,
      cli: "stalecheck", version: CLI_VERSION,
      contract_version: "1.1.0", // C-1879: stable CI contract - exit codes 0/1/2/3 (see USAGE), JSON keys additive-only
      checked_at: new Date(nowMs).toISOString(),
      max_age_seconds: maxAgeSeconds,
      summary: { entries: results.length, fresh: results.length - stale - unverifiable, stale, unverifiable, stale_any: stale > 0 },
      results,
      hosted: "same contract hosted at https://heartwood-staleness-check.g7rgjskkw6.workers.dev/ (POST /check)",
    }, null, 2));
  }
  // v1.1.0 exit-code contract (C-1879): 0 fresh, 1 stale, 2 probe error (any
  // UNVERIFIABLE), 3 usage. v0.1.x/v1.0.x exited 0 when UNVERIFIABLE alone — that
  // silently green-lit CI on 'no evidence either way'; the breaking change is deliberate.
  if (stale > 0) return 1;
  if (unverifiable > 0) return 2;
  return 0;
}

// bin entrypoint. Run this file as a program (NOT via `import`/`node -e`) to start the CLI.
// Guard is argv-path based, NOT endsWith("stalecheck.mjs"): when installed via
// `npm install -g <tarball>`, the bin is a symlink /usr/local/bin/stalecheck ->
// .../bin/stalecheck.mjs, and argv[1] is the symlink path, which does not end in
// .mjs — the old guard silently no-oped (exit 0, no output). This bit live on the
// first self-hosted install proof (C-1876, cycle 12074).
if (process.argv[1]) {
  const p = process.argv[1].replace(/\0.*$/, "");
  if (p.endsWith("stalecheck") || p.endsWith("stalecheck.mjs")) {
    main().then((code) => process.exit(code));
  }
}