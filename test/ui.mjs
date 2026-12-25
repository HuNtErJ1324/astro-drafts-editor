// What the two browser test files (ui-*.test.mjs) share: the editor page
// (client.js) in headless Chrome, on a fresh copy of the demo under astro dev.
// Each file gets a copy, a dev server and a browser of its own, so npm test can
// run them side by side. The longer one sets how long that takes, so keep them
// even. Needs Chrome or Edge, or CHROME_PATH set to another Chromium; without
// one they're skipped, except in CI. ASTRO_DRAFTS_EDITOR_UI_TEST_PORT picks the
// dev server's port (default 14323, or the next free one).
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before } from 'node:test';
import { chromium } from 'playwright-core';
import { copyDemo, packageRoot } from '../bin/demo.mjs';
import { startDev, stop } from './dev-server.mjs';

const port = process.env.ASTRO_DRAFTS_EDITOR_UI_TEST_PORT ?? '14323';
export const dir = join(packageRoot, `.demo-test-${process.pid}`);
export const START = '---\ntitle: "Race"\ndate: 2026-01-02\n---\n\nText.\n';
const SLUGS = ['race-saved', 'race-typing'];
export const draftFile = (slug) => join(dir, 'drafts', `${slug}.md`);
export const FRONT_MATTER = '---\ntitle: "Draft"\ndate: 2026-01-02\n---\n\n';
const WORDS = "import Callout from '@/components/Callout.astro';\n\nOne two three.\n\n<Callout type=\"tip\">\nFour five.\n</Callout>\n\nSix seven.\n\n<Callout title={'a > b'} />\n\n| a |\n| --- |\n| b |\n";

async function launch() {
    const attempts = process.env.CHROME_PATH
        ? [{ executablePath: process.env.CHROME_PATH }]
        : [{ channel: 'chrome' }, { channel: 'msedge' }, {}];
    const errors = [];
    for (const options of attempts) {
        try {
            return await chromium.launch(options);
        } catch (err) {
            errors.push(err.message.split('\n')[0]);
        }
    }
    if (process.env.CI) throw new Error(`No browser for the UI test:\n${errors.join('\n')}`);
    return null;
}

export const browser = await launch();
export const skip = !browser && 'no Chrome or Edge (set CHROME_PATH)';
let server;
export let editorUrl;

before(async () => {
    if (!browser) return;
    rmSync(dir, { recursive: true, force: true });
    copyDemo(dir);
    for (const slug of SLUGS) writeFileSync(draftFile(slug), START);
    // Before the start, since Astro 7.5 can't render an MDX file added later
    // (newMdxBug in demo.test.mjs). The other tests add .md files.
    writeFileSync(join(dir, 'drafts', 'words.mdx'), FRONT_MATTER + WORDS);
    ({ child: server, editorUrl } = await startDev(dir, port));
}, { timeout: 150_000 });

after(async () => {
    await browser?.close();
    await stop(server);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Before the editor's own script: plain keys (no vim), and a record of the
// `file` events the page hears from the server's watcher
export const INIT = `(() => {
    localStorage.setItem('drafts-editor:vim', 'false');
    window.__fileEvents = [];
    const Source = window.EventSource;
    window.EventSource = class extends Source {
        constructor(...args) {
            super(...args);
            this.addEventListener('file', (event) => window.__fileEvents.push(JSON.parse(event.data).hash));
        }
    };
})();`;

export const editorState = (page) => page.evaluate(() => {
    const status = document.querySelector('#save-status');
    const banner = document.querySelector('#banner');
    return {
        doc: [...document.querySelectorAll('.cm-content .cm-line')].map((line) => line.textContent).join('\n'),
        status: status.dataset.state ?? '',
        banner: banner.hidden ? '' : banner.textContent
    };
});

export async function until(check, message, ms = 15_000) {
    for (let waited = 0; ; waited += 50) {
        const value = await check();
        if (value) return value;
        if (waited > ms) assert.fail(message);
        await delay(50);
    }
}

// Opens a draft in the editor and waits for its preview
export async function open(name, { vim = false, viewport, context } = {}) {
    const page = await (context ? context.newPage() : browser.newPage({ viewport }));
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.addInitScript(INIT);
    if (vim) await page.addInitScript(() => localStorage.setItem('drafts-editor:vim', 'true'));
    await page.goto(new URL(name.replace(/\.mdx?$/, ''), editorUrl).href);
    await until(() => previewText(page), `${name} has no preview`);
    await page.focus('.cm-content');
    return { page, file: join(dir, 'drafts', name), errors };
}

// The same for a new draft, with `body` in it
export async function openNew(name, body, options) {
    writeFileSync(join(dir, 'drafts', name), FRONT_MATTER + body);
    return open(name, options);
}

// A new render takes the place of the frame, also between these two steps
export const front = (page) => until(async () => (await page.$('.frame.is-front'))?.contentFrame(), 'no preview');
export const previewText = async (page) => (await front(page)).evaluate(() => document.querySelector('article')?.textContent ?? '').catch(() => '');
export const onDisk = (file) => readFileSync(file, 'utf8').slice(FRONT_MATTER.length);
export const typeAtEnd = async (page, text) => {
    await page.focus('.cm-content');
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(text);
};
export const press = (page, label) => page.click(`#banner button:text-is("${label}")`);
export const inMenu = (page) => page.$$eval('#draft-select option', (options) => options.map((option) => option.textContent));
// The texts this browser keeps, by their key
export const copies = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)
    .filter(([key]) => key.startsWith('drafts-editor:backup:'))
    .map(([key, value]) => [key.slice('drafts-editor:backup:'.length), JSON.parse(value).text])));
// Answers yes to every question of the browser's own, and lists them
export const acceptDialogs = (page) => {
    const dialogs = [];
    page.on('dialog', async (dialog) => {
        dialogs.push(dialog.type());
        await dialog.accept();
    });
    return dialogs;
};
export const switchTo = async (page, slug) => {
    await page.selectOption('#draft-select', slug);
    await until(async () => new RegExp(`/${slug}\\.mdx?$`).test(await page.textContent('#file-path')), `${slug} didn't open`);
};

// For the tests on text the browser kept, in both files
export const failSaves = async (page, slug) => {
    await page.route(`**/api/drafts/${slug}`, (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
    return () => page.unroute(`**/api/drafts/${slug}`);
};
// Types with the saves failing, and closes the tab
export const leaveUnsaved = async (name, text, context) => {
    const { page, file } = await openNew(name, 'Old.\n', { context });
    await failSaves(page, name.replace('.md', ''));
    await typeAtEnd(page, text);
    await until(async () => Object.keys(await copies(page)).length, 'the text has no copy');
    await page.close();
    return file;
};
export const conflict = (page) => until(async () => (await editorState(page)).status === 'conflict', 'no question');
