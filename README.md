# download-router

**English** · [简体中文](README.zh-CN.md)

A multi-route download scheduler. **Zero dependencies**, plain Node CLI (`node >= 18`), usable by any agent, script or human — plus an optional DSH plugin entry.

No more trial and error. Measure a baseline once, then match **all available routes at the same time**, keep the fastest one that does not fall behind, degrade a tier when nothing qualifies, and fall back to a manual download when everything fails. All of it runs inside the script: **no model reasoning in the loop** — one call, one result.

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

## Routes

A route is a transport stack plus direct/proxy. Availability comes from detection: no aria2c, no aria2 route.

| Tier | Route | Needs | Sandbox |
| --- | --- | --- | --- |
| 1 | `node-direct` / `node-proxy` | built-in https | yes |
| 2 | `python-direct` / `python-proxy` | any Python 3 | yes |
| 3 | `curl-direct/proxy` | curl | **full access only** (system TLS stack cannot acquire credentials under a low-integrity sandbox) |
| 3 | `wget-direct/proxy` | wget | yes (OpenSSL builds) |
| 3 | `aria2-direct/proxy` | aria2c | yes |
| 3 | `iwr-direct/proxy` | PowerShell | **full access only** |
| 4 | `bits` | Windows BITS | **full access only** |
| 4 | `yt-dlp` / `git` | the tool | explicit `--special` |

Within a tier, ordering follows the target: **overseas prefers the proxy, domestic prefers direct**.

## Mirrors

Extra candidates for known hosts (matched alongside the origin; a mirror failure never breaks the origin):

| Site | Mirror |
| --- | --- |
| GitHub releases | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` |
| raw.githubusercontent.com | the same + `raw.gitmirror.com` |
| huggingface.co | `hf-mirror.com` |
| registry.npmjs.org | `registry.npmmirror.com` |

Disable with `--no-mirrors`.

## Baseline and verdicts

On first run (and whenever the environment changes) each usable route samples 1 MB against each target class:

- live speed **< baseline × 0.8** → that route fails this round, move to the next tier;
- every tier fails → take the fastest route **≥ baseline × 0.5**, mark the result `degraded`;
- nothing reaches the floor → `fallback: true` with the URL and a suggested destination.

Small files (total size ≤ probe size) are exempt from the speed test — 710 B can only ever be 0.5 KB/s.

Baselines expire after 24 hours; switching mode or toggling the proxy also forces a re-measure. Tune with `failRatio` / `floorRatio` / `baselineTtlHours`.

## Two modes

Baselines are stored per privilege mode:

- `baseline.full.json` — full access, every route usable.
- `baseline.sandbox.json` — reduced privileges (Low Integrity on Windows): the system TLS stack is unusable, only OpenSSL-based routes run.

The mode is detected (can curl reach HTTPS?), never guessed.

## Configuration

Precedence: **defaults < config file < environment < CLI flags**.

```bash
node bin/dl.js <url> --config ./config.local.json
```

The default config path is `~/.download-router/config.json` (optional); `config.example.json` is the template. Environment: `DL_DEST` / `DL_PROXY` / `DL_PYTHON` / `DL_CURL` / `DL_WGET` / `DL_ARIA2C` / `DL_YTDLP` / `DL_GIT` / `DL_COOKIES` / `DL_HOME` / `DL_TIMEOUT`.

**Every host-specific path is left empty for auto-discovery**: `python` tries `python3` / `python` / `py -3`; the proxy core is only looked up in config and `PATH` (`mihomo` / `clash` / `sing-box`) — no hard-coded drive letters. Moving to another machine needs no code change.

## DSH plugin

`dsh/index.js` is a thin wrapper: it registers `download` / `download_status` / `download_baseline`, spawns the same CLI, and hands results back through a file. Install:

```json
// profile package.json
"dependencies": { "dsh-download-router": "link:/path/to/dsh-download-router" },
"dsh": { "profile": { "bundles": ["...", "dsh-download-router"] } }
```

The bundled `cordis.patch.yml` contains generic defaults only; machine-specific paths (core binary, subscription file) belong in the **profile patch**, not in the repository.

## Known limits

- Under a sandbox, curl / IWR / BITS are permanently unavailable; that is the permission model, not something this tool can fix.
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