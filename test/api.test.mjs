// The editor's middleware (integration.mjs), mounted through the integration's
// own hooks on a stand-in dev server over a temporary site, driven with plain
// request and response objects. No Astro, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const draftPath = (name) => join(root, 'drafts', name);
const publishedPath = (name) => join(root, 'src', 'content', 'blog', name);

before(async () => {
    root = mkdtempSync(join(tmpdir(), 'drafts-editor-api-'));
    for (const dir of ['drafts', 'public', 'src/content/blog', 'src/components']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(draftPath('post.md'), POST);
    writeFileSync(join(root, 'src', 'components', 'Callout.astro'), '<aside><slot /></aside>\n');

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
    await integration.hooks['astro:server:setup']({
        server: {
            ws,
            middlewares: { use: (fn) => { handler = fn; } },
            httpServer,
            resolvedUrls: { local: ['http://localhost:14399/'] }
        },
        logger: quiet
    });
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
});
