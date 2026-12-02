# download-router

**English** · [简体中文](README.zh-CN.md)

A multi-route download scheduler for machines where "one download path" is not enough. Zero dependencies, plain Node CLI (`node >= 18`), callable by any agent, script or human.

The point is not to try routes one by one until something works. It measures what each route can actually do on **this** machine, matches all candidates at once, and commits to the fastest one — inside the script, with no model in the loop.

## Why this exists

A normal downloader has one transport. If that transport is broken on your machine, every download fails — and the usual reaction is to retry, switch tools, and burn a few rounds of agent tokens guessing.

Two concrete examples that motivated this:

- Under a reduced-privilege Windows sandbox, `curl`, `PowerShell` and `git` cannot acquire TLS credentials (Schannel returns `SEC_E_NO_CREDENTIALS`), while `node` and `python` download fine through OpenSSL. One broken stack, not a broken network.
- A single route can be technically alive but 5–10× slower than another. Without a baseline there is no way to say "this route is not just slow today, it is below what it can do" — so a scheduler either waits or gives up.

download-router treats both as scheduling problems: measure, compare, pick, degrade, fall back.

## How it works

```
            ┌──────────────────────────────────────────────┐
   URL ───▶ │ 1. detect   environment: tools, proxy, TLS   │
            └───────────────────┬──────────────────────────┘
                                ▼
            ┌──────────────────────────────────────────────┐
            │ 2. baseline  per route × target class, 1 MB  │
            └───────────────────┬──────────────────────────┘
                                ▼
            ┌──────────────────────────────────────────────┐
            │ 3. candidates  routes × {origin, mirrors}    │
            └───────────────────┬──────────────────────────┘
                                ▼
            ┌──────────────────────────────────────────────┐
            │ 4. probe     all candidates, batches of 4    │
            └───────────────────┬──────────────────────────┘
                                ▼
     ┌──────────────────────────┴───────────────────────────┐
     │ 5. verdict: live speed vs route's own baseline        │
     │    ≥ 80% → passing │ < 80% → skipped this task       │
     └──────────────────────────┬───────────────────────────┘
                                ▼
      ┌─────────────────────────┴──────────────────────────┐
      │ 6. download through the fastest passing route       │
      │    nothing passing → ≥50% of baseline, degraded     │
      │    nothing above floor → fallback (manual)          │
      └────────────────────────────────────────────────────┘
```

### 1. Detect

Before anything, the environment is measured rather than assumed:

- which transport binaries exist (`python3`/`python`/`py`, `curl`, `wget`, `aria2c`, `pwsh`/`powershell`, `yt-dlp`, `git`)
- whether the proxy port is listening, and where a proxy core / profile could be found
- whether the **system TLS stack** works at all — a `curl` request to a known HTTPS endpoint decides `full` vs `sandbox` mode

Nothing is hard-coded: every path is config, then `PATH`, then "this route does not exist here".

### 2. Baseline

Each available route samples 1 MB from each target class (overseas / domestic) and records KB/s, timestamp, status and error. The result is one JSON file per privilege mode:

```
~/.download-router/baseline.full.json      # system TLS stack usable
~/.download-router/baseline.sandbox.json   # reduced privileges
```

Baselines are **per route and per class on purpose**: `curl` through a proxy and `python` direct are different measurements, and a domestic mirror is not comparable to a GitHub release.

A baseline expires after 24 hours, or immediately if the mode or proxy state changes. The first download after that re-measures.

### 3–4. Candidates and probing

Candidates are the Cartesian product of:

- **routes** — every transport × direct/proxy that is usable in this environment
- **URL variants** — the original URL, plus mirror forms for known hosts (GitHub acceleration, HF mirror, npm mirror), limited to two mirrors on the node stack

All candidates are probed in batches (4 in flight) with a `Range: bytes=0-1048575` request, so the measurement reflects *this file on this route* instead of a synthetic speed test.

Batching matters: firing eight probes at once makes them compete for the same link and every route looks slow. Four at a time keeps the numbers meaningful.

### 5. Verdict

Each probe result is compared against **that route's own baseline** for the same target class:

| Condition | Verdict |
| --- | --- |
| probe failed | `fail` |
| total size ≤ probe size (small file) | `ok` — exempt from speed judgement |
| live ≥ baseline × 0.8 | `ok` |
| live < baseline × 0.8 | `slow` — this route is skipped **for this task only** |

Two exemptions keep the rule honest:

- **Small files** are never judged on speed. A 710-byte file can only ever be 0.5 KB/s; judging it would reject every route.
- **No baseline** means no comparison; such a route is allowed but ranked below measured ones.

### 6. Download, degrade, fall back

Routes are consumed tier by tier (1 → 4). Within a tier, passing routes are tried fastest-first; a failed download moves to the next one.

When a whole tier has no passing route, the scheduler moves down a tier. When **every** tier fails:

1. Take the fastest route that is still ≥ 50 % of its baseline and use it anyway, marking the result `degraded: true`.
2. If even that is unavailable, return `fallback: true` with the URL, a suggested destination, and what was measured — so a human (or the calling agent) can download it manually instead of guessing.

The download budget is shared across all attempts: one `--timeout` covers probing and every retry, so eight routes cannot each burn a full timeout.

## Routes

A route is a transport stack plus direct/proxy. Availability comes from detection: no aria2c, no aria2 route.

| Tier | Route | Needs | Sandbox |
| --- | --- | --- | --- |
| 1 | `node-direct` / `node-proxy` | built-in https | yes |
| 2 | `python-direct` / `python-proxy` | any Python 3 | yes |
| 3 | `curl-direct/proxy` | curl | **full access only** |
| 3 | `wget-direct/proxy` | wget | yes (OpenSSL builds) |
| 3 | `aria2-direct/proxy` | aria2c | yes |
| 3 | `iwr-direct/proxy` | PowerShell | **full access only** |
| 4 | `bits` | Windows BITS | **full access only** |
| 4 | `yt-dlp` / `git` | the tool | explicit `--special` |

Within a tier, ordering follows the target: **overseas prefers the proxy, domestic prefers direct**.

Special routes are opt-in because they change what "download" means: `yt-dlp` brings its own segment merging and cookie handling, `git clone` produces a working tree rather than a file.

## Mirrors

For known hosts, extra URL variants are matched alongside the origin. A mirror failure never breaks the origin.

| Site | Mirror |
| --- | --- |
| GitHub releases | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` |
| raw.githubusercontent.com | the same + `raw.gitmirror.com` |
| huggingface.co | `hf-mirror.com` |
| registry.npmjs.org | `registry.npmmirror.com` |

## Quick start

```bash
# download into the system Downloads folder
node bin/dl.js https://example.com/file.zip

# or install globally (the command is then `dl-router`)
npm i -g .

# custom destination + checksum
node bin/dl.js <url> --dest ./file.zip --sha256 <hex>

# environment, backends, baseline
node bin/dl.js --status

# re-measure the baseline (after switching networks or proxies)
node bin/dl.js --baseline

# speed-test only, no download
node bin/dl.js --probe <url>
```

Output is JSON by default (`--human` for a one-liner). Exit codes: `0` ok, `1` failed / manual fallback, `2` usage error.

## Configuration

Precedence: **defaults < config file < environment < CLI flags**.

```bash
node bin/dl.js <url> --config ./config.local.json
```

The default config path is `~/.download-router/config.json` (optional); `config.example.json` is the template. Environment: `DL_DEST` / `DL_PROXY` / `DL_PYTHON` / `DL_CURL` / `DL_WGET` / `DL_ARIA2C` / `DL_YTDLP` / `DL_GIT` / `DL_COOKIES` / `DL_HOME` / `DL_TIMEOUT`.

Every host-specific path is empty by default and discovered at runtime. The data directory is probed for writability and falls back to the system temp directory, so a read-only home does not break downloads.

## Data files

| File | Contents |
| --- | --- |
| `baseline.<mode>.json` | per route × class: `{ok, kbps, ms, bytes, status, error, at}` |
| `history.jsonl` | one line per finished task: URL, chosen route, speed, attempts, tier results |

Both live in the data directory (default `~/.download-router`).

## Design notes

- **Probe, then download once.** Racing two full downloads would split the bandwidth and waste disk; probing 1 MB per candidate is enough to rank them.
- **Baselines are per route, not per host.** The same `node` stack is fast direct and slow through a proxy on domestic targets, and the reverse overseas.
- **Mode separation is real.** A sandbox that blocks the system TLS stack is not a "slow network"; measuring it once and skipping those routes saves the probe time entirely.
- **Small files bypass the speed rule** (see above) — otherwise every scheduler run on a config file would look like a failure.
- **Mirror variants are capped** at two mirrors on the node stack. Unbounded mirror lists multiply probe cost without improving selection.

## Known limits

- Under a sandbox, curl / IWR / BITS stay unavailable; that is the permission model, not something this tool can fix.
- Private CAs: Node uses its bundled Mozilla store; set `NODE_EXTRA_CA_CERTS`.
- Cloudflare challenges, JS gates and login pages block plain HTTP clients — use a browser or download manually.
- `shards` is a reserved config slot; multi-connection sharding is off by default.
- yt-dlp needs to be installed and may need cookies; git clone needs reachable remotes.

## Tests

```bash
node test.mjs          # pure logic
node test.mjs --live   # plus one status call and one 1 MB probe
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT