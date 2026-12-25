// The editor's middleware (integration.mjs), mounted through the integration's
// own hooks on a stand-in dev server over a temporary site, driven with plain
// request and response objects. No Astro, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import draftsEditor from '../integration.mjs';

const sha = (text) => createHash('sha1').update(text).digest('hex');
const today = () => new Date().toLocaleDateString('en-CA');
const quiet = { warn() {}, info() {}, error() {} };

const POST = '---\ntitle: "Post"\ndate: 2026-01-02\n---\n\nText.\n';

let root;
let handler;
let ws;
let httpServer;
let watcher;

// One request through the middleware. `body` is sent after a short wait, so
// requests made together are in flight together.
function request(method, url, { headers = {}, body, editorHeader = true } = {}) {
    const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    const req = Object.assign(Readable.from((async function* () {
        await delay(10);
        yield* chunks;
    })()), {
        method,
        url,
        headers: { ...(editorHeader ? { 'x-drafts-editor': '1' } : {}), ...headers }
    });
    return new Promise((resolve) => {
        const res = {
            statusCode: 200,
            headersSent: false,
            headers: {},
            written: '',
            setHeader(name, value) {
                this.headers[name.toLowerCase()] = value;
            },
            writeHead(status, headers) {
                this.statusCode = status;
                Object.assign(this.headers, headers);
                this.headersSent = true;
            },
            write(text) {
                this.written += text;
                // An event stream stays open: answer once it has said hello
                if (this.written === ': connected\n\n') resolve({ status: this.statusCode, res: this, req });
            },
            end(text = '') {
                const raw = String(text);
                const json = String(this.headers['content-type'] ?? '').startsWith('application/json');
                resolve({ status: this.statusCode, data: json ? JSON.parse(raw) : undefined, text: raw, headers: this.headers });
            }
        };
        handler(req, res, () => resolve({ status: 'next' }));
    });
}

// Mocks the timers the editor sets, for tests that would only sit and wait for
// them. `delay` above stays real as long as nothing calls
// syncBuiltinESMExports() before they are back.
function mockTimers(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    t.after(() => {
        // The first server's watcher is a real one, and what it heard just now
        // may be waiting for a mocked timer: without this last tick it would
        // take that file for one it is about to report, for good
        t.mock.timers.tick(1000);
        t.mock.timers.reset();
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
}

// Time passes in small steps, each with a moment for what a timer started
async function pass(t, ms) {
    for (let passed = 0; passed < ms; passed += 20) {
        t.mock.timers.tick(20);
        await new Promise(setImmediate);
    }
}

const draftPath = (name) => join(root, 'drafts', name);
const publishedPath = (name) => join(root, 'src', 'content', 'blog', name);

// The integration on a stand-in dev server over `root`, which `request` then goes to
async function startEditor() {
    const integration = draftsEditor({ snippets: [{ group: 'Callouts', label: 'Note', imports: ['Callout'], template: '<Callout>${}</Callout>' }] });
    integration.hooks['astro:config:done']({
        config: {
            root: pathToFileURL(`${root}/`),
            publicDir: pathToFileURL(`${join(root, 'public')}/`),
            markdown: { processor: { options: { remarkPlugins: [] } } }
        }
    });
    ws = { sent: [], send(payload) { this.sent.push(payload); } };
    httpServer = new EventEmitter();
    watcher = new EventEmitter();
    await integration.hooks['astro:server:setup']({
        server: {
            ws,
            middlewares: { use: (fn) => { handler = fn; } },
            httpServer,
            watcher,
            resolvedUrls: { local: ['http://localhost:14399/'] }
        },
        logger: quiet
    });
}

before(async () => {
    root = mkdtempSync(join(tmpdir(), 'drafts-editor-api-'));
    for (const dir of ['drafts', 'public', 'src/content/blog', 'src/components']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(draftPath('post.md'), POST);
    writeFileSync(join(root, 'src', 'components', 'Callout.astro'), '<aside><slot /></aside>\n');

    await startEditor();
    assert.equal(typeof handler, 'function');
});

after(() => {
    // Stops the drafts watcher and the keep-alive pings
    httpServer.emit('close');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('editor page', () => {
    test('serves the editor with its config and client', async () => {
        const { status, text, headers } = await request('GET', '/edit/');
        assert.equal(status, 200);
        assert.match(headers['content-type'], /^text\/html/);
        const config = JSON.parse(/<script type="application\/json" id="drafts-editor-config">(.*?)<\/script>/.exec(text)[1]);
        assert.equal(config.base, '/edit/');
        assert.equal(config.publish, 'src/content/blog/');
        assert.equal(config.snippets[0].label, 'Note');
        assert.match(text, /<script type="module" src="[^"]*\/client\.js"><\/script>/);
    });

    test('serves /edit/<slug> and the stylesheet, and passes other paths on', async () => {
        assert.equal((await request('GET', '/edit/post')).status, 200);
        const css = await request('GET', '/edit/editor.css');
        assert.equal(css.status, 200);
        assert.match(css.headers['content-type'], /^text\/css/);
        assert.equal((await request('GET', '/blog/post/')).status, 'next');
        assert.equal((await request('GET', '/editorial/')).status, 'next');
    });
});

describe('drafts API', () => {
    test('lists drafts', async () => {
        const { status, data } = await request('GET', '/edit/api/drafts');
        assert.equal(status, 200);
        const post = data.drafts.find((d) => d.slug === 'post');
        assert.deepEqual({ ...post, mtime: 0 }, { slug: 'post', file: 'drafts/post.md', ext: '.md', title: 'Post', date: '2026-01-02', mtime: 0 });
    });

    test('lists components', async () => {
        const { data } = await request('GET', '/edit/api/components');
        assert.deepEqual(data.components, ['Callout']);
    });

    test('reads a draft with its hash and problems', async () => {
        const { status, data } = await request('GET', '/edit/api/drafts/post');
        assert.equal(status, 200);
        assert.equal(data.content, readFileSync(draftPath('post.md'), 'utf8'));
        assert.equal(data.hash, sha(data.content));
        assert.deepEqual(data.problems, []);
        assert.equal((await request('GET', '/edit/api/drafts/nope')).status, 404);
        assert.equal((await request('GET', '/edit/api/drafts/Bad_Slug')).status, 404);
    });

    test('saves a draft against the hash it was read at', async () => {
        const { data: read } = await request('GET', '/edit/api/drafts/post');
        const content = `${read.content}More text.\n`;
        const { status, data } = await request('PUT', '/edit/api/drafts/post', { body: { content, baseHash: read.hash } });
        assert.equal(status, 200);
        assert.equal(readFileSync(draftPath('post.md'), 'utf8'), content);
        assert.equal(data.hash, sha(content));
    });

    test('refuses a save from a stale hash with 409 and the file as it is', async () => {
        const before = readFileSync(draftPath('post.md'), 'utf8');
        const { status, data } = await request('PUT', '/edit/api/drafts/post', { body: { content: 'Overwritten.\n', baseHash: sha('something older') } });
        assert.equal(status, 409);
        assert.equal(data.content, before);
        assert.equal(data.hash, sha(before));
        assert.equal(readFileSync(draftPath('post.md'), 'utf8'), before);
    });

    test("keeps a file's CRLF line endings", async () => {
        writeFileSync(draftPath('windows.md'), '---\r\ntitle: "Windows"\r\n---\r\n\r\nOne.\r\n');
        const { data: read } = await request('GET', '/edit/api/drafts/windows');
        const { status } = await request('PUT', '/edit/api/drafts/windows', { body: { content: '---\ntitle: "Windows"\n---\n\nOne.\nTwo.\n', baseHash: read.hash } });
        assert.equal(status, 200);
        assert.equal(readFileSync(draftPath('windows.md'), 'utf8'), '---\r\ntitle: "Windows"\r\n---\r\n\r\nOne.\r\nTwo.\r\n');
    });

    test('refuses writes without the editor header with 403', async () => {
        const before = readFileSync(draftPath('post.md'), 'utf8');
        const { data: read } = await request('GET', '/edit/api/drafts/post', { editorHeader: false });
        const save = await request('PUT', '/edit/api/drafts/post', { editorHeader: false, body: { content: 'Hijacked.\n', baseHash: read.hash } });
        assert.equal(save.status, 403);
        const crossSite = await request('PUT', '/edit/api/drafts/post', { headers: { 'sec-fetch-site': 'cross-site' }, body: { content: 'Hijacked.\n', baseHash: read.hash } });
        assert.equal(crossSite.status, 403);
        const create = await request('POST', '/edit/api/drafts', { editorHeader: false, body: { slug: 'sneaky', title: 'Sneaky' } });
        assert.equal(create.status, 403);
        assert.equal(readFileSync(draftPath('post.md'), 'utf8'), before);
        assert.equal(existsSync(draftPath('sneaky.mdx')), false);
    });

    test('creates a draft from the template, once', async () => {
        const { status, data } = await request('POST', '/edit/api/drafts', { body: { slug: 'fresh-start', title: 'Fresh start', format: 'mdx' } });
        assert.equal(status, 201);
        assert.equal(data.slug, 'fresh-start');
        const source = readFileSync(draftPath('fresh-start.mdx'), 'utf8');
        assert.match(source, /^---\ntitle: "Fresh start"\n/);
        assert.match(source, new RegExp(`^date: ${today()}$`, 'm'));

        const again = await request('POST', '/edit/api/drafts', { body: { slug: 'fresh-start', title: 'Again' } });
        assert.equal(again.status, 409);
        assert.equal(readFileSync(draftPath('fresh-start.mdx'), 'utf8'), source);

        const bad = await request('POST', '/edit/api/drafts', { body: { slug: 'Not A Slug', title: 'Bad' } });
        assert.equal(bad.status, 400);
    });

    test('puts back a draft whose file is gone, only when asked to', async () => {
        const body = { content: POST, baseHash: sha(POST), ext: '.md' };
        assert.equal((await request('PUT', '/edit/api/drafts/gone', { body })).status, 404);
        assert.equal(existsSync(draftPath('gone.md')), false);
        for (const ext of ['.txt', '/../../oops.md', undefined]) {
            assert.equal((await request('PUT', '/edit/api/drafts/gone', { body: { ...body, ext, create: true } })).status, 400);
        }
        assert.equal((await request('PUT', '/edit/api/drafts/Bad_Slug', { body: { ...body, create: true } })).status, 404);

        const { status, data } = await request('PUT', '/edit/api/drafts/gone', { body: { ...body, create: true } });
        assert.equal(status, 200);
        assert.equal(data.hash, sha(POST));
        assert.deepEqual(data.problems, []);
        assert.equal(readFileSync(draftPath('gone.md'), 'utf8'), POST);
    });

    test('putting a draft back never replaces a file', async () => {
        // It came back by itself, with other text: the usual conflict
        writeFileSync(draftPath('returned.md'), POST);
        const mine = { content: 'Mine.\n', baseHash: sha('older'), ext: '.md', create: true };
        const returned = await request('PUT', '/edit/api/drafts/returned', { body: mine });
        assert.equal(returned.status, 409);
        assert.equal(returned.data.content, POST);
        assert.equal(readFileSync(draftPath('returned.md'), 'utf8'), POST);

        // Published from another tab, in either format
        writeFileSync(publishedPath('released.mdx'), POST);
        const released = await request('PUT', '/edit/api/drafts/released', { body: mine });
        assert.equal(released.status, 409);
        assert.match(released.data.error, /released\.mdx already exists in src\/content\/blog\//);
        assert.equal(released.data.hash, undefined);
        assert.equal(existsSync(draftPath('released.md')), false);
        assert.equal(readFileSync(publishedPath('released.mdx'), 'utf8'), POST);
    });

    test("finds where a missing draft's text is by now", async () => {
        const text = '---\ntitle: "Gone"\ndescription: "One."\ndate: 2026-01-02\ntodo: "x"\n---\n\nIts text.\n';
        const find = async (content = text, published = true) => {
            const { status, data } = await request('POST', '/edit/api/drafts/gone/find', { body: { content, published } });
            assert.equal(status, 200);
            return data.file;
        };
        const at = async (file, source, content, published) => {
            mkdirSync(join(root, file, '..'), { recursive: true });
            writeFileSync(join(root, file), source);
            const found = await find(content, published);
            rmSync(join(root, file));
            return found;
        };
        assert.equal(await find(), null);
        // The same text under any name
        for (const file of ['drafts/other-name.md', 'drafts/later/gone.md', 'src/content/blog/other-name.mdx']) assert.equal(await at(file, text), file);
        assert.equal(await at('drafts/other-name.md', text, `${text}More.\n`), null);
        // Published, which changes its date and can take a line out
        const post = 'src/content/blog/gone.md';
        const published = text.replace('2026-01-02', '2026-03-04').replace('todo: "x"\n', '');
        assert.equal(await at(post, published), post);
        assert.equal(await at('src/content/blog/other-name.md', published), null);
        // With text typed since, only the very same will do
        assert.equal(await at(post, published, text, false), null);
        assert.equal(await at(post, text, text, false), post);
        // A post that has its slug but not its text
        for (const [from, to] of [['Its text', 'Another text'], ['One.', 'Two.'], ['title: "Gone"', 'title: [']]) {
            assert.equal(await at(post, published.replace(from, to)), null, to);
        }
        assert.equal((await request('POST', '/edit/api/drafts/gone/find', { body: {} })).status, 400);
        assert.equal((await request('POST', '/edit/api/drafts/gone/find', { body: { content: text }, editorHeader: false })).status, 403);
    });

    test("won't create a draft named like a published post", async () => {
        writeFileSync(publishedPath('taken.md'), '---\ntitle: "Taken"\n---\n');
        const { status } = await request('POST', '/edit/api/drafts', { body: { slug: 'taken', format: 'md' } });
        assert.equal(status, 409);
        assert.equal(existsSync(draftPath('taken.md')), false);
    });
});

describe('publish', () => {
    test('moves the draft into the published folder dated today', async () => {
        writeFileSync(draftPath('ready.md'), '---\ntitle: "Ready"\ndate: 2020-01-01\n---\n\nDone.\n');
        const { status, data } = await request('POST', '/edit/api/drafts/ready/publish', { body: {} });
        assert.equal(status, 200);
        assert.equal(data.file, 'src/content/blog/ready.md');
        assert.equal(data.url, '/blog/ready/');
        assert.equal(existsSync(draftPath('ready.md')), false);
        assert.equal(readFileSync(publishedPath('ready.md'), 'utf8'), `---\ntitle: "Ready"\ndate: ${today()}\n---\n\nDone.\n`);
    });

    test('sets the date of a file that starts with a byte-order mark', async () => {
        writeFileSync(draftPath('marked.md'), '\uFEFF---\r\ntitle: "Marked"\r\ndate: 2020-01-01\r\n---\r\n\r\nDone.\r\n');
        const { status } = await request('POST', '/edit/api/drafts/marked/publish', { body: {} });
        assert.equal(status, 200);
        assert.equal(readFileSync(publishedPath('marked.md'), 'utf8'), `\uFEFF---\r\ntitle: "Marked"\r\ndate: ${today()}\r\n---\r\n\r\nDone.\r\n`);
    });

    test('keeps the date when asked', async () => {
        writeFileSync(draftPath('dated.md'), '---\ntitle: "Dated"\ndate: 2020-01-01\n---\n');
        const { status } = await request('POST', '/edit/api/drafts/dated/publish', { body: { keepDate: true } });
        assert.equal(status, 200);
        assert.match(readFileSync(publishedPath('dated.md'), 'utf8'), /^date: 2020-01-01$/m);
    });

    test('refuses a draft with problems with 422 and leaves it in place', async () => {
        const source = '---\ntitle: "Broken"\ndate: 2026-01-02\n---\n\n<Callout>Hi</Callout>\n';
        writeFileSync(draftPath('broken.mdx'), source);
        const { status, data } = await request('POST', '/edit/api/drafts/broken/publish', { body: {} });
        assert.equal(status, 422);
        assert.equal(data.problems.length, 1);
        assert.match(data.problems[0].message, /<Callout> is used but never imported/);
        assert.equal(data.problems[0].line, 6);
        assert.equal(readFileSync(draftPath('broken.mdx'), 'utf8'), source);
        assert.equal(existsSync(publishedPath('broken.mdx')), false);
    });

    test('refuses to overwrite a published post with 409', async () => {
        writeFileSync(draftPath('twice.md'), '---\ntitle: "Twice"\n---\n');
        writeFileSync(publishedPath('twice.md'), '---\ntitle: "Already out"\n---\n');
        const { status } = await request('POST', '/edit/api/drafts/twice/publish', { body: {} });
        assert.equal(status, 409);
        assert.equal(existsSync(draftPath('twice.md')), true);
        assert.match(readFileSync(publishedPath('twice.md'), 'utf8'), /Already out/);
    });
});

describe('image uploads', () => {
    test('two uploads with one name in flight together both persist', async () => {
        const name = encodeURIComponent('pasted-20261210120000.png');
        const [first, second] = await Promise.all([
            request('POST', '/edit/api/assets/post', { headers: { 'x-file-name': name }, body: 'image one' }),
            request('POST', '/edit/api/assets/post', { headers: { 'x-file-name': name }, body: 'image two' })
        ]);
        assert.equal(first.status, 201);
        assert.equal(second.status, 201);
        assert.notEqual(first.data.url, second.data.url);
        assert.equal(first.data.dir, 'public/assets/blog/post/');
        const bytes = [first, second].map(({ data }) => readFileSync(join(root, 'public', data.url), 'utf8')).sort();
        assert.deepEqual(bytes, ['image one', 'image two']);
    });

    test('answers 413 to an image over the limit, and saves nothing', async () => {
        const { text } = await request('GET', '/edit/');
        const { maxImageBytes } = JSON.parse(/id="drafts-editor-config">(.*?)<\/script>/.exec(text)[1]);
        const { status, data } = await request('POST', '/edit/api/assets/post', { headers: { 'x-file-name': 'huge.png' }, body: Buffer.alloc(maxImageBytes + 1) });
        assert.equal(status, 413);
        assert.match(data.error, /too large/);
        assert.equal(existsSync(join(root, 'public', 'assets', 'blog', 'post', 'huge.png')), false);
    });

    test('only takes images', async () => {
        const { status } = await request('POST', '/edit/api/assets/post', { headers: { 'x-file-name': 'notes.txt' }, body: 'text' });
        assert.equal(status, 415);
    });
});

describe('preview and events', () => {
    test("proxies the site's page without the Vite client", async (t) => {
        const fetched = [];
        t.mock.method(globalThis, 'fetch', async (url) => {
            fetched.push(String(url));
            return new Response('<html><head><script type="module" src="/@vite/client"></script></head><body><p data-line="5">Text.</p></body></html>', {
                headers: { 'content-type': 'text/html' }
            });
        });
        const { status, text } = await request('GET', '/edit/preview/post/');
        assert.equal(status, 200);
        assert.deepEqual(fetched, ['http://localhost:14399/blog/post/']);
        assert.doesNotMatch(text, /@vite\/client/);
        assert.match(text, /<p data-line="5">Text\.<\/p>/);
    });

    test("explains a preview page that doesn't exist", async (t) => {
        t.mock.method(globalThis, 'fetch', async () => new Response('Not found', { status: 404 }));
        const { status, text } = await request('GET', '/edit/preview/missing/');
        assert.equal(status, 200);
        assert.match(text, /<meta name="drafts-editor-error" content="[^"]*doesn't exist yet/);
        assert.match(text, /&quot;status&quot;:404/);
    });

    test('tells Astro once about a draft it has no page for', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url) => new Response('', { status: String(url).includes('/late/') ? 404 : 200 }));
        const added = [];
        const hear = (path) => added.push(path);
        watcher.on('add', hear);
        writeFileSync(draftPath('late.md'), POST);
        mockTimers(t);
        await Promise.all(['late', 'late', 'post', 'missing'].map((slug) => request('GET', `/edit/preview/${slug}/`)));
        await pass(t, 1800);
        await request('GET', '/edit/preview/late/');
        await pass(t, 1800);
        watcher.off('add', hear);
        rmSync(draftPath('late.md'));
        assert.deepEqual(added, [draftPath('late.md')]);
    });

    test('says "same" to a render only when nothing the reader could notice changed', async (t) => {
        let page;
        t.mock.method(globalThis, 'fetch', async () => new Response(page, { headers: { 'content-type': 'text/html' } }));
        const chart = (n, text = 'Chart 7.') => `<html><head><title>x</title></head><body><h2 id="step-1">step-1</h2><h2 id="step-2">step-2</h2><svg aria-labelledby="chart-${n}-title"><title id="chart-${n}-title">T</title></svg><p>${text}</p></body></html>`;
        // The id of the render, or `same` when the page isn't sent again
        const render = async (html, shown) => {
            page = html;
            const { text } = await request('GET', `/edit/preview/post/?r=1${shown ? `&shown=${shown}` : ''}`);
            if (/<meta name="drafts-editor-same"/.test(text)) return 'same';
            return /<meta name="drafts-editor-render" content="(\w+)"/.exec(text)[1];
        };
        const first = await render(chart(7));
        assert.equal(await render(chart(7), first), 'same');
        assert.equal(await render(chart(12), first), 'same', "a component id's counter went up");
        assert.notEqual(await render(chart(7, 'Chart 8.'), first), 'same', 'text changed');
        assert.notEqual(await render(chart(7, 'chart-12-title'), await render(chart(7, 'chart-7-title'))), 'same', 'text that looks like an id changed');
        const link = (to) => chart(7, `<a href="#step-${to}">see</a>`);
        assert.notEqual(await render(link(2), await render(link(1))), 'same', 'a link points at another heading');
        // A component that names its element after what it shows
        for (const use of [(n) => `<img src="/figs/fig-${n}.svg">`, (n) => `<a href="/runs/fig-${n}">run</a>`, (n) => `<div data-embed="fig-${n}"></div>`]) {
            const figure = (n) => chart(7, `<figure id="fig-${n}">${use(n)}</figure>`);
            assert.notEqual(await render(figure(2), await render(figure(1))), 'same', `${use(1)} became ${use(2)}`);
        }
        // Or one that a script finds by its id: only the draft's text tells
        const plot = (n) => chart(7, `<div id="plot-${n}"></div>`);
        const before = await render(plot(1));
        const source = readFileSync(draftPath('post.md'), 'utf8');
        writeFileSync(draftPath('post.md'), `${source}\nEdited.\n`);
        assert.notEqual(await render(plot(2), before), 'same', 'the draft changed');
        writeFileSync(draftPath('post.md'), source);
        assert.equal(await render(plot(1), before), 'same');

        // The same HTML can stand for something else once a component's script changed
        watcher.emit('all', 'change', draftPath('post.md'));
        watcher.emit('all', 'change', join(root, '.astro', 'data-store.json'));
        assert.equal(await render(chart(7), first), 'same');
        watcher.emit('all', 'change', join(root, 'src', 'components', 'Callout.astro'));
        assert.notEqual(await render(chart(7), first), 'same');
    });

    test('has Astro read its content again when a draft still has no page', async (t) => {
        // In one file, or in several with a manifest
        const stores = ['data-store.json', join('data-store', 'manifest.json')].map((name) => join(root, '.astro', name));
        mkdirSync(join(root, '.astro', 'data-store'), { recursive: true });
        for (const store of stores) writeFileSync(store, '[]');
        const changed = [];
        const hear = (path) => changed.push(path);
        watcher.on('change', hear);
        t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
        t.mock.timers.enable({ apis: ['setTimeout'] });
        await request('GET', '/edit/preview/post/');
        t.mock.timers.tick(1400);
        await new Promise(setImmediate);
        assert.deepEqual(changed, [], 'Astro gets a moment to load a new file');
        t.mock.timers.tick(100);
        await new Promise(setImmediate);
        // For anything the real watcher of the drafts folder left to a timer
        t.mock.timers.tick(1000);
        t.mock.timers.reset();
        watcher.off('change', hear);
        rmSync(join(root, '.astro'), { recursive: true });
        assert.deepEqual(changed, stores);
    });

    test("relays Astro's full reloads as reload events", async () => {
        const { status, res, req } = await request('GET', '/edit/api/events');
        assert.equal(status, 200);
        assert.equal(res.headers['Content-Type'], 'text/event-stream');
        ws.send({ type: 'full-reload', path: '*' });
        for (let i = 0; i < 50 && !res.written.includes('event: reload'); i++) await delay(20);
        assert.match(res.written, /event: reload\ndata: \{\}\n\n/);
        assert.equal(ws.sent.length, 1, 'the message still reaches Astro');
        req.emit('close');
    });

    test('finds a change that was never reported to it, and says so once', async (t) => {
        // Another server, whose watcher of the drafts folder never hears a thing
        const first = { handler, ws, httpServer, watcher };
        t.mock.method(fs, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
        syncBuiltinESMExports();
        mockTimers(t);
        await startEditor();
        t.after(() => {
            httpServer.emit('close');
            ({ handler, ws, httpServer, watcher } = first);
        });
        const { res, req } = await request('GET', '/edit/api/events');
        const heard = (hash) => res.written.split(`"hash":${JSON.stringify(hash)}`).length - 1;
        const text = `${POST}Not reported.\n`;
        writeFileSync(draftPath('post.md'), text);
        writeFileSync(draftPath('short-lived.md'), POST);
        // Opened and gone again before anyone looks
        assert.equal((await request('GET', '/edit/api/drafts/short-lived')).status, 200);
        rmSync(draftPath('short-lived.md'));
        await pass(t, 2000 + 120);
        assert.equal(heard(sha(text)), 1);
        await pass(t, 4500);
        assert.equal(heard(sha(text)), 1);
        assert.equal(heard(null), 1);
        assert.match(res.written, /"slug":"short-lived","hash":null/);
        req.emit('close');
    });

    // Not tried on Windows, where a folder in use can take a while to go
    test('hears of outside edits again once a deleted drafts folder is back', { skip: process.platform === 'win32' }, async () => {
        const aside = join(root, 'aside');
        cpSync(join(root, 'drafts'), aside, { recursive: true });
        rmSync(join(root, 'drafts'), { recursive: true });
        assert.equal((await request('GET', '/edit/api/drafts')).status, 503);
        // An editor that connects meanwhile (a restarted server) stays connected
        const { status, res, req } = await request('GET', '/edit/api/events');
        assert.equal(status, 200);

        cpSync(aside, join(root, 'drafts'), { recursive: true });
        rmSync(aside, { recursive: true });
        assert.equal((await request('GET', '/edit/api/drafts')).status, 200);
        await delay(300);
        res.written = '';
        const text = `${POST}Edited elsewhere.\n`;
        writeFileSync(draftPath('post.md'), text);
        for (let i = 0; i < 100 && !res.written.includes(sha(text)); i++) await delay(20);
        assert.match(res.written, new RegExp(`event: file\ndata: .*"slug":"post","hash":"${sha(text)}"`));
        req.emit('close');
    });
});
