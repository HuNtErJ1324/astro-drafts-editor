// The demo site end to end: a copy of demo/ under `astro dev` with the editor
// loaded from this working tree, then `astro build`, which must leave the
// drafts out. Set ASTRO_DRAFTS_EDITOR_TEST_PORT to pick the dev server's port
// (default 14321; Astro moves to the next free one if it's taken).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import { astroBin, copyDemo, packageRoot } from '../bin/demo.mjs';

const port = process.env.ASTRO_DRAFTS_EDITOR_TEST_PORT ?? '14321';
// Inside the repo, so the demo's '../integration.mjs' and node_modules resolve
const dir = join(packageRoot, `.demo-test-${process.pid}`);
const env = { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', BROWSER: 'none' };

let server;
let output = '';
let editorUrl;

function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    } else {
        process.kill(-child.pid, 'SIGTERM');
    }
    return exited;
}

async function get(path, init) {
    const res = await fetch(new URL(path, editorUrl), init);
    return { status: res.status, type: res.headers.get('content-type') ?? '', headers: res.headers, text: await res.text() };
}

before(async () => {
    rmSync(dir, { recursive: true, force: true });
    copyDemo(dir);
    server = spawn(process.execPath, [astroBin(packageRoot), 'dev', '--port', port], {
        cwd: dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so stop() reaches Vite's helpers too
        detached: process.platform !== 'win32'
    });
    server.stdout.on('data', (chunk) => { output += chunk; });
    server.stderr.on('data', (chunk) => { output += chunk; });
    // The integration logs the editor's URL once the server listens
    for (let waited = 0; !editorUrl; waited += 250) {
        if (server.exitCode !== null) assert.fail(`astro dev exited:\n${output}`);
        if (waited > 120_000) assert.fail(`astro dev didn't start in 2 minutes:\n${output}`);
        editorUrl = /Drafts editor: (http:\/\/\S+?\/edit\/)/.exec(output)?.[1];
        await delay(250);
    }
}, { timeout: 150_000 });

after(async () => {
    await stop(server);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('demo under astro dev', () => {
    test('serves the editor page and its client, CodeMirror included', async () => {
        const page = await get('');
        assert.equal(page.status, 200);
        const src = /<script type="module" src="([^"]+\/client\.js)">/.exec(page.text)?.[1];
        assert.ok(src, 'the page loads client.js');
        const client = await get(src);
        assert.equal(client.status, 200, client.text.slice(0, 500));
        assert.match(client.type, /javascript/);
        const dependency = /from\s*["'](\/node_modules\/\.vite\/deps\/[^"']+)["']/.exec(client.text)?.[1];
        assert.ok(dependency, 'client.js imports pre-bundled dependencies');
        assert.equal((await get(dependency)).status, 200);
    });

    test('lists the three sample drafts', async () => {
        const { status, text } = await get('api/drafts');
        assert.equal(status, 200);
        const { drafts } = JSON.parse(text);
        assert.deepEqual(drafts.map((d) => d.slug).sort(), ['needs-a-fix', 'plain-markdown', 'welcome']);
        assert.equal(drafts[0].slug, 'welcome', 'the newest draft, which the editor opens first');
    });

    test('previews a draft with source lines and its component', async () => {
        const { status, text } = await get('preview/welcome/');
        assert.equal(status, 200);
        assert.match(text, /Welcome to the drafts editor/);
        assert.match(text, /data-line="\d+"/);
        assert.match(text, /class="callout tip/);
        assert.match(text, /src="\/assets\/blog\/welcome\/diagram\.svg"/);
        assert.doesNotMatch(text, /@vite\/client/);
    });

    test("flags the draft with a problem and won't publish it", async () => {
        const { text } = await get('api/drafts/needs-a-fix');
        const { problems } = JSON.parse(text);
        assert.equal(problems.length, 1);
        assert.match(problems[0].message, /<Callout> is used but never imported/);
        const publish = await get('api/drafts/needs-a-fix/publish', {
            method: 'POST',
            headers: { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' },
            body: '{}'
        });
        assert.equal(publish.status, 422);
        assert.ok(existsSync(join(dir, 'drafts', 'needs-a-fix.mdx')));
    });

    test('a save reaches the preview', async () => {
        const { text } = await get('api/drafts/plain-markdown');
        const { content, hash } = JSON.parse(text);
        const saved = await get('api/drafts/plain-markdown', {
            method: 'PUT',
            headers: { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: `${content}\nA line added by the test.\n`, baseHash: hash })
        });
        assert.equal(saved.status, 200, saved.text);
        assert.match(readFileSync(join(dir, 'drafts', 'plain-markdown.md'), 'utf8'), /A line added by the test\./);
        let preview = '';
        for (let i = 0; i < 60 && !preview.includes('A line added by the test.'); i++) {
            await delay(250);
            preview = (await get('preview/plain-markdown/')).text;
        }
        assert.match(preview, /A line added by the test\./);
    });

    test('renders the published post and lists drafts on the home page', async () => {
        assert.equal((await get('/blog/hello-world/')).status, 200);
        const home = await get('/');
        assert.match(home.text, /Hello, world/);
        assert.match(home.text, /href="\/edit\/welcome"/);
    });
});

describe("the demo's editor options", () => {
    const editorHeaders = { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' };

    test('css: loads its theme after the editor stylesheet', async () => {
        const page = await get('');
        assert.match(page.text, /<link rel="stylesheet" href="\/edit\/editor\.css">\s*<link rel="stylesheet" href="\/edit\/theme-0\.css">/);
        const theme = await get('theme-0.css');
        assert.equal(theme.status, 200);
        assert.match(theme.type, /^text\/css/);
        assert.equal(theme.text, readFileSync(join(dir, 'src', 'styles', 'drafts-editor.css'), 'utf8'));
    });

    test('required: flags a draft without a date', async () => {
        const file = join(dir, 'drafts', 'undated.md');
        writeFileSync(file, '---\ntitle: "Undated"\n---\n\nText.\n');
        try {
            const { problems } = JSON.parse((await get('api/drafts/undated')).text);
            assert.deepEqual(problems.map((p) => p.message), ['Front matter is missing `date`.']);
        } finally {
            rmSync(file);
        }
    });

    test("vite.server.cors: another localhost page's preflight gets no CORS headers", async () => {
        const preflight = await get('api/drafts/welcome', {
            method: 'OPTIONS',
            headers: {
                Origin: 'http://localhost:9999',
                'Access-Control-Request-Method': 'PUT',
                'Access-Control-Request-Headers': 'x-drafts-editor,content-type'
            }
        });
        assert.equal(preflight.status, 403);
        assert.equal(preflight.headers.get('access-control-allow-origin'), null);
        const read = await get('api/drafts/welcome', { headers: { Origin: 'http://localhost:9999' } });
        assert.equal(read.status, 200);
        assert.equal(read.headers.get('access-control-allow-origin'), null);
    });

    test('template and publish: a new draft has a todo line, which publishing takes out', async () => {
        const today = new Date().toLocaleDateString('en-CA');
        const created = await get('api/drafts', {
            method: 'POST',
            headers: editorHeaders,
            body: JSON.stringify({ slug: 'from-the-test', title: 'From the test', format: 'md' })
        });
        assert.equal(created.status, 201, created.text);
        assert.equal(
            readFileSync(join(dir, 'drafts', 'from-the-test.md'), 'utf8'),
            `---\ntitle: "From the test"\ndescription: ""\ndate: ${today}\ntodo: "Write it."\n---\n\n`
        );

        const published = await get('api/drafts/from-the-test/publish', { method: 'POST', headers: editorHeaders, body: '{}' });
        assert.equal(published.status, 200, published.text);
        const { file, notes } = JSON.parse(published.text);
        assert.equal(file, 'src/content/blog/from-the-test.md');
        assert.deepEqual(notes, ['Took out its todo: line, which only drafts carry.']);
        assert.equal(
            readFileSync(join(dir, file), 'utf8'),
            `---\ntitle: "From the test"\ndescription: ""\ndate: ${today}\n---\n\n`
        );
        assert.equal(existsSync(join(dir, 'drafts', 'from-the-test.md')), false);
    });
});

describe('demo under astro build', () => {
    test('builds the published post and leaves every draft out', { timeout: 240_000 }, async () => {
        await stop(server);
        const build = spawnSync(process.execPath, [astroBin(packageRoot), 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 220_000 });
        assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
        const dist = join(dir, 'dist');
        const post = readFileSync(join(dist, 'blog', 'hello-world', 'index.html'), 'utf8');
        assert.doesNotMatch(post, /data-line/);
        // Published through the editor above, so it's a post now
        assert.match(readFileSync(join(dist, 'blog', 'from-the-test', 'index.html'), 'utf8'), /From the test/);
        for (const slug of ['welcome', 'plain-markdown', 'needs-a-fix']) {
            assert.equal(existsSync(join(dist, 'blog', slug)), false, slug);
        }
        const home = readFileSync(join(dist, 'index.html'), 'utf8');
        assert.doesNotMatch(home, /Welcome to the drafts editor|href="\/edit\//);
    });
});
