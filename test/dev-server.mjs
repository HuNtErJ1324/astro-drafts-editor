// astro dev on a copy of the demo, for the tests: started with the editor
// loaded from this working tree, and stopped with Vite's helpers.
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { astroBin, packageRoot } from '../bin/demo.mjs';

export const env = { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', BROWSER: 'none' };

// Starts astro dev in `dir` on `port` (or the next free one), and resolves
// once the integration logs the editor's URL
export async function startDev(dir, port) {
    // When an AI agent runs the tests, Astro moves astro dev to the background,
    // where stop() can't reach it. --ignore-lock keeps it in the foreground.
    const child = spawn(process.execPath, [astroBin(packageRoot), 'dev', '--port', String(port), '--ignore-lock'], {
        cwd: dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so stop() reaches Vite's helpers too
        detached: process.platform !== 'win32'
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    let editorUrl;
    for (let waited = 0; !editorUrl; waited += 250) {
        if (child.exitCode !== null) throw new Error(`astro dev exited:\n${output}`);
        if (waited > 120_000) {
            await stop(child);
            throw new Error(`astro dev didn't start in 2 minutes:\n${output}`);
        }
        editorUrl = /Drafts editor: (http:\/\/\S+?\/edit\/)/.exec(output)?.[1];
        await delay(250);
    }
    return { child, editorUrl };
}

export function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    } else {
        process.kill(-child.pid, 'SIGTERM');
    }
    return exited;
}
