# download-router

**English** · [简体中文](README.zh-CN.md)

A download scheduler. You give it a link; it picks the fastest route that works and downloads the file — no trying one route after another, by you or by an AI agent.

Zero dependencies. Plain Node, nothing to install. Anything can call it: an agent, a script, or you at the command line.

## What it does

Your computer has more than one way to download something: node, python, curl, wget, aria2c, PowerShell, BITS — each one either direct or through a proxy.

Three things go wrong with that:

- **Every machine is different.** A route that works on someone else's laptop may be dead on yours.
- **The same route changes day to day.** It may still work, just far slower than usual.
- **One stuck route does not mean the network is broken.** Another route might download the same file in seconds.

A normal downloader has one route. When that route is broken, nothing works, and you retry and switch tools and waste time.

download-router does something simpler: look at which routes this machine has, measure how fast each one is, try them all when a download comes in, and use only the fastest.

## Why it exists

Two real cases:

**The route was broken, not the network.**
Inside a reduced-privilege Windows sandbox, `curl`, `PowerShell` and `git` failed with `SEC_E_NO_CREDENTIALS` — while `node` and `python` downloaded the same file fine. The network was healthy; a few routes on that machine were not.

**The route worked, but far too slowly.**
A route being alive says nothing about whether it is doing well. Without a reference number you cannot tell "slow today" from "five times slower than it should be".

Both are solved the same way: measure, compare, pick, switch if needed.

## How it picks a route

```
you give it a link
   ↓
1. see which routes this machine can use
   ↓
2. measure each one (grab 1 MB and time it)
   ↓
3. when downloading, try all usable routes (4 at a time, not all at once)
   ↓
4. compare: keep the fast ones, skip the slow ones for this task
   ↓
5. download through the fastest one
   ↓
6. nothing fast enough? use the fastest one anyway (marked degraded).
   Even that fails? tell you "can't do it" and hand back the link
```

### 1. See what this machine has

No guessing — it checks:

- which tools exist (python, curl, wget, aria2c, yt-dlp, git …)
- whether the proxy port is listening
- whether the system's TLS stack works at all (one https request decides)

Nothing is hard-coded: check the config, then the system path, and if neither has it, that route does not exist here.

### 2. Measure each route

Every usable route grabs 1 MB from each kind of target and records speed, time and status.

Results are stored separately for each mode:

```
~/.download-router/baseline.full.json      normal permissions
~/.download-router/baseline.sandbox.json   restricted environment
```

Why separate? In a restricted environment the system TLS stack is unusable, so several routes are simply missing and the rest behave differently.

**Why per route, not per site?** The same route is fast for domestic files and slow for overseas ones, and the other way round. Mixed together, the number tells you nothing.

Measurements expire after 24 hours, or as soon as you switch mode or proxy.

### 3. Try them all — but not at once

Candidates are:

- **routes**: every tool this machine can use, direct or through the proxy
- **addresses**: the original link plus a few known mirrors (GitHub acceleration, HF mirror, npm mirror)

Every candidate gets a quick test — **four at a time, not eight**.

Why? Eight probes at once fight over the same bandwidth, so every route looks slow and the numbers are junk. Four at a time keeps them meaningful.

### 4. Compare: fast enough or too slow

Each result is compared with **that route's own baseline**:

| Case | Verdict |
| --- | --- |
| could not connect | this route fails |
| file smaller than the sample | passes — speed is not judged |
| now ≥ 80% of before | passes |
| now < 80% of before | skipped for this task |

Two exceptions keep the rule sane:

- **Tiny files are not judged on speed.** A 710-byte file can only ever do 0.5 KB/s. Judged on speed, every route would fail.
- **Routes never measured are not compared.** They may be used, but rank behind measured ones.

### 5. Download through the fastest

Routes are tried in tiers, top to bottom. Within a tier, passing routes are tried fastest first; if one fails, the next one gets a shot.

### 6. When nothing is fast enough

Two outcomes:

- **Something is slow but not terrible (≥ 50% of its baseline)**: use the fastest of those and mark the result `degraded`, so you know it was a compromise.
- **Nothing reaches even that**: return `fallback` with the link, a suggested path, and what was tried. You download it yourself — no guessing.

The time budget is shared too: one `--timeout` covers the probing and every retry, so eight routes cannot each burn a full timeout.

## Which routes it can use

A route is one tool plus direct or proxy. Whether it exists depends on what the machine has.

| Tier | Route | Needs | Works in a sandbox? |
| --- | --- | --- | --- |
| 1 | node direct / proxy | Node's built-in https | yes |
| 2 | python direct / proxy | any Python 3 | yes |
| 3 | curl direct / proxy | curl | **only with full permissions** |
| 3 | wget direct / proxy | wget | yes (OpenSSL builds) |
| 3 | aria2c direct / proxy | aria2c | yes |
| 3 | PowerShell direct / proxy | PowerShell | **only with full permissions** |
| 4 | BITS | built into Windows | **only with full permissions** |
| 4 | yt-dlp / git | the tool | you must ask for it |

Inside a tier it depends on where the file lives: **overseas prefers the proxy, domestic prefers direct**.

`yt-dlp` and `git` must be asked for, because they change what "download" means: yt-dlp merges video segments, git fetches a whole folder instead of one file.

BITS does not support range probes, so it never appears among regular candidates; only with full permissions on Windows, after every other route has failed, it is tried once as a last resort.

**Default public-safe mode** (`allowPrivateHosts: false`): every A/AAAA answer is resolved and checked against the CIDR block lists; node direct/proxy, python direct and curl direct pin the connection to validated IPs (proxy CONNECT also uses the validated IP). python/curl proxy paths and wget, aria2c, PowerShell and BITS cannot guarantee connection binding, so they are disabled by default; set `security.allowPrivateHosts: true` explicitly for local/private-network use. Redirects are re-resolved and validated at every hop; a Location pointing to localhost, a private range or a non-http(s) scheme is rejected.

## Mirrors

For a few known sites it also tries mirror addresses. A dead mirror never breaks the original.

| Site | Mirror |
| --- | --- |
| GitHub releases | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` |
| raw.githubusercontent.com | the same, plus `raw.gitmirror.com` |
| huggingface.co | `hf-mirror.com` |
| registry.npmjs.org | `registry.npmmirror.com` |

## Use it

```bash
# download into the system Downloads folder
node bin/dl.js https://example.com/file.zip

# or install globally (command `dl-router`; the npm package is `multiroute-dl`)
npm i -g multiroute-dl

# pick a location, verify the checksum
node bin/dl.js <url> --dest ./file.zip --sha256 <hex>

# an existing target is refused by default; explicitly allow replacing a single file
node bin/dl.js <url> --dest ./file.zip --overwrite

# what does this machine look like right now?
node bin/dl.js --status

# measure again (after changing networks or proxy)
node bin/dl.js --baseline

# speed test only, no download
node bin/dl.js --probe <url>
```

JSON by default (easy for machines). Add `--human` for one line.

Exit codes: `0` ok, `1` failed or you need to download it yourself, `2` bad arguments. Existing targets are refused by default with `DESTINATION_EXISTS` (no probing, no overwrite); only explicit `--overwrite` replaces a single file (an existing git repository keeps explicit fetch semantics). A requested `--sha256` that is missing or cannot be computed is no longer treated as success; `verified: true` is returned only when the actual digest matches.

## Install as a Codex plugin

The repository root is a Codex plugin: `.codex-plugin/plugin.json` declares it and `skills/download-router/SKILL.md` teaches Codex to call the bundled CLI. Install a plugin archive whose root contains `.codex-plugin/` and `skills/` through Codex's plugin archive installer (`Customize → Plugins`). Use a ZIP with the plugin files directly at the archive root; that layout is the most reliable. GitHub's source "Download ZIP" adds one top-level `download-router-main/` folder, which some Codex versions do not accept as a plugin root — if yours rejects it, rebuild the ZIP so `.codex-plugin/`, `skills/`, `bin/`, `lib/`, `package.json` and the other top-level files sit directly at the archive root.

The skill runs the bundled `bin/dl.js` with Node 18+, so no npm install is needed. It keeps downloads inside the current workspace by default; downloading outside it requires the session itself to have that permission. Once the plugin is enabled, ask Codex to download a file and it will pick a working route instead of retrying curl/wget/node by hand.

## Configuration

Priority: **defaults < config file < environment < command line**.

```bash
node bin/dl.js <url> --config ./config.local.json
```

The default config is `~/.download-router/config.json` (optional); see `config.example.json`. Environment: `DL_DEST` / `DL_PROXY` / `DL_PYTHON` / `DL_CURL` / `DL_WGET` / `DL_ARIA2C` / `DL_YTDLP` / `DL_GIT` / `DL_COOKIES` / `DL_HOME` / `DL_TIMEOUT`.

Every machine-specific path is empty by default and found at runtime. The data folder is first confined to
a root the host allows, then checked for writability; a read-only session writes nothing at all (not even
the temp file that probes writability).

### Safety gate

Two checks run before any download (`lib/guard.js`):

- **Target URL** — http/https only. `localhost` and the full special-purpose CIDR sets are refused by default (IPv4 private/CGNAT/loopback/link-local/documentation/benchmarking/multicast/reserved; IPv6 unspecified/loopback/ULA/full `fe80::/10` link-local/NAT64/6to4/Teredo/documentation/multicast; IPv4-mapped addresses are judged by their embedded IPv4). The runtime resolves every A/AAAA answer and rejects on any special-purpose address or DNS failure (fail closed); validated addresses are pinned for the connection. Downloading from a private host needs `security.allowPrivateHosts: true`.
- **Destination path** — normalised and symlink-resolved, then it must sit inside an allowed root. `../` escapes and drive changes are refused. The allowed roots come from the permission ceiling below; `security.allowedDestRoots` can only narrow them.

A failed check means no probing and no writing — the call returns `blocked: true` with the reason.

```json
{
  "security": {
    "allowPrivateHosts": false,
    "allowedDestRoots": ["D:/downloads"]
  }
}
```

### Permission ceiling

Where it may write is decided by the **host**, not by arguments (`lib/permission.js`):

| Host mode | Download | Speed test (writes a baseline) |
| --- | --- | --- |
| `read-only` | refused: no probing, no writing | refused: a baseline is a file too |
| `workspace-write` | workspace / extra granted dirs only; the data dir moves inside | allowed; the baseline lands inside as well |
| `danger-full-access` | configured allow-list + host writable roots | allowed |

- Two sources only: an explicit `permission` (the DSH adapter reads it from the host service, in-process)
  or the environment (`DSH_PERMISSION_MODE` / `DSH_WORKSPACE_ROOT`, also `DL_HOST_MODE` / `DL_HOST_ROOTS`).
  A `permission` block in the config **file** is ignored — a config file anyone can edit is not a
  permission source.
- Neither source available → treated as read-only, never assumed to be full access.
- `--mode full` only applies when the host really is `danger-full-access`; otherwise it is demoted to
  `sandbox`.

## What it remembers

| File | Contents |
| --- | --- |
| `baseline.<mode>.json` | per route and target: speed, time, success |
| `history.jsonl` | one line per finished download: link, route used, speed, what was tried |

Both live in the data folder (default `~/.download-router`).

## Why it works this way

- **Test first, download once.** Two routes downloading the whole file at the same time just split the bandwidth and write the disk twice; 1 MB per route is enough to rank them.
- **Each route keeps its own numbers.** The same node stack is fast direct for domestic files and slow through the proxy; overseas it is the opposite.
- **Modes stay separate.** A sandbox that kills the system TLS stack is not "a slow network" — measure once, skip those routes, save all the probe time.
- **Tiny files skip the speed test.** Otherwise downloading a config file would always look like a failure.
- **At most two mirrors.** More mirrors cost more probing and do not improve the choice.

## What it cannot do

- In a sandbox, curl, PowerShell and BITS do not work. That is the permission model, not something this tool can fix.
- Private certificates: node only trusts its own bundled list; set `NODE_EXTRA_CA_CERTS` if needed.
- Cloudflare checks, login walls and JavaScript gates block plain downloaders. Use a browser or download it yourself.
- Multi-threaded sharding is a reserved option and off by default (`shards`).
- yt-dlp has to be installed and may need cookies; git needs a reachable remote.

## Tests

```bash
npm test               # all offline tests (including prerequisite security regressions)
node test.mjs          # logic only
node test-e2e.mjs      # local HTTP end-to-end (no network)
node test.mjs --live   # plus one environment check and one 1 MB probe
```

## Design docs

The Phase 0 design freeze is in [`docs/`](docs/): `ARCHITECTURE.md`, `TASK-LIFECYCLE.md`, `API-CONTRACT.md`, `PREDICTION-ENGINE.md`. Phase 0 adds pure policy modules, a TaskStore interface definition, and a test-only `MemoryTaskStore` fixture; production TaskService, FileTaskStore and Worker are not implemented yet.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
