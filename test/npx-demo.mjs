// The one-command demo as a stranger gets it, from a packed tarball of this
// working tree: `npx <tarball> demo <dir>`, which scaffolds the demo with a
// copy of the editor in its vendor/ folder, installs it (Astro from npm, the
// editor from vendor/) and starts astro dev.
// Slow and online, so it isn't part of npm test: run `npm run test:npx`.
// ASTRO_DRAFTS_EDITOR_TEST_PORT picks the port (default 14322).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { ASTRO_SETTINGS, npmCommand, packageRoot, pkg, VENDOR } from '../bin/demo.mjs';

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

    // ASTRO_DEV_BACKGROUND=0 is Astro's documented way to keep astro dev in the
    // foreground when an AI agent runs this. (dev-server.mjs passes a flag
    // instead, but here the demo command starts astro dev.)
    const env = { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', BROWSER: 'none', ASTRO_DEV_BACKGROUND: '0' };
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
    assert.equal(project.devDependencies['astro-drafts-editor'], `file:${VENDOR}`);
    assert.match(readFileSync(join(site, 'astro.config.mjs'), 'utf8'), /from 'astro-drafts-editor'/);
    // npm links the package to the copy in vendor/, whose dependencies it
    // installs in the demo's node_modules, next to the one Astro. (The native
    // realpath spells out 8.3 short names, as in the Windows runners' TEMP.)
    assert.equal(realpathSync.native(join(site, 'node_modules', 'astro-drafts-editor')), realpathSync.native(join(site, VENDOR)));
    assert.equal(JSON.parse(readFileSync(join(site, 'node_modules', 'astro-drafts-editor', 'package.json'), 'utf8')).version, pkg.version);
    assert.ok(readFileSync(join(site, VENDOR, 'client.js')).equals(readFileSync(join(packageRoot, 'client.js'))));
    for (const name of ['codemirror', '@codemirror/view', 'astro']) {
        assert.equal(JSON.parse(readFileSync(join(site, 'node_modules', name, 'package.json'), 'utf8')).name, name);
    }
    assert.deepEqual(readdirSync(join(site, VENDOR)).filter((name) => name === 'node_modules'), []);

    const page = await fetch(editorUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    // Inside the project, so Vite serves it from there
    assert.match(html, /<script type="module" src="\/vendor\/astro-drafts-editor\/client\.js">/);
    const client = await fetch(new URL('/vendor/astro-drafts-editor/client.js', editorUrl));
    assert.equal(client.status, 200);
    assert.match(await client.text(), /from\s*["']\/node_modules\/\.vite\/deps\//);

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

    // The Astro npm picked for this Node renders an MDX draft made after an
    // MDX page has rendered (Astro 7.5 doesn't until a restart; see bin/demo.mjs)
    assert.equal((await fetch(new URL('/blog/welcome/', editorUrl))).status, 200);
    const created = await fetch(new URL('api/drafts', editorUrl), {
        method: 'POST',
        headers: { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'new-mdx', title: 'A new MDX draft', format: 'mdx' })
    });
    assert.equal(created.status, 201);
    let post;
    for (let waited = 0; waited < 15_000; waited += 250) {
        post = await fetch(new URL('/blog/new-mdx/', editorUrl));
        if (post.status === 200) break;
        await delay(250);
    }
    const astro = JSON.parse(readFileSync(join(site, 'node_modules', 'astro', 'package.json'), 'utf8')).version;
    assert.equal(post.status, 200, `a new MDX draft under Astro ${astro}`);

    // Astro's update check, which would suggest upgrading to 7.5, is off.
    // (Astro never checks under CI, so there only the setting is tested.)
    assert.equal(JSON.parse(readFileSync(join(site, ASTRO_SETTINGS), 'utf8')).checkUpdates.enabled, false);
    assert.doesNotMatch(output, /New version of Astro/);
});
