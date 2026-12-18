// The editor page (client.js) in headless Chrome, on a fresh copy of the demo
// under astro dev. Covers the first page load after a cold start, when the
// preview reloads itself, and how saving and reading the draft back race in
// the browser, with the test deciding when the editor's requests get their
// answers. Needs Chrome or Edge, or CHROME_PATH set to another Chromium;
// without one it's skipped, except in CI. ASTRO_DRAFTS_EDITOR_UI_TEST_PORT
// picks the dev server's port (default 14323).
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { copyDemo, packageRoot } from '../bin/demo.mjs';
import { startDev, stop } from './dev-server.mjs';

const port = process.env.ASTRO_DRAFTS_EDITOR_UI_TEST_PORT ?? '14323';
const dir = join(packageRoot, `.demo-test-${process.pid}`);
const START = '---\ntitle: "Race"\ndate: 2026-01-02\n---\n\nText.\n';
const SLUGS = ['race-saved', 'race-typing'];
const draftFile = (slug) => join(dir, 'drafts', `${slug}.md`);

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

const browser = await launch();
const skip = !browser && 'no Chrome or Edge (set CHROME_PATH)';
let server;
let editorUrl;

before(async () => {
    if (!browser) return;
    rmSync(dir, { recursive: true, force: true });
    copyDemo(dir);
    for (const slug of SLUGS) writeFileSync(draftFile(slug), START);
    ({ child: server, editorUrl } = await startDev(dir, port));
}, { timeout: 150_000 });

after(async () => {
    await browser?.close();
    await stop(server);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Before the editor's own script: plain keys (no vim), and a record of the
// `file` events the page hears from the server's watcher
const INIT = `(() => {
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

const editorState = (page) => page.evaluate(() => {
    const status = document.querySelector('#save-status');
    const banner = document.querySelector('#banner');
    return {
        doc: [...document.querySelectorAll('.cm-content .cm-line')].map((line) => line.textContent).join('\n'),
        status: status.dataset.state ?? '',
        banner: banner.hidden ? '' : banner.textContent
    };
});

async function until(check, message, ms = 15_000) {
    for (let waited = 0; ; waited += 50) {
        const value = await check();
        if (value) return value;
        if (waited > ms) assert.fail(message);
        await delay(50);
    }
}

// Runs first, so the page it opens is the dev server's first browser. On a
// cold start Astro's first content sync asks Vite for a full reload before
// any browser is connected, and Vite hands that to the first page that
// connects: the preview, whose stylesheet module loads Vite's client. The
// preview then reloads itself, and the editor has to set up the new document
// again (double-click to source, scroll sync, links) as it does a render.
describe('the first page load after a cold start', { skip }, () => {
    test('double-clicking the preview moves the cursor there, also after the preview reloads itself', { timeout: 90_000 }, async (t) => {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        // Navigations of the preview frames: [time, url]
        const loads = [];
        page.on('framenavigated', (frame) => {
            if (frame !== page.mainFrame()) loads.push([Date.now(), frame.url()]);
        });
        await page.addInitScript(INIT);
        await page.goto(new URL('welcome', editorUrl).href);

        const source = readFileSync(join(dir, 'drafts', 'welcome.mdx'), 'utf8').split('\n');
        const lineOf = (start) => source.findIndex((line) => line.startsWith(start)) + 1;
        const preview = async () => (await page.$('.frame.is-front')).contentFrame();
        // Waits until the previews have stopped navigating for `quiet` ms
        const settled = async (quiet = 1500) => {
            await until(() => loads.length && Date.now() - loads[loads.length - 1][0] > quiet, "the preview didn't settle", 30_000);
            await (await preview()).waitForLoadState('load');
            await until(async () => (await preview()).locator('p[data-line]').first().isVisible(), 'the preview has no paragraphs');
        };
        const jump = async (text) => {
            const line = lineOf(text);
            assert.ok(line > 1, text);
            await (await preview()).locator('p[data-line]', { hasText: text }).dblclick();
            const at = () => page.textContent('#cursor-pos');
            for (let waited = 0; waited < 3000 && !(await at()).startsWith(`Ln ${line},`); waited += 50) await delay(50);
            assert.match(await at(), new RegExp(`^Ln ${line},`), `double-clicking "${text}" didn't move the cursor to its line`);
        };

        await settled();
        const url = (await preview()).url();
        const reloads = loads.filter(([, href]) => href === url).length - 1;
        t.diagnostic(`the preview reloaded itself ${reloads} time(s) after the first render`);
        await jump('Vim keys are on');

        // The same reload, made on purpose, in case Astro or Vite stop sending it
        const count = loads.length;
        await (await preview()).evaluate(() => { setTimeout(() => window.location.reload()); });
        await until(() => loads.length > count, "the preview didn't reload");
        await settled();
        assert.equal((await preview()).url(), url, 'the preview reloaded to the same render');
        await jump('This post is a draft');
        assert.deepEqual(errors, []);
        await page.close();
    });
});

// Opens `slug` in the editor, types " one", and resolves once the editor is
// reading the draft back after that save: a read held until `release()`,
// which then answers with what was on disk when the read arrived. Each
// save's answer waits until the page has heard the watcher's `file` event
// for it, which is what sends the editor to read the draft back.
async function heldRead(slug) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.addInitScript(INIT);
    await page.goto(new URL(slug, editorUrl).href);
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('Text.'));

    let armed = false;
    let read = null;
    await page.route(`**/edit/api/drafts/${slug}`, async (route) => {
        const method = route.request().method();
        if (method === 'PUT') {
            const response = await route.fetch();
            const { hash } = await response.json();
            await page.waitForFunction((saved) => window.__fileEvents.includes(saved), hash, { timeout: 10_000 });
            await route.fulfill({ response });
        } else if (method === 'GET' && armed && !read) {
            const response = await route.fetch();
            let release;
            read = { content: (await response.json()).content, release: () => release() };
            await new Promise((resolve) => { release = resolve; });
            await route.fulfill({ response });
        } else {
            await route.continue();
        }
    });
    const type = async (text) => {
        await page.focus('.cm-content');
        await page.keyboard.press('ControlOrMeta+End');
        await page.keyboard.type(text);
    };

    armed = true;
    await type(' one');
    await until(() => read, "the editor didn't read the draft back after its save");
    assert.equal(read.content, `${START} one`);
    return { page, errors, type, release: read.release };
}

describe('saving while the editor reads the draft back', { skip }, () => {
    test('a save that lands during the read is kept', { timeout: 60_000 }, async () => {
        const slug = 'race-saved';
        const { page, errors, type, release } = await heldRead(slug);
        await type(' two');
        await until(() => readFileSync(draftFile(slug), 'utf8') === `${START} one two`, 'the second save never reached the disk');
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't say saved");
        await delay(300);

        release();
        await delay(1000);
        const state = await editorState(page);
        assert.equal(state.doc, `${START} one two`, 'the read put back text from before the save');
        assert.equal(state.status, 'saved');
        assert.equal(state.banner, '');
        assert.equal(readFileSync(draftFile(slug), 'utf8'), state.doc);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('typing on after that save is no conflict', { timeout: 60_000 }, async () => {
        const slug = 'race-typing';
        const { page, errors, type, release } = await heldRead(slug);
        await type(' two');
        await until(() => readFileSync(draftFile(slug), 'utf8') === `${START} one two`, 'the second save never reached the disk');
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't say saved");
        await delay(300);

        // Unsaved text in the editor when the old read comes back
        await type(' three');
        release();
        await delay(300);
        let state = await editorState(page);
        assert.notEqual(state.status, 'conflict', `a conflict with nobody else editing: ${state.banner}`);
        assert.equal(state.banner, '');

        await until(async () => (state = await editorState(page)).status === 'saved', `the editor stopped saving (${state.status}: ${state.banner})`);
        assert.equal(state.doc, `${START} one two three`);
        assert.equal(readFileSync(draftFile(slug), 'utf8'), state.doc);
        assert.deepEqual(errors, []);
        await page.close();
    });
});
