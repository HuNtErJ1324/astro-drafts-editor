// Browser editor for an Astro site's drafts, under `astro dev` only: run the
// dev server, then open http://localhost:4321/edit/. It writes straight to
// drafts/<slug>.mdx and shows the real rendered post beside the source.
//
//   GET  /edit/ and /edit/<slug>     the editor page. It is plain HTML without
//                                    the Vite client, so the full-page reloads
//                                    Astro sends on every content change never
//                                    reset it.
//   GET  /edit/preview/<slug>/       the `preview` page (/blog/<slug>/) as
//                                    Astro renders it, minus the Vite client
//                                    and dev toolbar, so the editor decides
//                                    when the preview reloads (it loads
//                                    each render behind the one in view).
//   GET  /edit/preview.js            the script each of those pages starts
//                                    with (holdReloads below)
//   GET  /edit/api/events            server-sent events: `reload` whenever
//                                    Astro reloads pages, `file` when a draft
//                                    changes on disk.
//   GET  /edit/api/drafts            the drafts, newest edit first
//   POST /edit/api/drafts            create a draft from `template`
//   GET  /edit/api/drafts/<slug>     one draft's source and hash
//   PUT  /edit/api/drafts/<slug>     save; 409 if the file changed on disk
//                                    since the editor last saw it. With
//                                    `create`, put back a file that is gone;
//                                    409 if a draft or post took the slug
//   POST /edit/api/drafts/<slug>/find
//                                    the file that has this text, now that
//                                    the draft's own is gone: a draft or post
//                                    under another name, or the post it was
//                                    published as
//   POST /edit/api/drafts/<slug>/publish
//                                    move it into the first `published`
//                                    folder (the publish button); 422 while
//                                    it has problems, 409 if a post owns
//                                    the slug
//   GET  /edit/api/components        names in the `components` folder
//   POST /edit/api/assets/<slug>     save a pasted image under `assets`
//
// The client lives in client.js (served and bundled by Vite) and editor.css.
// Every path above moves with the `base` option. It also defines
// import.meta.env.SHOW_DRAFTS ('true' under astro dev, else 'false').
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { remarkSourceLines } from './remark-source-lines.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const sha = (text) => createHash('sha1').update(text).digest('hex');
const posix = (path) => path.replace(/\\/g, '/');
const fill = (pattern, values) => pattern.replace(/\[(\w+)\]/g, (match, key) => values[key] ?? match);
const inside = (parent, child) => {
    const path = relative(parent, child);
    return !path.startsWith('..') && !isAbsolute(path);
};

const sendJson = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
};

const sendText = (res, text, type) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    res.end(text);
};

const readBody = (req, limit) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    // Over the limit, the rest is read and dropped: closing the connection
    // instead would leave the browser without the answer
    req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) chunks.length = 0;
        else chunks.push(chunk);
    });
    req.on('end', () => {
        if (size > limit) reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
});

const escapeAttr = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// Astro's error overlay payload carries HTML-rendered markdown
const htmlToText = (html) => html && html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// Two renders of one draft can differ only in component ids that carry a counter
// (chart-12-title, then chart-31-title). This numbers those ids by the order
// they appear in, so such renders compare equal. Only where an id is given or
// pointed at: anywhere else (a file name, an embed's address) the same word can
// be what changed.
const ID_USE = /(\s(?:id|for|headers|aria-(?:labelledby|describedby|details|controls|owns))="|\s(?:xlink:)?href="#|\burl\((?:&quot;|&#39;|['"])?#)([\w\s-]+)/g;
function maskIds(html) {
    const ids = new Map();
    for (const [, id] of html.matchAll(/\sid="([\w-]*\d[\w-]*)"/g)) {
        if (!ids.has(id)) ids.set(id, `${id.replace(/\d+/g, '#')}#${ids.size}`);
    }
    if (ids.size === 0) return html;
    return html.replace(/<[^>]+>/g, (tag) => tag.replace(ID_USE, (_use, before, words) => before + words.replace(/[\w-]+/g, (word) => ids.get(word) ?? word)));
}

// Runs first in every preview page, sent to the browser as source text. A
// stylesheet can bring Vite's client into the preview, which would reload the
// page in view on every save, while the editor is rendering the next one
// behind it. So those messages stop here; CSS updates and errors go through.
function holdReloads() {
    window.WebSocket = class extends window.WebSocket {
        constructor(url, protocols) {
            super(url, protocols);
            if (![protocols].flat().includes('vite-hmr')) return;
            // Added before Vite's own listener, so it can stop the event
            this.addEventListener('message', (event) => {
                if (JSON.parse(event.data).type === 'full-reload') event.stopImmediatePropagation();
            });
        }
    };
}

// Writes need a header a cross-site page can't send without a CORS preflight,
// which this server never answers.
const trusted = (req) => req.headers['x-drafts-editor'] === '1' && req.headers['sec-fetch-site'] !== 'cross-site';

// Loaded in astro:server:setup, so `astro build` never imports them.
// MDX parsing matches Astro's: GFM plus the site's own remark plugins (parse()
// only uses their syntax extensions, like remark-math and remark-directive),
// with front matter blanked by Astro's own parser so line numbers stay true
// to the file.
let parseFrontmatter;
let mdx;
async function loadParsers(sitePlugins) {
    const [markdownRemark, mdxJs, gfm] = await Promise.all([
        import('@astrojs/markdown-remark'),
        import('@mdx-js/mdx'),
        import('remark-gfm')
    ]);
    parseFrontmatter = markdownRemark.parseFrontmatter;
    mdx = mdxJs.createProcessor({ remarkPlugins: [gfm.default, ...sitePlugins] });
}

const place = (err) => {
    const start = err.place?.start ?? err.place;
    return { line: err.line ?? start?.line ?? 1, column: err.column ?? start?.column ?? 1 };
};

// Problems the editor shows inline: YAML and required front matter, MDX
// syntax, and components used without an import.
function checkDraft(source, ext, required) {
    const problems = [];
    let parsed;
    try {
        parsed = parseFrontmatter(source, { frontmatter: 'empty-with-spaces' });
    } catch (err) {
        const line = (err.mark?.line ?? 0) + 1;
        problems.push({ line, column: (err.mark?.column ?? 0) + 1, message: `Front matter: ${err.reason ?? err.message}` });
        return problems;
    }
    for (const key of required) {
        if (parsed.frontmatter[key] == null || parsed.frontmatter[key] === '') {
            problems.push({ line: 1, column: 1, message: `Front matter is missing \`${key}\`.` });
        }
    }
    if (parsed.frontmatter.date != null && Number.isNaN(new Date(parsed.frontmatter.date).valueOf())) {
        problems.push({ line: 1, column: 1, message: '`date` is not a valid date (use YYYY-MM-DD).' });
    }
    if (ext !== '.mdx') return problems;

    let tree;
    try {
        tree = mdx.parse(parsed.content);
    } catch (err) {
        problems.push({ ...place(err), message: err.reason ?? err.message });
        return problems;
    }
    // Names an MDX file defines: imports and `export const`
    const defined = new Set();
    const used = [];
    const visit = (node) => {
        if (node.type === 'mdxjsEsm') {
            for (const statement of node.data?.estree?.body ?? []) {
                if (statement.type === 'ImportDeclaration') {
                    statement.specifiers.forEach((s) => defined.add(s.local.name));
                } else if (statement.type === 'ExportNamedDeclaration' && statement.declaration) {
                    const declaration = statement.declaration;
                    if (declaration.id) defined.add(declaration.id.name);
                    declaration.declarations?.forEach((d) => d.id?.name && defined.add(d.id.name));
                }
            }
        }
        if ((node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') && /^[A-Z]/.test(node.name ?? '')) {
            used.push(node);
        }
        node.children?.forEach(visit);
    };
    visit(tree);
    for (const node of used) {
        const name = node.name.split('.')[0];
        if (!defined.has(name)) {
            problems.push({
                line: node.position?.start.line ?? 1,
                column: node.position?.start.column ?? 1,
                message: `<${node.name}> is used but never imported.`
            });
        }
    }
    return problems;
}

// Whether a post is this draft, published: the same text, and front matter that
// differs only as publishing makes it (new dates and flags, lines taken out)
function isPublished(draft, post) {
    const [from, to] = [draft, post].map((source) => parseFrontmatter(source.replace(/\r\n/g, '\n')));
    const mayChange = (value) => value instanceof Date || typeof value === 'boolean' || /^\d{4}-\d\d-\d\d/.test(value);
    return from.content.trim() === to.content.trim() && Object.entries(from.frontmatter).every(([key, value]) => (
        !(key in to.frontmatter) || mayChange(value) || JSON.stringify(value) === JSON.stringify(to.frontmatter[key])
    ));
}

const defaultTemplate = ({ title, date }) => `---
title: ${JSON.stringify(title)}
description: "One-line summary."
date: ${date}
---

Start writing here.
`;

// Options (all optional; paths are relative to the project root):
//   base         where the editor is served                    '/edit/'
//   drafts       folder of .md/.mdx drafts                     'drafts'
//   preview      the page that renders a draft under astro dev '/blog/[slug]/'
//   published    folders whose slugs a new draft can't reuse   ['src/content/blog']
//   components   folder of .astro components for the insert
//                menu and autocomplete, or false               'src/components'
//   componentImport  import path written for a component       '@/components/[name].astro'
//   assets       folder pasted images are saved to (under
//                public/), or false to turn uploads off        'public/assets/blog/[slug]'
//   required     front matter keys a draft must have           ['title']
//   template     ({ title, slug, date, format }) => source of a new draft
//   publish      what the publish button does to a draft's text after its
//                date is set to today: ({ source, slug, ext, date }) =>
//                source, or { source, notes } with lines for the editor to
//                show; false removes the button. Either way the draft moves
//                into the first `published` folder.
//   snippets     extra insert-menu items:
//                { group, label, template, imports?, block? }, where template
//                uses ${field} placeholders (Tab moves between them)
//   css          stylesheets (paths) loaded after editor.css, for fonts or a theme
export default function draftsEditor(options = {}) {
    const settings = {
        base: `/${String(options.base ?? '/edit/').replace(/^\/+|\/+$/g, '')}/`,
        drafts: options.drafts ?? 'drafts',
        preview: options.preview ?? '/blog/[slug]/',
        published: [options.published ?? ['src/content/blog']].flat(),
        components: options.components ?? 'src/components',
        componentImport: options.componentImport ?? '@/components/[name].astro',
        assets: options.assets ?? 'public/assets/blog/[slug]',
        required: options.required ?? ['title'],
        template: options.template ?? defaultTemplate,
        publish: options.publish ?? true,
        snippets: options.snippets ?? [],
        css: options.css ?? []
    };
    const base = settings.base;
    let root;
    let publicDir;
    let sitePlugins = [];

    return {
        name: 'drafts-editor',
        hooks: {
            'astro:config:setup': ({ command, config, updateConfig, logger }) => {
                // For the site to load drafts under `astro dev` only. Not
                // import.meta.env.DEV, which is just NODE_ENV !== 'production':
                // `NODE_ENV=development astro build` would ship every draft.
                updateConfig({
                    vite: { define: { 'import.meta.env.SHOW_DRAFTS': JSON.stringify(command === 'dev' ? 'true' : 'false') } }
                });
                if (command !== 'dev') return;
                // Astro 7 keeps remark plugins on the unified({...}) processor,
                // which .md and .mdx both read when they first render
                const plugins = config.markdown.processor?.options?.remarkPlugins;
                if (Array.isArray(plugins)) {
                    if (!plugins.includes(remarkSourceLines)) plugins.push(remarkSourceLines);
                } else {
                    logger.warn('markdown.processor is not unified({...}), so the editor can only sync scrolling roughly.');
                }
                const projectRoot = fileURLToPath(config.root);
                updateConfig({
                    vite: {
                        // Pre-bundle the editor's dependencies at startup; discovering
                        // them on first load would make Vite re-optimize mid-request.
                        optimizeDeps: {
                            include: [
                                'codemirror',
                                '@codemirror/autocomplete',
                                '@codemirror/commands',
                                '@codemirror/lang-markdown',
                                '@codemirror/lang-yaml',
                                '@codemirror/language',
                                '@codemirror/lint',
                                '@codemirror/search',
                                '@codemirror/state',
                                '@codemirror/view',
                                '@lezer/highlight',
                                '@replit/codemirror-vim'
                            ]
                        },
                        // A linked install lives outside the project, where Vite
                        // won't serve client.js unless allowed
                        ...(inside(projectRoot, here) ? {} : { server: { fs: { allow: [projectRoot, here] } } })
                    }
                });
            },
            'astro:config:done': ({ config }) => {
                root = fileURLToPath(config.root);
                publicDir = fileURLToPath(config.publicDir);
                sitePlugins = (config.markdown.processor?.options?.remarkPlugins ?? [])
                    .filter((plugin) => plugin !== remarkSourceLines);
            },
            'astro:server:setup': async ({ server, logger }) => {
                await loadParsers(sitePlugins);
                const draftsDir = resolve(root, settings.drafts);
                const draftsLabel = `${posix(relative(root, draftsDir))}/`;
                const componentsDir = settings.components ? resolve(root, settings.components) : null;
                const publishedDirs = settings.published.map((dir) => resolve(root, dir));
                const publishedDir = settings.publish === false ? null : (publishedDirs[0] ?? null);
                const assetsDir = (slug) => resolve(root, fill(settings.assets, { slug }));
                if (settings.assets && !inside(publicDir, assetsDir('x'))) {
                    logger.warn(`assets (${settings.assets}) is outside public/, so pasted images would not be served. Uploads are off.`);
                    settings.assets = false;
                }
                const stylesheets = settings.css.map((file) => resolve(root, file));

                // The editor page: config for the client, then the client itself,
                // served by Vite from wherever this package is installed
                const clientPath = inside(root, here)
                    ? `/${posix(relative(root, here))}/client.js`
                    : `/@fs/${posix(here).replace(/^\//, '')}/client.js`;
                const clientConfig = {
                    base,
                    // Tells apart the sites a browser has seen at this address
                    site: sha(draftsDir).slice(0, 12),
                    preview: settings.preview,
                    componentImport: settings.componentImport,
                    uploads: Boolean(settings.assets),
                    maxImageBytes: MAX_IMAGE_BYTES,
                    publish: publishedDir ? `${posix(relative(root, publishedDir))}/` : false,
                    snippets: settings.snippets
                };
                const editorPage = () => readFileSync(join(here, 'editor.html'), 'utf8').replace('</head>', [
                    `\t<link rel="stylesheet" href="${base}editor.css">`,
                    ...stylesheets.map((_file, i) => `\t<link rel="stylesheet" href="${base}theme-${i}.css">`),
                    `\t<script type="application/json" id="drafts-editor-config">${JSON.stringify(clientConfig).replace(/</g, '\\u003c')}</script>`,
                    `\t<script type="module" src="${clientPath}"></script>`,
                    '</head>'
                ].join('\n'));

                const draftFile = (slug) => ['.mdx', '.md']
                    .map((ext) => join(draftsDir, slug + ext))
                    .find((file) => existsSync(file));

                // Why a new file can't have this slug: a draft or a post has it
                const slugTaken = (slug) => {
                    for (const dir of [draftsDir, ...publishedDirs]) {
                        for (const ext of ['.md', '.mdx']) {
                            if (existsSync(join(dir, slug + ext))) return `${slug}${ext} already exists in ${posix(relative(root, dir))}/.`;
                        }
                    }
                    return null;
                };

                // Where the text of a draft is once its own file is gone. With
                // `published`, its post counts though front matter differs.
                const findText = (slug, text, published) => {
                    const size = Buffer.byteLength(text);
                    for (const dir of [draftsDir, ...publishedDirs]) {
                        const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((name) => /\.mdx?$/.test(name)) : [];
                        for (const file of files.map((name) => join(dir, name))) {
                            const post = published && dir !== draftsDir && basename(file, extname(file)) === slug;
                            try {
                                if (!post && statSync(file).size !== size) continue;
                                const source = readFileSync(file, 'utf8');
                                if (source === text || (post && isPublished(text, source))) return posix(relative(root, file));
                            } catch {
                                // Not a file, gone by now, or front matter that doesn't parse
                            }
                        }
                    }
                    return null;
                };

                // ---- Server-sent events ------------------------------------
                const clients = new Set();
                const broadcast = (event, data) => {
                    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
                    clients.forEach((res) => res.write(message));
                };
                const ping = setInterval(() => clients.forEach((res) => res.write(': ping\n\n')), 25000);
                ping.unref();

                // Astro reloads every page on any content or component change.
                // Tap that signal (and the error overlay payload) so the
                // editor refreshes its own preview instead.
                let lastError = null;
                let errorWaiters = [];
                let reloadTimer;
                const observe = (payload) => {
                    if (!payload || typeof payload !== 'object') return;
                    if (payload.type === 'full-reload') {
                        clearTimeout(reloadTimer);
                        reloadTimer = setTimeout(() => broadcast('reload', {}), 60);
                    } else if (payload.type === 'error') {
                        const err = payload.err ?? {};
                        lastError = {
                            time: Date.now(),
                            name: err.name,
                            title: err.title,
                            message: htmlToText(err.message),
                            hint: htmlToText(err.hint),
                            loc: err.loc
                        };
                        errorWaiters.forEach((wake) => wake());
                        errorWaiters = [];
                    }
                };
                // Astro sends a failed render's details over the HMR socket
                // 200ms after the response closes
                const errorSince = (since, ms) => new Promise((resolve) => {
                    if (lastError && lastError.time >= since) {
                        resolve(lastError);
                        return;
                    }
                    const timer = setTimeout(() => resolve(null), ms);
                    errorWaiters.push(() => {
                        clearTimeout(timer);
                        resolve(lastError);
                    });
                });
                for (const channel of new Set([server.ws, server.hot].filter(Boolean))) {
                    const send = channel.send.bind(channel);
                    channel.send = (...args) => {
                        observe(args[0]);
                        return send(...args);
                    };
                }

                // Drafts edited elsewhere (another editor, git pull, an agent)
                // reach open editors as `file` events with the new content hash.
                // A folder that was deleted and made again (git does that when a
                // branch has no drafts) needs a new watcher, so every API request
                // checks that it is still the same one.
                let watcher = null;
                let watched = null;
                const fileTimers = new Map();
                // Each file as it was when last reported (or at the start)
                const reported = new Map();
                const stampOf = (name) => {
                    const stats = statSync(join(draftsDir, name), { throwIfNoEntry: false });
                    return stats && `${stats.ino} ${stats.mtimeMs} ${stats.size}`;
                };
                const draftFiles = () => {
                    try {
                        return readdirSync(draftsDir).filter((name) => /\.mdx?$/.test(name));
                    } catch {
                        return []; // No folder at the moment
                    }
                };
                const reportFile = (name) => {
                    clearTimeout(fileTimers.get(name));
                    fileTimers.set(name, setTimeout(() => {
                        fileTimers.delete(name);
                        const slug = name.replace(/\.mdx?$/, '');
                        try {
                            // Before the text, so that a write in between is reported too
                            const stamp = stampOf(name);
                            const file = draftFile(slug);
                            const hash = file ? sha(readFileSync(file, 'utf8')) : null;
                            if (stamp) reported.set(name, stamp);
                            else reported.delete(name);
                            broadcast('file', { slug, hash, file: file && draftsLabel + basename(file) });
                        } catch {
                            // Gone or locked just now: the next look reports it
                        }
                    }, 120));
                };
                const watchDrafts = () => {
                    const { ino, birthtimeMs } = statSync(draftsDir);
                    if (watched === `${ino} ${birthtimeMs}`) return;
                    watched = `${ino} ${birthtimeMs}`;
                    watcher?.close();
                    try {
                        watcher = watch(realpathSync(draftsDir), (_event, name) => {
                            if (name && /\.mdx?$/.test(name)) reportFile(name);
                        });
                        // Windows reports the folder's deletion as an error
                        watcher.on('error', () => { watched = null; });
                    } catch (err) {
                        logger.warn(`Not watching ${draftsLabel} for outside edits: ${err.message}`);
                    }
                };
                // Not every change is reported: network drives don't, and macOS
                // drops what happens while another watch is being set up. So
                // look, too, while an editor is open.
                draftFiles().forEach((name) => reported.set(name, stampOf(name)));
                const look = setInterval(() => {
                    if (!clients.size) return;
                    for (const name of new Set([...draftFiles(), ...reported.keys()])) {
                        if (stampOf(name) !== reported.get(name) && !fileTimers.has(name)) reportFile(name);
                    }
                }, 2000);
                look.unref();
                if (existsSync(draftsDir)) watchDrafts();

                // ---- Preview -------------------------------------------------
                const origin = (req) => server.resolvedUrls?.local?.[0] ?? `http://${req.headers.host}/`;

                // Instead of a page, a document that only tells the editor something
                const sendMarker = (res, name, content) => {
                    sendText(res, `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="${name}" content="${escapeAttr(content)}"></head><body></body></html>`, 'text/html; charset=utf-8');
                };
                const sendErrorDocument = (res, error) => sendMarker(res, 'drafts-editor-error', JSON.stringify(error));

                // A render's id, for the editor to say which one it is showing.
                // Astro reloads more than once per save, and a page that comes
                // out the same is not worth swapping in. The id covers the
                // draft's text too, so an edit is always a new render. A changed
                // file can matter without showing in the HTML (a component's
                // script), so it also counts the changes seen, except to content
                // and to Astro's own .astro/, which show in the HTML if they
                // matter.
                const serverStart = Date.now();
                const astroDir = join(root, '.astro');
                let changes = 0;
                server.watcher?.on('all', (_event, path) => {
                    if (!/\.mdx?$/.test(path) && !inside(astroDir, path)) changes++;
                });

                // Astro's own watching misses new files in the same way. A draft
                // that still has no page after a while is reported to it, once.
                // Astro may know the draft all the same: a page asked for while it
                // stores new content can leave it with the content from before,
                // until its store changes again. So report that too.
                const stores = ['data-store.json', join('data-store', 'manifest.json')].map((name) => join(astroDir, name));
                const told = new Map();
                const tellAstro = (file, page, req) => {
                    const stamp = stampOf(basename(file));
                    if (told.get(file) === stamp) return;
                    told.set(file, stamp);
                    setTimeout(async () => {
                        const answer = await fetch(new URL(page, origin(req)), { headers: { accept: 'text/html' } }).catch(() => null);
                        if (answer?.status !== 404 || !existsSync(file)) return;
                        server.watcher?.emit('add', file);
                        for (const store of stores.filter(existsSync)) server.watcher?.emit('change', store);
                    }, 1500).unref();
                };

                const servePreview = async (req, res, slug, shown) => {
                    const started = Date.now();
                    const seen = changes;
                    const file = draftFile(slug);
                    const source = file ? readFileSync(file, 'utf8') : '';
                    const page = fill(settings.preview, { slug });
                    let upstream;
                    try {
                        upstream = await fetch(new URL(page, origin(req)), { headers: { accept: 'text/html' } });
                    } catch (err) {
                        sendErrorDocument(res, { message: `Could not render the preview: ${err.message}` });
                        return;
                    }
                    const html = await upstream.text();
                    if (upstream.status === 404 && file) tellAstro(file, page, req);
                    if (!upstream.ok) {
                        const recent = upstream.status >= 500 ? await errorSince(started, 1000) : null;
                        const title = /<title>([^<]*)<\/title>/.exec(html)?.[1];
                        sendErrorDocument(res, recent ?? {
                            status: upstream.status,
                            message: upstream.status === 404
                                ? `${page} doesn't exist yet. Astro may still be loading the new file.`
                                : `${title ?? 'Render error'} (HTTP ${upstream.status}). The dev server terminal has the details.`
                        });
                        return;
                    }
                    const text = html
                        .replace(/<script type="module" src="\/@vite\/client"><\/script>/g, '')
                        .replace(/<script type="module" src="[^"]*\/dev-toolbar\/entrypoint\.js[^"]*"><\/script>/g, '')
                        .replace(/<script>window\.__astro_dev_toolbar__[\s\S]*?<\/script>/g, '');
                    const id = sha(`${serverStart} ${seen} ${source} ${maskIds(text)}`);
                    if (id === shown) {
                        sendMarker(res, 'drafts-editor-same', id);
                        return;
                    }
                    // First in <head>, ahead of any CSP <meta>, which only
                    // applies to what follows it
                    const head = `<meta name="drafts-editor-render" content="${id}"><script src="${base}preview.js"></script>`;
                    sendText(res, text.replace(/<head(?:\s[^>]*)?>/i, (tag) => tag + head), 'text/html; charset=utf-8');
                };

                // ---- API ---------------------------------------------------------
                const listDrafts = () => readdirSync(draftsDir)
                    .filter((name) => /\.mdx?$/.test(name) && name !== 'README.md')
                    .map((name) => {
                        const file = join(draftsDir, name);
                        const ext = extname(name);
                        let title = name;
                        let date = null;
                        try {
                            const { frontmatter } = parseFrontmatter(readFileSync(file, 'utf8'));
                            title = frontmatter.title ?? name;
                            date = frontmatter.date ? new Date(frontmatter.date).toISOString().slice(0, 10) : null;
                        } catch {
                            // Broken front matter: list it by file name
                        }
                        return { slug: basename(name, ext), file: draftsLabel + name, ext, title: String(title), date, mtime: statSync(file).mtimeMs };
                    })
                    .sort((a, b) => b.mtime - a.mtime);

                const api = async (req, res, path) => {
                    const method = req.method ?? 'GET';
                    // Also without a drafts folder: a browser doesn't try again
                    // after an error here, and the folder can come back
                    if (path === 'events' && method === 'GET') {
                        res.writeHead(200, {
                            'Content-Type': 'text/event-stream',
                            'Cache-Control': 'no-store',
                            Connection: 'keep-alive'
                        });
                        res.write(': connected\n\n');
                        clients.add(res);
                        req.on('close', () => clients.delete(res));
                        return;
                    }

                    if (!existsSync(draftsDir)) {
                        sendJson(res, 503, { error: `${draftsLabel} doesn't exist. Create it, or point the drafts option at your drafts folder.` });
                        return;
                    }
                    watchDrafts();
                    if (method !== 'GET' && !trusted(req)) {
                        sendJson(res, 403, { error: 'Missing editor header.' });
                        return;
                    }

                    if (path === 'components' && method === 'GET') {
                        const names = componentsDir && existsSync(componentsDir)
                            ? readdirSync(componentsDir).filter((n) => n.endsWith('.astro')).map((n) => n.slice(0, -6))
                            : [];
                        sendJson(res, 200, { components: names });
                        return;
                    }

                    if (path === 'drafts' && method === 'GET') {
                        sendJson(res, 200, { drafts: listDrafts() });
                        return;
                    }

                    if (path === 'drafts' && method === 'POST') {
                        const { slug, title, format } = JSON.parse((await readBody(req, 1e5)).toString('utf8'));
                        if (typeof slug !== 'string' || !SLUG.test(slug)) {
                            sendJson(res, 400, { error: 'Use a kebab-case slug, like my-post-title.' });
                            return;
                        }
                        const taken = slugTaken(slug);
                        if (taken) {
                            sendJson(res, 409, { error: taken });
                            return;
                        }
                        const ext = format === 'md' ? '.md' : '.mdx';
                        // Local calendar date (en-CA formats as YYYY-MM-DD), not UTC
                        const source = settings.template({
                            title: String(title || slug.replace(/-/g, ' ')),
                            slug,
                            date: new Date().toLocaleDateString('en-CA'),
                            format: ext.slice(1)
                        });
                        writeFileSync(join(draftsDir, slug + ext), source);
                        sendJson(res, 201, { slug });
                        return;
                    }

                    const publishMatch = /^drafts\/([^/]+)\/publish$/.exec(path);
                    if (publishMatch && method === 'POST') {
                        const slug = publishMatch[1];
                        if (!publishedDir) {
                            sendJson(res, 404, { error: 'Publishing is off (the publish option).' });
                            return;
                        }
                        const file = SLUG.test(slug) ? draftFile(slug) : null;
                        if (!file) {
                            sendJson(res, 404, { error: `No draft named ${slug}.` });
                            return;
                        }
                        const { keepDate } = JSON.parse((await readBody(req, 1e5)).toString('utf8'));
                        const ext = extname(file);
                        const source = readFileSync(file, 'utf8');
                        const problems = checkDraft(source, ext, settings.required);
                        if (problems.length > 0) {
                            sendJson(res, 422, { error: `Fix its ${problems.length === 1 ? 'problem' : `${problems.length} problems`} first.`, problems });
                            return;
                        }
                        const clash = ['.md', '.mdx'].map((e) => join(publishedDir, slug + e)).find((f) => existsSync(f));
                        if (clash) {
                            sendJson(res, 409, { error: `${posix(relative(root, clash))} already exists; not overwriting it.` });
                            return;
                        }
                        const notes = [];
                        // Local calendar date (en-CA formats as YYYY-MM-DD), not UTC
                        const date = new Date().toLocaleDateString('en-CA');
                        let text = source;
                        if (!keepDate) {
                            const frontMatter = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---/.exec(source)?.[0];
                            if (frontMatter && /^date:/m.test(frontMatter)) {
                                text = frontMatter.replace(/^date:[^\r\n]*/m, `date: ${date}`) + source.slice(frontMatter.length);
                            } else {
                                notes.push('It has no date: line, so none was set.');
                            }
                        }
                        if (typeof settings.publish === 'function') {
                            const result = settings.publish({ source: text, slug, ext, date });
                            if (typeof result === 'string') {
                                text = result;
                            } else if (result && typeof result.source === 'string') {
                                text = result.source;
                                notes.push(...(result.notes ?? []));
                            }
                        }
                        // Imports relative to the drafts folder point elsewhere now
                        const relativeImports = [...text.matchAll(/^import\s+(?:.*?\s+from\s+)?['"](\.{1,2}\/[^'"]*)['"]/gm)].map((m) => m[1]);
                        if (relativeImports.length > 0) {
                            notes.push(`Check its relative imports, which moved with it: ${relativeImports.join(', ')}.`);
                        }
                        const to = join(publishedDir, slug + ext);
                        mkdirSync(publishedDir, { recursive: true });
                        writeFileSync(to, text);
                        unlinkSync(file);
                        const assets = settings.assets ? assetsDir(slug) : null;
                        sendJson(res, 200, {
                            file: posix(relative(root, to)),
                            url: fill(settings.preview, { slug }),
                            assets: assets && existsSync(assets) ? `${posix(relative(root, assets))}/` : null,
                            notes
                        });
                        return;
                    }

                    const findMatch = /^drafts\/([^/]+)\/find$/.exec(path);
                    if (findMatch && method === 'POST') {
                        const { content, published } = JSON.parse((await readBody(req, 8e6)).toString('utf8'));
                        if (typeof content !== 'string') {
                            sendJson(res, 400, { error: 'content must be a string.' });
                            return;
                        }
                        sendJson(res, 200, { file: findText(findMatch[1], content, published === true) });
                        return;
                    }

                    const draftMatch = /^drafts\/([^/]+)$/.exec(path);
                    if (draftMatch) {
                        const slug = draftMatch[1];
                        // The body first, so nothing below spans an await: the
                        // file can't come or go between a check and a write
                        const body = method === 'PUT' ? JSON.parse((await readBody(req, 8e6)).toString('utf8')) : null;
                        const file = SLUG.test(slug) ? draftFile(slug) : null;
                        if (!file && body?.create === true && SLUG.test(slug)) {
                            // The open draft's file is gone, and the editor has its text
                            const { content, ext } = body;
                            if (typeof content !== 'string' || !['.md', '.mdx'].includes(ext)) {
                                sendJson(res, 400, { error: 'create needs content and an ext, .md or .mdx.' });
                                return;
                            }
                            const taken = slugTaken(slug);
                            if (taken) {
                                sendJson(res, 409, { error: taken });
                                return;
                            }
                            // wx: never write over a file, even one that just appeared
                            writeFileSync(join(draftsDir, slug + ext), content, { flag: 'wx' });
                            sendJson(res, 200, { hash: sha(content), problems: checkDraft(content, ext, settings.required) });
                            return;
                        }
                        if (!file) {
                            sendJson(res, 404, { error: `No draft named ${slug}.` });
                            return;
                        }
                        const ext = extname(file);
                        if (method === 'GET') {
                            // New since the last look: its going counts from here
                            if (!reported.has(basename(file))) reported.set(basename(file), stampOf(basename(file)));
                            const content = readFileSync(file, 'utf8');
                            sendJson(res, 200, { slug, file: draftsLabel + basename(file), ext, content, hash: sha(content), problems: checkDraft(content, ext, settings.required) });
                            return;
                        }
                        if (method === 'PUT') {
                            const { content, baseHash } = body;
                            if (typeof content !== 'string') {
                                sendJson(res, 400, { error: 'content must be a string.' });
                                return;
                            }
                            const current = readFileSync(file, 'utf8');
                            const currentHash = sha(current);
                            if (baseHash !== currentHash) {
                                sendJson(res, 409, { content: current, hash: currentHash });
                                return;
                            }
                            // The editor works in \n; keep the file's own line endings
                            const text = current.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content;
                            if (text !== current) writeFileSync(file, text);
                            sendJson(res, 200, { hash: sha(text), problems: checkDraft(content, ext, settings.required) });
                            return;
                        }
                    }

                    const assetMatch = /^assets\/([^/]+)$/.exec(path);
                    if (assetMatch && method === 'POST') {
                        const slug = assetMatch[1];
                        if (!settings.assets) {
                            sendJson(res, 404, { error: 'Image uploads are off (the assets option).' });
                            return;
                        }
                        if (!SLUG.test(slug)) {
                            sendJson(res, 400, { error: 'Bad slug.' });
                            return;
                        }
                        const requested = decodeURIComponent(String(req.headers['x-file-name'] ?? 'image.png'));
                        const ext = extname(requested).toLowerCase();
                        if (!IMAGE_TYPES.has(ext)) {
                            sendJson(res, 415, { error: `Only images can be pasted (${[...IMAGE_TYPES].join(', ')}).` });
                            return;
                        }
                        const stem = basename(requested, extname(requested)).toLowerCase()
                            .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'image';
                        // The whole body first: picking a free name and writing
                        // it must not span an await, or two uploads with one
                        // name (pastes in the same second) both pick it
                        const image = await readBody(req, MAX_IMAGE_BYTES);
                        const dir = assetsDir(slug);
                        mkdirSync(dir, { recursive: true });
                        let name = stem + ext;
                        for (let i = 2; existsSync(join(dir, name)); i++) name = `${stem}-${i}${ext}`;
                        writeFileSync(join(dir, name), image);
                        sendJson(res, 201, {
                            url: `/${posix(relative(publicDir, join(dir, name)))}`,
                            dir: `${posix(relative(root, dir))}/`
                        });
                        return;
                    }

                    sendJson(res, 404, { error: `No route for ${method} ${base}api/${path}.` });
                };

                server.middlewares.use(async (req, res, next) => {
                    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');
                    if (pathname !== base.slice(0, -1) && !pathname.startsWith(base)) {
                        next();
                        return;
                    }
                    const rest = pathname.slice(base.length);
                    try {
                        const theme = /^theme-(\d+)\.css$/.exec(rest);
                        if (rest.startsWith('api/')) {
                            await api(req, res, rest.slice(4));
                        } else if (rest === 'editor.css') {
                            sendText(res, readFileSync(join(here, 'editor.css')), 'text/css; charset=utf-8');
                        } else if (theme && stylesheets[theme[1]]) {
                            sendText(res, readFileSync(stylesheets[theme[1]]), 'text/css; charset=utf-8');
                        } else if (rest === 'preview.js') {
                            sendText(res, `(${holdReloads})();`, 'text/javascript; charset=utf-8');
                        } else if (rest.startsWith('preview/')) {
                            const slug = rest.slice('preview/'.length).replace(/\/$/, '');
                            if (!SLUG.test(slug)) {
                                sendJson(res, 400, { error: 'Bad slug.' });
                                return;
                            }
                            await servePreview(req, res, slug, searchParams.get('shown'));
                        } else if (req.method === 'GET' && (rest === '' || SLUG.test(rest.replace(/\/$/, '')))) {
                            sendText(res, editorPage(), 'text/html; charset=utf-8');
                        } else {
                            next();
                        }
                    } catch (err) {
                        logger.error(err.stack ?? String(err));
                        if (!res.headersSent) sendJson(res, err.status ?? 500, { error: err.message });
                    }
                });

                // Astro restarts the server when its config changes
                server.httpServer?.once('close', () => {
                    clearInterval(ping);
                    clearInterval(look);
                    watcher?.close();
                    clients.forEach((res) => res.end());
                });

                server.httpServer?.once('listening', () => {
                    setTimeout(() => {
                        const url = server.resolvedUrls?.local?.[0] ?? 'http://localhost:4321/';
                        logger.info(`Drafts editor: ${new URL(base, url)}`);
                    }, 0);
                });
            }
        }
    };
}
