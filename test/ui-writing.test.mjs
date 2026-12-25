// The editor page in a browser (see ui.mjs): the first page load after a cold
// start, when the preview reloads itself; how saving and reading the draft back
// race, with the test deciding when the editor's requests get their answers;
// the everyday things a writer does; and half of the tests on text that never
// reached the disk, which the browser keeps and offers back.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test } from 'node:test';
import { FRONT_MATTER, INIT, START, acceptDialogs, browser, conflict, copies, dir, draftFile, editorState, editorUrl, failSaves, leaveUnsaved, onDisk, open, openNew, press, previewText, skip, switchTo, typeAtEnd, until } from './ui.mjs';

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

describe('text the browser kept', { skip }, () => {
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
});
