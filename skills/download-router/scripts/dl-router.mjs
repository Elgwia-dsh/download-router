#!/usr/bin/env node
/**
 * Codex skill wrapper for download-router.
 *
 * Resolves the CLI relative to this file so it works from the plugin cache
 * regardless of the session's working directory.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, '../../..');
const cli = resolve(pluginRoot, 'bin', 'dl.js');

if (!existsSync(cli)) {
    console.error(JSON.stringify({
        ok: false,
        code: 'PLUGIN_CLI_MISSING',
        reason: `download-router CLI not found at ${cli}`,
    }, null, 2));
    process.exit(1);
}

const env = { ...process.env };

// Codex does not inject DSH's host permission variables. Default to the
// typical session writable scope (workspace-write / current directory); the
// caller can override with DL_HOST_MODE / DL_HOST_ROOTS when it actually has
// broader permissions.
if (!env.DL_HOST_MODE && !env.DSH_PERMISSION_MODE) {
    env.DL_HOST_MODE = 'workspace-write';
    env.DL_HOST_ROOTS = env.DL_HOST_ROOTS || env.DSH_WORKSPACE_ROOT || process.cwd();
}

const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env,
});

child.on('error', (err) => {
    console.error(JSON.stringify({
        ok: false,
        code: 'PLUGIN_SPAWN_FAILED',
        reason: String(err && err.message || err),
    }, null, 2));
    process.exit(1);
});

child.on('exit', (code, signal) => {
    if (signal) {
        process.kill(process.pid, signal);
        return;
    }
    process.exit(code ?? 1);
});
