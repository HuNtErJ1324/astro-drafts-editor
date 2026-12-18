// The one-command demo as a stranger gets it, from a packed tarball of this
// working tree: `npx <tarball> demo <dir>`, which scaffolds the demo, installs
// it (Astro from npm, the editor from the tarball) and starts astro dev.
// Slow and online, so it isn't part of npm test: run `npm run test:npx`.
// ASTRO_DRAFTS_EDITOR_TEST_PORT picks the port (default 14322).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { npmCommand, packageRoot, pkg } from '../bin/demo.mjs';

const port = process.env.ASTRO_DRAFTS_EDITOR_TEST_PORT ?? '14322';
const scratch = mkdtempSync(join(tmpdir(), 'drafts-editor-npx-'));
const site = join(scratch, 'my demo');
const npm = npmCommand();

let child;
after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
        else process.kill(-child.pid, 'SIGTERM');
        await exited;
    }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('npx <tarball> demo scaffolds, installs and serves the editor', { timeout: 600_000 }, async () => {
    const pack = spawnSync(npm.command, [...npm.args, 'pack', '--pack-destination', scratch], { cwd: packageRoot, encoding: 'utf8', shell: npm.shell });
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = join(scratch, readdirSync(scratch).find((name) => name.endsWith('.tgz')));

    const env = { ...process.env, ASTRO_DRAFTS_EDITOR_SPEC: tarball, ASTRO_TELEMETRY_DISABLED: '1', BROWSER: 'none' };
    child = spawn(npm.command, [...npm.args, 'exec', '--yes', `--package=${tarball}`, '--', 'astro-drafts-editor', 'demo', site, '--port', port, '--no-open'], {
        cwd: scratch,
        env,
        shell: npm.shell,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32'
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    let editorUrl;
    for (let waited = 0; !editorUrl; waited += 500) {
        if (child.exitCode !== null) assert.fail(`the demo exited:\n${output}`);
        if (waited > 540_000) assert.fail(`the demo didn't start:\n${output}`);
        editorUrl = /Drafts editor: (http:\/\/\S+?\/edit\/)/.exec(output)?.[1];
        await delay(500);
    }

    const project = JSON.parse(readFileSync(join(site, 'package.json'), 'utf8'));
    assert.equal(project.devDependencies['astro-drafts-editor'], `file:${tarball.replace(/\\/g, '/')}`);
    assert.match(readFileSync(join(site, 'astro.config.mjs'), 'utf8'), /from 'astro-drafts-editor'/);
    assert.equal(JSON.parse(readFileSync(join(site, 'node_modules', 'astro-drafts-editor', 'package.json'), 'utf8')).version, pkg.version);

    const page = await fetch(editorUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    // Installed in the project, so Vite serves it from node_modules
    assert.match(html, /<script type="module" src="\/node_modules\/astro-drafts-editor\/client\.js">/);
    assert.equal((await fetch(new URL('/node_modules/astro-drafts-editor/client.js', editorUrl))).status, 200);

    const { drafts } = await (await fetch(new URL('api/drafts', editorUrl))).json();
    assert.deepEqual(drafts.map((d) => d.slug).sort(), ['needs-a-fix', 'plain-markdown', 'welcome']);
    const preview = await (await fetch(new URL('preview/welcome/', editorUrl))).text();
    assert.match(preview, /data-line="\d+"/);

    const draft = await (await fetch(new URL('api/drafts/welcome', editorUrl))).json();
    const saved = await fetch(new URL('api/drafts/welcome', editorUrl), {
        method: 'PUT',
        headers: { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `${draft.content}\nSaved through the npx demo.\n`, baseHash: draft.hash })
    });
    assert.equal(saved.status, 200);
    assert.match(readFileSync(join(site, 'drafts', 'welcome.mdx'), 'utf8'), /Saved through the npx demo\./);
});
