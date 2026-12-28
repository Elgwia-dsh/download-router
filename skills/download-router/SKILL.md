---
name: download-router
description: Download a URL through the fastest working transport route on this machine. Use when the user asks to download a file, model, release asset or archive; when a download is slow or fails partway; or when curl, wget, node or PowerShell routes disagree. Routes across node/python/curl/wget/aria2c/PowerShell/BITS, direct or via proxy, plus mirrors, instead of repeating one path blindly.
---

# Download Router

`<skill-dir>` is this SKILL.md’s directory; resolve relative file paths from it.

The download-router CLI lives at `<skill-dir>/scripts/dl-router.mjs` (a thin wrapper around the plugin’s bundled `bin/dl.js`). It is Node 18+ with zero dependencies. Do not install an npm package first, and do not manually re-try curl/wget/node in a loop — that is exactly what this tool replaces.

## When to use it

Use for any HTTP(S) download the user wants saved to disk:

- release assets, archives, installers, model weights, datasets;
- large files where a slow route may need switching;
- a download that already failed or timed out on one tool;
- GitHub / Hugging Face / npm registry URLs where mirrors may help.

Do not use it for web page scraping, API calls that return JSON to read inline, or authenticated browser-only flows. For private/internal hosts, see `security.allowPrivateHosts` in `<skill-dir>/../../README.md` (opt-in only).

## How to call it

1. Pick a destination inside the session workspace (or the exact path the user asked for), and pass it with `--dest`. The CLI does not overwrite an existing file unless you add `--overwrite`.
2. Run with Node, keeping the JSON output so you can read the result:

```bash
node "<skill-dir>/scripts/dl-router.mjs" "<url>" --dest "<file>" [--sha256 <hex>] [--timeout <ms>]
```

3. Useful non-download commands:

```bash
node "<skill-dir>/scripts/dl-router.mjs" --status
node "<skill-dir>/scripts/dl-router.mjs" --probe "<url>"
node "<skill-dir>/scripts/dl-router.mjs" --baseline
```

4. Parse the JSON and report the fields that matter: `ok`, the chosen route, output path, bytes, `verified`, `degraded`, or on failure `code` / `blocked` / suggested fallback. Exit codes: 0 success, 1 failed or manual fallback needed, 2 bad arguments.

## Permissions

The CLI refuses to write unless it is told the host’s writable scope. The wrapper defaults to:

```
DL_HOST_MODE=workspace-write
DL_HOST_ROOTS=<current working directory>
```

If the session’s own sandbox is read-only, do not try to widen it — the write will fail and you should report that. If the user explicitly asks for a destination outside the workspace and the session’s sandbox allows it, invoke the wrapper with `DL_HOST_MODE=danger-full-access` and `DL_HOST_ROOTS` set to the destination’s root. Never claim broader permissions than the current Codex session has.

If the result reports `blocked: true` or code `permission`, the destination is outside the declared roots: choose a workspace destination or explain the restriction to the user. Do not retry the same command expecting a different result.

## Routing and failure handling

- The CLI measures a baseline per permission mode and proxy setting (cached for 24 hours) and writes it under `~/.download-router/` when permitted.
- It probes candidates, compares them with the baseline, and only then downloads. Do not run your own parallel downloads to “help”.
- `degraded: true` means it finished on a route slower than the baseline but still acceptable; report it, don’t silently retry.
- `ok: false` with a fallback result means no route worked well enough. Report the URL, suggested destination and tried routes, and let the user decide whether to force a slower route or use a browser.
- A checksum mismatch is a hard failure; never report a mismatched file as verified.
