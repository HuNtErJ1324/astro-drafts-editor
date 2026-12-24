// The editor page (client.js) in headless Chrome, on a fresh copy of the demo
// under astro dev. Covers the first page load after a cold start, when the
// preview reloads itself; how saving and reading the draft back race in
// the browser, with the test deciding when the editor's requests get their
// answers; and the everyday things a writer does. Needs Chrome or Edge, or
// CHROME_PATH set to another Chromium; without one it's skipped, except in CI.
// ASTRO_DRAFTS_EDITOR_UI_TEST_PORT picks the dev server's port (default 14323).
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
const FRONT_MATTER = '---\ntitle: "Draft"\ndate: 2026-01-02\n---\n\n';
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

const browser = await launch();
const skip = !browser && 'no Chrome or Edge (set CHROME_PATH)';
let server;
let editorUrl;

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
        // Waits until the previews have stopped navigating for `quiet` ms, with
        // no render on its way. One that comes in all the same takes the place
        // of the frame being looked at, and then this starts over.
        const settled = async (quiet = 1500) => {
            const calm = async () => loads.length && Date.now() - loads[loads.length - 1][0] > quiet && (await page.$$('.frame')).length === 1;
            const shown = async () => {
                const frame = await preview();
                await frame.waitForLoadState('load');
                return frame.locator('p[data-line]').first().isVisible();
            };
            await until(async () => await calm() && await shown().catch(() => false) && calm(), "the preview didn't settle on a page with paragraphs", 30_000);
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

// Opens a draft in the editor and waits for its preview
async function open(name, { vim = false, viewport, context } = {}) {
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
async function openNew(name, body, options) {
    writeFileSync(join(dir, 'drafts', name), FRONT_MATTER + body);
    return open(name, options);
}

// A new render takes the place of the frame, also between these two steps
const front = (page) => until(async () => (await page.$('.frame.is-front'))?.contentFrame(), 'no preview');
const previewText = async (page) => (await front(page)).evaluate(() => document.querySelector('article')?.textContent ?? '').catch(() => '');
const onDisk = (file) => readFileSync(file, 'utf8').slice(FRONT_MATTER.length);
const typeAtEnd = async (page, text) => {
    await page.focus('.cm-content');
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(text);
};
const press = (page, label) => page.click(`#banner button:text-is("${label}")`);
const inMenu = (page) => page.$$eval('#draft-select option', (options) => options.map((option) => option.textContent));
// The texts this browser keeps, by their key
const copies = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)
    .filter(([key]) => key.startsWith('drafts-editor:backup:'))
    .map(([key, value]) => [key.slice('drafts-editor:backup:'.length), JSON.parse(value).text])));
// Answers yes to every question of the browser's own, and lists them
const acceptDialogs = (page) => {
    const dialogs = [];
    page.on('dialog', async (dialog) => {
        dialogs.push(dialog.type());
        await dialog.accept();
    });
    return dialogs;
};
const switchTo = async (page, slug) => {
    await page.selectOption('#draft-select', slug);
    await until(async () => new RegExp(`/${slug}\\.mdx?$`).test(await page.textContent('#file-path')), `${slug} didn't open`);
};

describe('writing', { skip }, () => {
    test('Ctrl+B, Ctrl+I and Ctrl+E format a vim selection', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('visual.md', 'alpha beta\n', { vim: true });
        await page.keyboard.type('gg5jviw');
        await page.keyboard.press('Control+b');
        await until(() => onDisk(file) === '**alpha** beta\n', 'Ctrl+B left the selection alone');
        await page.keyboard.press('Control+b');
        await until(() => onDisk(file) === 'alpha beta\n', "a second Ctrl+B didn't take the marks off");
        await page.keyboard.press('Control+e');
        await until(() => onDisk(file) === '`alpha` beta\n', 'Ctrl+E left the selection alone');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('counts the words between components, not the tags', { timeout: 60_000 }, async () => {
        const { page } = await open('words.mdx');
        assert.match(await page.textContent('#word-count'), /^9 words/);
        await page.close();
    });

    test('a hint outlasts the autosave', { timeout: 60_000 }, async () => {
        const { page, file } = await openNew('hint.md', 'Text\n');
        await page.keyboard.press('ControlOrMeta+End');
        await page.keyboard.press('ControlOrMeta+Shift+F');
        await until(() => onDisk(file).includes('[^1]: '), "the footnote wasn't saved");
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't say saved");
        assert.match(await page.textContent('#flash'), /^footnote added/);
        await until(async () => (await page.textContent('#flash')) === '', 'the hint stayed');
        await page.close();
    });

    test('undo still works after a look at another draft', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('undo.md', 'Kept.\n');
        await typeAtEnd(page, 'Mistake');
        await switchTo(page, 'race-saved');
        assert.equal(onDisk(file), 'Kept.\nMistake');
        await switchTo(page, 'undo');
        await page.keyboard.press('ControlOrMeta+z');
        await until(() => onDisk(file) === 'Kept.\n', "Ctrl+Z didn't take the text out");

        // Changed on disk meanwhile: the file wins, with no history to undo it by
        await switchTo(page, 'race-saved');
        writeFileSync(file, `${FRONT_MATTER}Rewritten.\n`);
        await switchTo(page, 'undo');
        await page.keyboard.press('ControlOrMeta+z');
        await delay(700);
        assert.equal(onDisk(file), 'Rewritten.\n');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('one press of Back returns to the previous draft and its preview', { timeout: 60_000 }, async () => {
        const { page, errors } = await openNew('back.md', 'Where I was.\n');
        // Renders that must not count as places to go back to
        for (const text of ['one ', 'two ']) {
            await typeAtEnd(page, text);
            await until(async () => (await previewText(page)).includes(text.trim()), "the preview didn't catch up");
        }
        await switchTo(page, 'race-saved');
        await until(async () => (await previewText(page)).includes('Race'), "the other draft's preview didn't show");
        await page.goBack();
        await until(async () => (await page.textContent('#file-path')) === 'drafts/back.md', "Back didn't open the previous draft");
        assert.equal(new URL(page.url()).pathname, '/edit/back');
        await until(async () => (await previewText(page)).includes('Where I was.'), 'the preview is blank');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('quick presses of Back end on the right draft, with a preview that follows', { timeout: 90_000 }, async () => {
        const { page, errors } = await openNew('first.md', 'The first.\n');
        for (const slug of ['race-saved', 'race-typing', 'back']) {
            await switchTo(page, slug);
            await until(async () => (await previewText(page)).includes(slug === 'back' ? 'Where I was.' : 'Race'), `${slug} has no preview`);
        }
        await page.evaluate(async () => {
            for (let i = 0; i < 3; i++) {
                window.history.back();
                await new Promise((resolve) => setTimeout(resolve, 30));
            }
        });
        await until(async () => (await page.textContent('#file-path')) === 'drafts/first.md', "Back didn't open the first draft");
        await until(async () => (await previewText(page)).includes('The first.'), 'the preview is blank', 8000);
        await typeAtEnd(page, 'Typed.');
        await until(async () => (await previewText(page)).includes('Typed.'), "the preview doesn't follow", 8000);
        assert.equal(new URL(page.url()).pathname, '/edit/first');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test("Back stays on the open draft when the dev server doesn't answer", { timeout: 60_000 }, async () => {
        const { page, errors } = await openNew('offline.md', 'Here.\n');
        await switchTo(page, 'race-saved');
        await switchTo(page, 'offline');
        await page.route('**/api/drafts/race-saved', (route) => route.abort());
        await page.evaluate(() => window.history.back());
        await until(async () => (await editorState(page)).banner.includes("Couldn't open race-saved"), 'no word on why it stayed closed');
        await until(() => new URL(page.url()).pathname === '/edit/offline', "the address isn't the open draft's");
        assert.equal(await page.inputValue('#draft-select'), 'offline');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test("a draft the site doesn't render says so at once", { timeout: 60_000 }, async () => {
        const { page } = await openNew('rendered.md', 'Text.\n');
        const error = JSON.stringify({ status: 404, message: 'Left out.' }).replaceAll('"', '&quot;');
        await page.route('**/edit/preview/race-saved/**', (route) => route.fulfill({
            contentType: 'text/html',
            body: `<!DOCTYPE html><html><head><meta name="drafts-editor-error" content="${error}"></head><body></body></html>`
        }));
        await switchTo(page, 'race-saved');
        await until(async () => (await page.isVisible('#preview-error')) && (await page.textContent('#preview-error-text')).includes('Left out.'), 'no error', 2000);
        await page.close();
    });

    test('Back leaves a conflict open, and the address on its draft', { timeout: 60_000 }, async () => {
        const { page, errors } = await openNew('before.md', 'Before.\n');
        await switchTo(page, 'race-saved');
        await page.route('**/api/drafts/race-saved', (route) => (route.request().method() === 'PUT'
            ? route.fulfill({ status: 409, json: { content: START, hash: 'theirs' } })
            : route.continue()));
        await typeAtEnd(page, 'mine');
        await until(async () => (await editorState(page)).status === 'conflict', 'no conflict');
        await page.evaluate(() => history.back());
        await until(async () => (await page.textContent('#flash')) === 'resolve the conflict first', 'Back was not refused');
        await until(() => new URL(page.url()).pathname === '/edit/race-saved', "the address isn't the open draft's");
        await until(async () => (await previewText(page)).includes('Race'), "the preview isn't the open draft's");
        const { status, doc } = await editorState(page);
        assert.equal(status, 'conflict');
        assert.match(doc, /mine$/);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('a new draft opens at its end, with no error on the way', { timeout: 60_000 }, async () => {
        const { page, errors } = await openNew('start.md', 'Text.\n');
        await page.evaluate(() => {
            const panel = document.querySelector('#preview-error');
            window.__shown = [];
            new MutationObserver(() => { if (!panel.hidden) window.__shown.push(panel.textContent); }).observe(panel, { attributes: true });
        });
        await page.click('#new-draft');
        await page.fill('#new-title', 'Brand new');
        await page.check('#new-form input[value=md]');
        await page.click('#new-form button[type=submit]');
        await until(async () => (await previewText(page)).includes('Brand new'), 'the new draft has no preview', 30_000);
        assert.deepEqual(await page.evaluate(() => window.__shown), []);
        const lines = readFileSync(draftFile('brand-new'), 'utf8').split('\n').length;
        assert.equal(await page.textContent('#cursor-pos'), `Ln ${lines}, Col 1`);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('an image over the limit says so, and the others still go in', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('images.md', 'Text.\n');
        await page.keyboard.press('ControlOrMeta+End');
        await page.setInputFiles('#image-input', [
            { name: 'huge.png', mimeType: 'image/png', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) },
            { name: 'small.png', mimeType: 'image/png', buffer: Buffer.from('small') }
        ]);
        await until(() => onDisk(file).includes('/assets/blog/images/small.png'), "the small image didn't go in");
        assert.match((await editorState(page)).banner, /huge\.png is 20\.1 MB; the limit is 20 MB\./);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('publishing opens the next draft, or leaves the editor empty', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('release.md', 'Text.\n');
        const publish = async () => {
            await page.click('#publish-draft');
            await page.click('#publish-form button[type=submit]');
            await until(async () => (await editorState(page)).banner.startsWith('Published'), 'no word on where it went');
        };
        const post = (slug) => join(dir, 'src', 'content', 'blog', `${slug}.md`);
        await typeAtEnd(page, 'Done.');
        await publish();
        assert.equal(existsSync(file), false);
        assert.match(readFileSync(post('release'), 'utf8'), /\nDone\.\s*$/);
        assert.match(await page.textContent('#file-path'), /^drafts\/(?!release)/);

        // No drafts left to open
        writeFileSync(draftFile('release-2'), START);
        await until(async () => (await page.$('#draft-select option[value=release-2]')) !== null, "the menu doesn't have it");
        await switchTo(page, 'release-2');
        await page.route('**/edit/api/drafts', (route) => route.fulfill({ json: { drafts: [] } }));
        await publish();
        assert.equal(await page.textContent('#file-path'), '');
        assert.equal(new URL(page.url()).pathname, '/edit/');
        await typeAtEnd(page, 'Nowhere to go.');
        assert.equal((await editorState(page)).doc, '', 'it took text for no draft');
        for (const slug of ['release', 'release-2']) rmSync(post(slug));
        assert.deepEqual(errors, []);
        await page.close();
    });
});

describe('no wrong draft, and no silence', { skip }, () => {
    test('Back closes the publish dialog of the draft it leaves', { timeout: 60_000 }, async () => {
        const { page, errors } = await openNew('not-this.md', 'Text.\n');
        await switchTo(page, 'race-saved');
        await page.click('#publish-draft');
        await until(() => page.$eval('#publish-dialog', (el) => el.open), 'no dialog');
        await page.goBack();
        await until(async () => (await page.textContent('#file-path')) === 'drafts/not-this.md', "Back didn't open the previous draft");
        assert.equal(await page.$eval('#publish-dialog', (el) => el.open), false);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('a page that gets no list of drafts says so', { timeout: 60_000 }, async () => {
        const page = await browser.newPage();
        await page.route('**/edit/api/drafts', (route) => route.abort());
        await page.goto(editorUrl);
        await until(async () => (await editorState(page)).banner.startsWith("Couldn't load the drafts"), 'no message');
        await page.unroute('**/edit/api/drafts');
        await press(page, 'try again');
        await until(async () => (await page.textContent('#file-path')).startsWith('drafts/'), 'no draft opened');
        await page.close();
    });
});

describe("the open draft's file disappears", { skip }, () => {
    const aside = join(dir, 'aside.md');
    const gone = async (page) => until(async () => {
        const { status, banner } = await editorState(page);
        return status === 'error' && banner.includes('was deleted or renamed on disk');
    }, 'no warning that the file is gone');

    test('the warning goes when the file is back, and text typed meanwhile is saved', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('stashed.md', 'Text.\n');
        renameSync(file, aside);
        await gone(page);
        await typeAtEnd(page, 'While gone.');
        await until(async () => (await page.textContent('#save-status')) === 'not on disk', "the editor doesn't say the text isn't on disk");

        // Another draft opens, and the text waits in the menu
        await switchTo(page, 'race-saved');
        assert.match(await page.textContent('#flash'), /your text for stashed is kept/);
        assert.ok((await inMenu(page)).includes('stashed (not on disk)'));
        await switchTo(page, 'stashed');
        assert.match((await editorState(page)).doc, /While gone\.$/);
        assert.match((await editorState(page)).banner, /isn't on disk/);

        renameSync(aside, file);
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't save again");
        assert.equal((await editorState(page)).banner, '');
        assert.equal(onDisk(file), 'Text.\nWhile gone.');
        await until(async () => !(await inMenu(page)).includes('stashed (not on disk)'), 'the menu still says it is gone');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('a reload keeps text that has no file, until it is discarded', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('reloaded.md', 'Text.\n');
        const dialogs = acceptDialogs(page);
        rmSync(file);
        await gone(page);
        await typeAtEnd(page, 'Typed.');
        await page.reload();
        assert.deepEqual(dialogs, ['beforeunload'], 'the reload went ahead without asking');
        await until(async () => (await editorState(page)).banner.includes("reloaded.md isn't on disk"), 'no word on the draft without a file');
        assert.match((await editorState(page)).doc, /Typed\.$/);

        await press(page, 'discard it');
        await until(async () => !['', 'drafts/reloaded.md'].includes(await page.textContent('#file-path')), 'no other draft opened');
        assert.equal(dialogs.at(-1), 'confirm');
        assert.equal((await inMenu(page)).some((name) => name.startsWith('reloaded')), false);
        assert.deepEqual(await copies(page), {});
        assert.equal(existsSync(file), false);
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('a draft that only the editor still has is kept like unsaved text', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('whole.md', 'All of it.\n');
        const dialogs = acceptDialogs(page);
        rmSync(file);
        await gone(page);
        await switchTo(page, 'race-saved');
        assert.match(await page.textContent('#flash'), /your text for whole is kept/);
        await until(async () => (await inMenu(page)).includes('whole (not on disk)'), "the menu doesn't have it");
        await switchTo(page, 'whole');
        await page.reload();
        assert.deepEqual(dialogs, ['beforeunload'], 'the reload went ahead without asking');
        await until(async () => (await editorState(page)).banner.includes("whole.md isn't on disk"), 'no word on the draft without a file');
        assert.match((await editorState(page)).doc, /All of it\.\n$/);

        // Back as it was: nothing left to keep or to ask
        writeFileSync(file, `${FRONT_MATTER}All of it.\n`);
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't notice the file");
        await until(async () => !Object.keys(await copies(page)).length, 'the copy stayed');

        rmSync(file);
        await gone(page);
        await press(page, 'discard it');
        await until(async () => (await page.textContent('#file-path')) !== 'drafts/whole.md', 'no other draft opened');
        assert.deepEqual(dialogs, ['beforeunload', 'confirm'], 'the only copy went without asking');
        assert.deepEqual(await copies(page), {});
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('a draft renamed or published elsewhere is let go without a word', { timeout: 60_000 }, async () => {
        const post = join(dir, 'src', 'content', 'blog', 'sent.md');
        const ways = {
            // As publishing leaves it: another date, and no todo: line
            sent: (file, text) => {
                writeFileSync(post, text.replace('2026-01-02', '2026-03-04').replace('todo: "x"\n', ''));
                rmSync(file);
            },
            named: (file) => renameSync(file, draftFile('renamed'))
        };
        const { page, errors } = await openNew('elsewhere.md', 'Text.\n');
        const dialogs = acceptDialogs(page);
        for (const [slug, move] of Object.entries(ways)) {
            const text = `---\ntitle: "Moved"\ndate: 2026-01-02\ntodo: "x"\n---\n\nThe text of ${slug}.\n`;
            for (const leave of [() => switchTo(page, 'race-saved'), () => page.reload(), () => press(page, 'discard it')]) {
                writeFileSync(draftFile(slug), text);
                await until(async () => (await page.$(`#draft-select option[value=${slug}]`)) !== null, "the menu doesn't have it");
                await switchTo(page, slug);
                const found = page.waitForResponse(`**/api/drafts/${slug}/find`);
                move(draftFile(slug), text);
                await gone(page);
                assert.ok((await (await found).json()).file, "the text wasn't found");
                await leave();
                await until(async () => !['', `drafts/${slug}.md`].includes(await page.textContent('#file-path')), 'no other draft opened');
                assert.deepEqual(dialogs, []);
                assert.deepEqual(await copies(page), {});
                assert.equal((await inMenu(page)).includes(`${slug} (not on disk)`), false);
                rmSync(slug === 'sent' ? post : draftFile('renamed'));
            }
        }
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('front matter typed after it was published elsewhere is kept', { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const { page, file, errors } = await openNew('summed-up.md', 'Text.\n', { context });
        const dialogs = acceptDialogs(page);
        const post = join(dir, 'src', 'content', 'blog', 'summed-up.md');
        mkdirSync(join(post, '..'), { recursive: true });
        renameSync(file, post);
        await gone(page);
        await page.focus('.cm-content');
        await page.keyboard.press('ControlOrMeta+Home');
        await page.keyboard.press('End');
        await page.keyboard.type('\ndescription: "A careful summary"');
        await until(async () => Object.values(await copies(page)).some((text) => text.includes('A careful summary')), 'the text has no copy');
        await delay(1500);
        await switchTo(page, 'race-saved');
        assert.match(await page.textContent('#flash'), /your text for summed-up is kept/);
        assert.ok(Object.values(await copies(page)).some((text) => text.includes('A careful summary')), 'the copy is gone');
        assert.deepEqual(dialogs, []);
        rmSync(post);
        assert.deepEqual(errors, []);
        await context.close();
    });

    test('two tabs with text for it never lose either one', { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const { page, file } = await openNew('twice.md', 'Text.\n', { context });
        const other = await context.newPage();
        await other.addInitScript(INIT);
        await other.goto(page.url());
        await until(async () => (await editorState(other)).doc.includes('Text.'), "the second tab didn't open it");
        rmSync(file);
        await gone(page);
        await gone(other);
        await typeAtEnd(page, 'Mine.');
        await until(async () => Object.values(await copies(page)).some((text) => text.endsWith('Mine.')), 'the text has no copy');
        await switchTo(page, 'race-saved');
        await typeAtEnd(other, 'Theirs.');
        await delay(700);
        // The browser keeps one copy, so the second tab holds on to its text
        await other.selectOption('#draft-select', 'race-saved');
        await until(async () => (await other.textContent('#flash')) === 'not saved yet', 'the second tab let go of its text');
        await press(other, 'save as a new draft');
        await until(() => existsSync(draftFile('twice-2')) && onDisk(draftFile('twice-2')) === 'Text.\nTheirs.', 'no new draft with the text');
        await switchTo(page, 'twice');
        assert.match((await editorState(page)).doc, /Mine\.$/);
        await context.close();
    });

    test('one click puts it back, unless a post has its slug by then', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('restored.md', 'Text.\n');
        rmSync(file);
        await gone(page);
        await typeAtEnd(page, 'More.');
        await delay(700);
        assert.equal(existsSync(file), false, 'the file came back without asking');

        const post = join(dir, 'src', 'content', 'blog', 'restored.md');
        mkdirSync(join(post, '..'), { recursive: true });
        writeFileSync(post, `${FRONT_MATTER}Published.\n`);
        await press(page, 'put it back');
        await until(async () => (await editorState(page)).banner.includes('restored.md already exists in src/content/blog/'), "the clash wasn't explained");
        assert.equal(existsSync(file), false);
        assert.equal(onDisk(post), 'Published.\n');

        rmSync(post);
        await press(page, 'put it back');
        await until(async () => (await editorState(page)).status === 'saved', "the draft wasn't put back");
        assert.equal((await editorState(page)).banner, '');
        assert.equal(onDisk(file), 'Text.\nMore.');
        await typeAtEnd(page, ' On.');
        await until(() => onDisk(file) === 'Text.\nMore. On.', "saving didn't carry on");
        assert.deepEqual(errors, []);
        await page.close();
    });

    test('text for a post published elsewhere can go to a new draft', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('moved.md', 'Text.\n');
        const post = join(dir, 'src', 'content', 'blog', 'moved.md');
        mkdirSync(join(post, '..'), { recursive: true });
        renameSync(file, post);
        writeFileSync(draftFile('moved-2'), START);
        await gone(page);
        await typeAtEnd(page, 'Last words.');
        await press(page, 'save as a new draft');
        await until(async () => (await page.textContent('#file-path')) === 'drafts/moved-3.md', "the new draft didn't open");
        assert.equal(onDisk(draftFile('moved-3')), 'Text.\nLast words.');
        assert.equal(onDisk(post), 'Text.\n');
        assert.equal(readFileSync(draftFile('moved-2'), 'utf8'), START);
        assert.equal(existsSync(file), false);
        assert.equal((await editorState(page)).banner, '');
        await until(async () => (await previewText(page)).includes('Last words.'), 'the new draft has no preview');
        rmSync(post);
        assert.deepEqual(errors, []);
        await page.close();
    });
});

describe('text the browser kept', { skip }, () => {
    const failSaves = async (page, slug) => {
        await page.route(`**/api/drafts/${slug}`, (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
        return () => page.unroute(`**/api/drafts/${slug}`);
    };
    // Types with the saves failing, and closes the tab
    const leaveUnsaved = async (name, text, context) => {
        const { page, file } = await openNew(name, 'Old.\n', { context });
        await failSaves(page, name.replace('.md', ''));
        await typeAtEnd(page, text);
        await until(async () => Object.keys(await copies(page)).length, 'the text has no copy');
        await page.close();
        return file;
    };
    const conflict = (page) => until(async () => (await editorState(page)).status === 'conflict', 'no question');

    test("isn't offered when it reached the disk, though the file has moved on", { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const { page, file } = await openNew('landed.md', 'Old.\n', { context });
        await typeAtEnd(page, 'Last words.');
        await page.close({ runBeforeUnload: true });
        await until(() => onDisk(file) === 'Old.\nLast words.', 'the last words were lost');
        writeFileSync(file, `${readFileSync(file, 'utf8')}\nNewer.\n`);
        const again = await open('landed.md', { context });
        assert.equal((await editorState(again.page)).banner, '');
        assert.match((await editorState(again.page)).doc, /Last words\.\nNewer\.\n$/);
        assert.deepEqual(await copies(again.page), {});
        await context.close();
    });

    test('goes back by asking when the file has changed since, also after a reload', { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const file = await leaveUnsaved('stale.md', 'Mine.', context);
        writeFileSync(file, `${FRONT_MATTER}Old.\nTheirs.\n`);
        const { page, errors } = await open('stale.md', { context });
        acceptDialogs(page);
        for (const last of [false, true]) {
            assert.match((await editorState(page)).banner, /has edits to drafts\/stale\.md from .*\. The file has changed since, and may not have them\./);
            await press(page, 'restore them');
            await conflict(page);
            assert.match((await editorState(page)).doc, /Old\.\nMine\.$/);
            await delay(800);
            assert.equal(onDisk(file), 'Old.\nTheirs.\n', 'the newer file was written over');
            if (last) break;
            await page.reload();
            await until(async () => (await editorState(page)).banner, 'the text was not offered again');
        }
        await press(page, 'keep mine (overwrite the file)');
        await until(() => onDisk(file) === 'Old.\nMine.', "the answer wasn't carried out");
        await until(async () => !Object.keys(await copies(page)).length, 'the copy stayed');
        assert.deepEqual(errors, []);
        await context.close();
    });

    test('is offered when the file has the last of the edits, but not those before', { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const { page, file } = await openNew('by-hand.md', 'Start.\n\nMiddle.\n', { context });
        acceptDialogs(page);
        const savesWork = await failSaves(page, 'by-hand');
        await page.click('.cm-line:has-text("Start.")');
        await page.keyboard.press('End');
        await page.keyboard.type(' Mine.');
        await delay(800);
        // The file gets another paragraph, which the writer adds to theirs by hand
        writeFileSync(file, `${readFileSync(file, 'utf8')}\nTheirs.\n`);
        await conflict(page);
        await savesWork();
        await typeAtEnd(page, '\nTheirs.');
        await page.reload();
        await until(async () => /may not have them/.test((await editorState(page)).banner), 'the text was not offered');
        assert.match(Object.values(await copies(page))[0], /Start\. Mine\./);
        await context.close();
    });

    test('goes straight back into a file that is as it was, but not over what was typed there since', { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        for (const typed of ['', 'Since.']) {
            const file = await leaveUnsaved(`same${typed.length}.md`, 'Mine.', context);
            const { page } = await open(`same${typed.length}.md`, { context });
            assert.match((await editorState(page)).banner, /has edits to .* that aren't in the file\./);
            if (typed) await typeAtEnd(page, typed);
            await press(page, 'restore them');
            if (typed) {
                await conflict(page);
                assert.equal(onDisk(file), 'Old.\nSince.');
                await press(page, 'load the disk version');
                await until(async () => (await editorState(page)).doc.endsWith('Since.'), "the disk version didn't come back");
            } else {
                await until(() => onDisk(file) === 'Old.\nMine.', "the text didn't go back");
            }
            await until(async () => !Object.keys(await copies(page)).length, 'the copy stayed');
            await page.close();
        }
        await context.close();
    });

    test("knows this editor's own last save from a change made elsewhere", { timeout: 60_000 }, async () => {
        const { page, file } = await openNew('sending.md', 'Old.\n');
        acceptDialogs(page);
        // The first save lands, but the tab closes before the answer
        let saves = 0;
        await page.route('**/api/drafts/sending', async (route) => {
            if (route.request().method() !== 'PUT') await route.continue();
            else if (++saves === 1) await route.fetch();
            else await route.abort();
        });
        await typeAtEnd(page, 'One.');
        await until(() => onDisk(file) === 'Old.\nOne.', 'nothing was saved');
        await typeAtEnd(page, ' Two.');
        await page.reload();
        await page.unroute('**/api/drafts/sending');
        await until(async () => /aren't in the file\./.test((await editorState(page)).banner), 'the text was not offered');
        await press(page, 'restore them');
        await until(() => onDisk(file) === 'Old.\nOne. Two.', "the text didn't go back");
        await page.close();
    });

    test('has what was put back while a save without it was on its way', { timeout: 60_000 }, async () => {
        const { page, file } = await openNew('put-back.md', 'Old.\n');
        acceptDialogs(page);
        await typeAtEnd(page, 'Mine.');
        await until(() => onDisk(file) === 'Old.\nMine.', 'nothing was saved');
        await until(async () => (await editorState(page)).status === 'saved', 'the save has no answer');
        // The next save lands with no answer, and no other gets through
        let saves = 0;
        await page.route('**/api/drafts/put-back', async (route) => {
            if (route.request().method() !== 'PUT') await route.continue();
            else if (++saves === 1) await route.fetch();
            else await route.abort();
        });
        for (let i = 0; i < 'Mine.'.length; i++) await page.keyboard.press('Backspace');
        await until(() => onDisk(file) === 'Old.\n', 'nothing was saved');
        await page.keyboard.type('Mine.');
        await page.reload();
        await page.unroute('**/api/drafts/put-back');
        await until(async () => /aren't in the file\./.test((await editorState(page)).banner), 'the text was not offered');
        await press(page, 'restore them');
        await until(() => onDisk(file) === 'Old.\nMine.', "the text didn't go back");
        await page.close();
    });

    test('outlives the answer to a save from before its last words', { timeout: 60_000 }, async () => {
        const { page } = await openNew('last-words.md', 'Old.\n');
        let answer;
        const held = new Promise((resolve) => { answer = resolve; });
        let saves = 0;
        await page.route('**/api/drafts/last-words', async (route) => {
            if (route.request().method() !== 'PUT') await route.continue();
            else if (++saves === 1) await held.then(() => route.continue());
        });
        await typeAtEnd(page, 'First.');
        await until(() => saves, 'no save');
        await page.keyboard.type(' Last.');
        // What a tab does as it closes, before that answer comes
        await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
        const kept = async () => Object.values(await copies(page)).some((text) => text.endsWith('First. Last.'));
        assert.ok(await kept(), 'the text has no copy');
        answer();
        await until(() => onDisk(draftFile('last-words')) === 'Old.\nFirst.', 'nothing was saved');
        await delay(500);
        assert.ok(await kept(), 'the copy is gone');
        await page.close();
    });

    test('"keep mine" writes the file, also when the typing was taken back', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('taken-back.md', 'Old.\n');
        const savesWork = await failSaves(page, 'taken-back');
        await typeAtEnd(page, 'x');
        await delay(700);
        writeFileSync(file, `${FRONT_MATTER}Theirs.\n`);
        await conflict(page);
        await savesWork();
        await typeAtEnd(page, '');
        await page.keyboard.press('Backspace');
        await press(page, 'keep mine (overwrite the file)');
        await until(() => onDisk(file) === 'Old.\n', 'the file was not written');
        assert.deepEqual(errors, []);
        await page.close();
    });

    test("doesn't let go of a draft whose text has no place", { timeout: 60_000 }, async () => {
        const context = await browser.newContext();
        const file = await leaveUnsaved('no-place.md', 'Kept.', context);
        const { page } = await open('no-place.md', { context });
        assert.match((await editorState(page)).banner, /aren't in the file/);
        // Typed while the other draft is on its way
        await page.route('**/api/drafts/race-saved', async (route) => {
            await typeAtEnd(page, 'Late.');
            await route.continue();
        });
        await page.selectOption('#draft-select', 'race-saved');
        await until(async () => (await page.textContent('#flash')) === 'not saved yet', 'the draft was left');
        assert.equal(await page.textContent('#file-path'), 'drafts/no-place.md');
        assert.equal(await page.$eval('#draft-select', (el) => el.value), 'no-place');
        await until(() => onDisk(file) === 'Old.\nLate.', 'the text was not saved');
        await context.close();
    });

    test('tells by the lines around an edit whether the file has it', { timeout: 60_000 }, async () => {
        const { page } = await openNew('edits.md', 'Text.\n');
        const cases = [
            // What it was, what this browser has, the file by now, and whether to ask
            ['a line added, and there', 'A\n\nB\n', 'A\n\nNew\n\nB\n', 'A\n\nNew\n\nB\n\nC\n', false],
            ['a line added, and not there', 'A\n\nB\n', 'A\n\nNew\n\nB\n', 'A\n\nB\n\nC\n', true],
            ['a line taken out, also there', 'A\n\nB\n\nC\n', 'A\n\nC\n', 'A\n\nC\n\nD\n', false],
            ['a line taken out, but not there', 'A\n\nB\n\nC\n', 'A\n\nC\n', 'A\n\nB\n\nC\n\nD\n', true],
            ['one of two alike taken out', 'A\n\nB\n\nB\n\nC\n', 'A\n\nB\n\nC\n', 'A\n\nB\n\nB\n\nC\n\nD\n', true],
            ['lines that changed places', 'A\n\nB\n\nC\n', 'B\n\nA\n\nC\n', 'A\n\nB\n\nC\n\nD\n', true],
            ['the end taken off', 'A\n\nB\n', 'A\n', 'A\n\nB\n\nC\n', true],
            ['everything taken out', 'A\n\nB\n', '', 'A\n\nB\n\nC\n', true],
            ['a line added, and there, but another is gone', 'A\n\nMine\n\nB\n', 'A\n\nMine\n\nB\n\nNew\n', 'A\n\nB\n\nNew\n', true],
            // Of a file that was gone, all of the text matters
            ['all of it there', null, 'A\n\nB\n', 'A\n\nB\n\nC\n', false],
            ['not all of it there', null, 'A\n\nB\n', 'A\n\nC\n', true]
        ];
        for (const [what, base, text, disk, asks] of cases) {
            await switchTo(page, 'race-saved');
            writeFileSync(draftFile('edits'), disk);
            await page.evaluate((copy) => localStorage.setItem('drafts-editor:backup:edits', JSON.stringify(copy)), { text, base, baseHash: 'before', time: Date.now() });
            await switchTo(page, 'edits');
            assert.equal((await editorState(page)).banner.includes('may not have them'), asks, what);
            assert.equal(Object.keys(await copies(page)).length, asks ? 1 : 0, what);
        }
        await page.close();
    });

    test('from an older version is still offered, and still asks', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('older.md', 'On disk.\n');
        const text = `${FRONT_MATTER}Kept.\n`;
        for (const copy of [{ text, time: Date.now() }, { text, time: Date.now(), baseHash: 'before' }]) {
            await switchTo(page, 'race-saved');
            await page.evaluate((value) => localStorage.setItem('drafts-editor:backup:older', value), JSON.stringify(copy));
            await switchTo(page, 'older');
            assert.match((await editorState(page)).banner, copy.baseHash ? /The file has changed since/ : /The file may have changed since/);
            await press(page, 'restore them');
            await conflict(page);
            await delay(700);
            assert.equal(onDisk(file), 'On disk.\n');
            await press(page, 'load the disk version');
            assert.deepEqual(await copies(page), {});
        }
        assert.deepEqual(errors, []);
        await page.close();
    });

    test("for another site at the same address isn't offered, in the way, or lost", { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('shared.md', 'Ours.\n');
        const theirs = `${FRONT_MATTER}Theirs.\n`;
        await page.evaluate((text) => {
            const copy = JSON.stringify({ text, baseHash: 'x', time: Date.now(), ext: '.md', file: 'drafts/shared.md', crlf: false, site: 'another' });
            for (const key of ['shared', 'another:shared', 'only-there', 'another:only-there']) localStorage.setItem(`drafts-editor:backup:${key}`, copy);
        }, theirs);
        await switchTo(page, 'race-saved');
        await switchTo(page, 'shared');
        assert.equal((await editorState(page)).banner, '');
        assert.equal((await inMenu(page)).some((name) => name.startsWith('only-there')), false);

        // This site's own copy has a place beside it
        const savesWork = await failSaves(page, 'shared');
        await typeAtEnd(page, 'Typed.');
        await until(async () => (await editorState(page)).status === 'error', 'the save went through');
        await switchTo(page, 'race-saved');
        await savesWork();
        await switchTo(page, 'shared');
        assert.match((await editorState(page)).banner, /aren't in the file/);
        await press(page, 'restore them');
        await until(() => onDisk(file) === 'Ours.\nTyped.', "the text didn't go back");
        await until(async () => Object.values(await copies(page)).every((text) => text === theirs), 'the copy stayed');
        assert.equal(Object.keys(await copies(page)).length, 4, "the other site's copies are gone");
        assert.deepEqual(errors, []);
        await page.close();
    });
});

describe('the preview after a save', { skip }, () => {
    test('keeps folds as they were, and renders once', { timeout: 60_000 }, async () => {
        const fold = (name, open = '') => `<details${open}>\n<summary>${name}</summary>\n\nInside ${name}.\n\n</details>\n\n`;
        const { page, errors } = await openNew('folds.md', `Top.\n\n${fold('A')}${fold('B')}${fold('C', ' open')}End.\n`);
        // Moves the frames make by themselves, and the swaps
        const loads = [];
        page.on('framenavigated', (frame) => { if (frame !== page.mainFrame() && frame.url() !== 'about:blank') loads.push(frame.url()); });
        await page.evaluate(() => {
            window.__swaps = 0;
            new MutationObserver((changes) => { window.__swaps += changes.length; }).observe(document.querySelector('.frames'), { subtree: true, attributeFilter: ['class'] });
        });
        const open = async () => (await front(page)).evaluate(() => [...document.querySelectorAll('details')].map((el) => el.open));
        assert.deepEqual(await open(), [false, false, true]);
        await delay(1500);
        for (const name of ['B', 'C']) await (await front(page)).locator('summary', { hasText: name }).click();
        assert.deepEqual(await open(), [false, true, false]);

        loads.length = 0;
        await page.evaluate(() => { window.__swaps = 0; });
        await typeAtEnd(page, 'Typed.');
        await until(async () => (await previewText(page)).includes('Typed.'), "the preview didn't catch up");
        await delay(2000);
        assert.deepEqual(await open(), [false, true, false]);
        assert.equal(await page.evaluate(() => window.__swaps), 1, `the preview changed more than once: ${loads}`);
        assert.equal(new Set(loads).size, loads.length, `a preview reloaded by itself: ${loads}`);

        // A fold that opens because the cursor is in it closes again after that
        await page.click('.cm-line:has-text("Inside A.")');
        await page.keyboard.press('End');
        await page.keyboard.type(' Here.');
        await until(async () => (await previewText(page)).includes('Inside A. Here.'), "the preview didn't catch up");
        await until(async () => (await open().catch(() => []))[0], "the fold around the cursor didn't open");
        await typeAtEnd(page, 'More.');
        await until(async () => (await previewText(page)).includes('More.'), "the preview didn't catch up");
        assert.deepEqual(await open(), [false, true, false]);
        assert.deepEqual(errors, []);
        await page.close();
    });
});

describe('a narrow window', { skip }, () => {
    test('every control is on screen', { timeout: 60_000 }, async () => {
        const { page, file } = await openNew('narrow.md', 'Text.\n', { viewport: { width: 390, height: 844 } });
        // With the banner that has the most buttons
        rmSync(file);
        await until(async () => (await editorState(page)).banner, 'no warning that the file is gone');
        for (const width of [360, 390, 560, 800]) {
            await page.setViewportSize({ width, height: 844 });
            const cut = await page.evaluate(() => [...document.querySelectorAll('.bar button, .bar select, .bar label, .bar a, .banner button')]
                .filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > window.innerWidth)
                .map((el) => el.textContent.trim().slice(0, 20)));
            assert.deepEqual(cut, [], `cut off at ${width}px`);
        }
        await page.close();
    });
});

// Last, since it takes every draft away for a moment, as a checkout of a branch
// with no drafts does. Not tried on Windows, where a folder in use can take a
// while to go.
describe('the whole drafts folder disappears', { skip: skip || process.platform === 'win32' }, () => {
    test('text typed meanwhile is saved once it is back', { timeout: 60_000 }, async () => {
        const { page, file, errors } = await openNew('branch.md', 'Text.\n');
        const drafts = join(dir, 'drafts');
        const aside = join(dir, 'aside');
        cpSync(drafts, aside, { recursive: true });
        rmSync(drafts, { recursive: true });
        await until(async () => (await editorState(page)).status === 'error', 'no warning that the file is gone');
        await typeAtEnd(page, 'While gone.');
        await delay(1500);
        assert.match((await editorState(page)).banner, /was deleted or renamed on disk.*put it back/);
        await page.click('#banner button:text-is("put it back")');
        await until(async () => (await editorState(page)).banner.includes("drafts/ doesn't exist"), "the missing folder wasn't explained");

        cpSync(aside, drafts, { recursive: true });
        await until(async () => (await editorState(page)).status === 'saved', "the editor didn't save again");
        assert.equal((await editorState(page)).banner, '');
        assert.equal(onDisk(file), 'Text.\nWhile gone.');
        // And edits made elsewhere reach the editor again
        await delay(500);
        writeFileSync(file, `${FRONT_MATTER}Elsewhere.\n`);
        await until(async () => (await editorState(page)).doc.endsWith('Elsewhere.\n'), "an outside edit didn't show");
        assert.deepEqual(errors, []);
        await page.close();
    });
});
