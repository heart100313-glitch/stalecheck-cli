// Offline test suite for stalecheck CLI (mocked fetch, frozen inputs — K-1636).
// node worker/stalecheck-cli/test.mjs   (exit 0 = pass)
import { stampVerdict, extractStamp, CLI_VERSION } from "./bin/stalecheck.mjs";

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; }
  else { fail++; console.error("FAIL: " + name); }
}

// --- stampVerdict: exact elapsed math, floors, strict > (K-1636) ---
const NOW = Date.parse("2026-12-26T00:00:00Z");
const v1 = stampVerdict("2026-12-25T00:00:00Z", NOW, 86400);
ok(v1.verdict === "FRESH" && v1.age_seconds === 86400, "exactly at max_age = FRESH (strict >)");
const v2 = stampVerdict("2026-12-24T23:59:59Z", NOW, 86400);
ok(v2.verdict === "STALE" && v2.age_seconds === 86401, "1s over max_age = STALE");
const v3 = stampVerdict("2026-12-26T12:00:00Z", NOW, 86400);
ok(v3.verdict === "FRESH" && v3.age_seconds < 0, "future-dated stamp = FRESH, honest negative age");
const v4 = stampVerdict(null, NOW, 86400);
ok(v4.verdict === "UNVERIFIABLE" && v4.age_seconds === null, "null stamp = UNVERIFIABLE, never a guess");
const v5 = stampVerdict("not-a-date", NOW, 86400);
ok(v5.verdict === "UNVERIFIABLE", "malformed stamp = UNVERIFIABLE");
// floor not round: 86400.9s of age must still be FRESH at max_age 86400... floor(86400.9)=86400
const v6 = stampVerdict(new Date(NOW - 86400900).toISOString(), NOW, 86400);
ok(v6.verdict === "FRESH" && v6.age_seconds === 86400, "age floors to whole seconds");

// --- extractStamp: ISO-in-quoted, ISO line start, HTTP-date, honest nulls ---
const e1 = extractStamp('{"last_verified": "2026-12-26T01:46:00Z", "x": 1}');
ok(e1.stamp === "2026-12-26T01:46:00Z" && e1.source === "iso_in_body", "quoted ISO extracted");
const e2 = extractStamp("2026-12-26T07:00:00Z\nrest of plain text");
ok(e2.stamp === "2026-12-26T07:00:00Z" && e2.source === "iso_line_start", "bare ISO line start extracted");
const e3 = extractStamp("cached Sat, 26 Dec 2026 08:33:15 GMT more text");
ok(e3.source === "http_date", "HTTP-date extracted");
const e4 = extractStamp("no dates here at all");
ok(e4.stamp === null && e4.error, "no stamp -> honest null + error");
const e5 = extractStamp("");
ok(e5.stamp === null, "empty body -> honest null");

// --- version pin ---
ok(CLI_VERSION === "1.1.0", "CLI_VERSION pin 1.1.0 (must match package.json + worker embed, K-0176)");

// --- v1.1.0 exit-code contract (C-1879): main() returns 0/1/2/3 on mocked fetch ---
// Injected deps (fetch/nowMs) make this fully offline; frozen timestamps per K-1636.
const cli = await import("./bin/stalecheck.mjs");
import { writeFileSync } from "node:fs";
const NOW2 = Date.parse("2026-12-26T00:00:00Z");
const mockFetch = async (url, opts) => {
  if (url === "https://fresh.example/") {
    return { status: 200, headers: new Map([["date", "2026-12-26T00:00:00Z"]]), text: async () => "body" };
  }
  if (url === "https://old.example/") {
    return { status: 200, headers: new Map([["date", "2020-01-01T00:00:00Z"]]), text: async () => "body" };
  }
  if (url === "https://down.example/") throw new Error("network down");
  return { status: 503, headers: new Map(), text: async () => "<html>error</html>" };
};
function runMain(args) {
  writeFileSync("/tmp/sc-input.json", JSON.stringify({ entries: args.entries, max_age_seconds: 86400 }));
  return cli.main(["--file", "/tmp/sc-input.json"], { fetch: mockFetch, nowMs: NOW2 });
}
const rcFresh = await runMain({ entries: [{ url: "https://fresh.example/" }] });
ok(rcFresh === 0, "exit 0: all FRESH");
const rcStale = await runMain({ entries: [{ url: "https://old.example/" }] });
ok(rcStale === 1, "exit 1: any STALE");
const rcUnverifiable = await runMain({ entries: [{ url: "https://down.example/" }] });
ok(rcUnverifiable === 2, "exit 2: probe error (UNVERIFIABLE) — v1.0.x exited 0 here (breaking, C-1879)");
const rcMixed = await runMain({ entries: [{ url: "https://down.example/" }, { url: "https://old.example/" }] });
ok(rcMixed === 1, "exit 1 beats 2: stale outranks probe error");
const rcUsage = await cli.main(["--nope"], {});
ok(rcUsage === 3, "exit 3: usage error");

// --- checkEntry helpers (mocked fetch fixture, reused above) ---
const mockedFetch = async (url, opts) => {
  if (url === "https://ok.example/") {
    return {
      status: 200,
      headers: new Map([["last-modified", "Wed, 21 Oct 2026 07:28:00 GMT"]]),
      text: async () => "body",
    };
  }
  if (url === "https://gone.example/") {
    return { status: 404, headers: new Map(), text: async () => "<html>error page</html>" };
  }
  throw new Error("network down");
};
ok(typeof cli.stampVerdict === "function" && typeof cli.extractStamp === "function", "pure functions exported for testability");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);