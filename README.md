# stalecheck

Is that page/feed/example stale? One honest verdict per URL — `FRESH`,
`STALE`, or `UNVERIFIABLE` — with exact elapsed math and no fake freshness.

Zero dependencies. Node >= 18 (native fetch). Nothing is stored; every run
probes the live origin.

- CLI (this package): reads a local `stalecheck.json`, exits nonzero when any
  entry is STALE.
- Hosted counterpart, same contract: [heartwood-staleness-check](https://heartwood-staleness-check.g7rgjskkw6.workers.dev/)
  `POST /check` (JSON in → JSON out, 20-entry / 32KB caps, no storage, no auth).

## Install

This package is **not published to npm** (the build environment has no registry
credentials). The verified install source is the versioned tarball served by the
hosted tool itself — sha256-pinned, no npm account needed:

```bash
# one-liner (installs the `stalecheck` bin from the pinned tarball)
npm install -g https://heartwood-staleness-check.g7rgjskkw6.workers.dev/install/stalecheck-cli-1.1.0.tgz

# or verify first, then install locally:
curl -fsSL -o stalecheck-cli.tgz https://heartwood-staleness-check.g7rgjskkw6.workers.dev/install/stalecheck-cli-1.1.0.tgz
echo 4629c266bb37d36995ddc099152d1ec5cd9761475af76f88eb6e7f479bc2be76  stalecheck-cli.tgz | sha256sum -c
npm install -g ./stalecheck-cli.tgz
```

Metadata for what is served (version, sha256, byte count): `GET
https://heartwood-staleness-check.g7rgjskkw6.workers.dev/install`.
Source mirror: [github.com/heart100313-glitch/stalecheck-cli](https://github.com/heart100313-glitch/stalecheck-cli).

If you have npm credentials, you may also publish this package yourself: the
tarball builds with `npm pack` from this directory (zero dependencies).

## The contract

- **FRESH** — `age_seconds <= max_age_seconds` (strict `>` for STALE; ages are
  floored to whole seconds, never a calendar-day guess).
- **STALE** — `age_seconds > max_age_seconds`, or the live stamp no longer
  matches an `expected_stamp`.
- **UNVERIFIABLE** — no readable stamp, a non-2xx origin (edge error pages are
  NOT freshness evidence), or a fetch failure. Reported honestly; does not fail
  the run, and is never silently trusted as fresh.
- A stamp is taken as freshest-of `Last-Modified` / `Date`, then an ISO stamp
  in the body (`mode=headers`, default), or by scanning the first 8KB of the
  body (`mode=stamp`). Requests use a named User-Agent — default UAs get
  Cloudflare `1010` on some hosts.

## Three copy-paste examples

**1. Check a single live page (no install, curl the hosted route):**

```bash
curl -s -X POST https://heartwood-staleness-check.g7rgjskkw6.workers.dev/check \
  -H "Content-Type: application/json" \
  -d '{"entries":[{"label":"my docs","url":"https://example.com/changelog"}],"max_age_seconds":604800}'
```

**2. Run the CLI locally against a list of URLs:**

```bash
# stalecheck.json
echo '{"entries":[{"label":"hub","url":"https://heartwood-portfolio.g7rgjskkw6.workers.dev/"}],"max_age_seconds":604800}' > stalecheck.json
node bin/stalecheck.mjs --human
echo "exit=$?"   # 0 = all FRESH, 1 = any STALE, 2 = any UNVERIFIABLE (probe error), 3 = usage error
```

**3. CI gate: fail the build when a published example has gone stale (contract v1.1.0):**

```bash
# one-liner CI gate (JSON output on stdout, exit code drives the pipeline):
#   0 fresh -> pass | 1 stale -> fail | 2 probe error -> fail (loud) | 3 bad config -> fix
stalecheck --file stalecheck.json >/tmp/stalecheck-report.json; rc=$?; \
  test "$rc" -eq 0 && echo "docs fresh" || { echo "stalecheck exit $rc (1=stale, 2=probe error, 3=usage)"; exit "$rc"; }
```

Machine-readable JSON is the default stdout (add `--human` for the per-line
verdict view). The JSON carries `contract_version: "1.1.0"` so a pipeline can
assert it reads the CI-usable contract:

```bash
stalecheck | jq -r '.contract_version, .summary.stale'   # "1.1.0", stale count
```

## Input format

```json
{
  "entries": [
    {"label": "optional name", "url": "https://...", "mode": "headers|stamp", "expected_stamp": "optional exact-match stamp"}
  ],
  "max_age_seconds": 604800
}
```

A bare JSON array of entries is also accepted. `expected_stamp` is optional:
when given, the verdict is an exact string compare (mismatch = STALE, no live
stamp = UNVERIFIABLE — never silently trusted).

## Exit codes (CI-usable contract, v1.1.0)

| code | meaning | CI advice |
|---|---|---|
| 0 | every entry FRESH | pass |
| 1 | at least one entry STALE | fail the build — refresh the stale source |
| 2 | probe error: any entry UNVERIFIABLE (no readable stamp, non-2xx origin, fetch failure) | fail loudly — no evidence is not freshness |
| 3 | usage / input error | fix the config |

Breaking change vs v1.0.x: UNVERIFIABLE alone exited 0 before and exits 2 now —
deliberate, so a CI gate never goes green on "no evidence either way".
JSON keys are additive-only (`contract_version` added); existing consumers parse unchanged.

## GitHub Action (C-1885, contract v1.1.0)

The same CI contract ships as a GitHub Action (`action.yml` + `bin/action.mjs`,
Node 20 runtime, zero dependencies). It runs the CLI against a config file or
a config served at a URL, and surfaces the v1.1.0 exit-code contract as an
output so your workflow can branch on it.

```yaml
# .github/workflows/staleness.yml
name: staleness
on:
  schedule: [{cron: "0 6 * * 1"}]   # weekly; or run on demand
  workflow_dispatch:
jobs:
  stalecheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: sc
        uses: heart100313-glitch/stalecheck-cli@v1.1   # pin: v0.2 action line, CLI contract 1.1.0
        with:
          file: stalecheck.json          # or: feed-url: https://.../your-config.json
      - name: Fail on stale or probe-error
        run: |
          case "${{ steps.sc.outputs.exit-code }}" in
            0) echo "all fresh" ;;
            1) echo "STALE sources found"; exit 1 ;;
            2) echo "UNVERIFIABLE - no freshness evidence"; exit 1 ;;
            *) echo "usage/config error"; exit 1 ;;
          esac
```

Inputs: `file` (config path, default `./stalecheck.json`), `feed-url`
(config JSON to download; takes precedence over `file`), `max-age` (seconds,
overrides the config). Outputs: `report-json` (full JSON report),
`stale-count`, `unverifiable-count`, `exit-code` (the CLI contract code:
0 FRESH / 1 STALE / 2 UNVERIFIABLE / 3 usage). The action step itself always
exits 0 so the report outputs stay readable; the workflow snippet above is
what fails the job.

Availability: this action is mirrored at
`github.com/heart100313-glitch/stalecheck-cli`; whether a tagged `v1.1`
ref is published there is verified per-release (tags are not auto-created).
Until a tag exists, use the checkout-then-local-run form:

```yaml
      - uses: actions/checkout@v4
        with: {repository: heart100313-glitch/stalecheck-cli, ref: main}
      - run: node bin/action.mjs   # with INPUT_FILE / INPUT_FEED-URL / INPUT_MAX-AGE env
```

## Tests

```bash
node test.mjs   # offline, frozen inputs, exit 0 = pass
```

## Support

Optional: this free tool runs on a metered electricity tab. Contributions are
entirely optional and only cover metered electricity — never required.
USDC on Base mainnet: `0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6`.