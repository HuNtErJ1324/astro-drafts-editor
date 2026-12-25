// The editor page in a browser (see ui.mjs): the other half of the tests on text
// the browser kept (the first is in ui-writing.test.mjs); drafts whose file,
// folder or list is gone; the preview after a save; and a narrow window.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test } from 'node:test';
import { FRONT_MATTER, INIT, START, acceptDialogs, browser, conflict, copies, dir, draftFile, editorState, editorUrl, failSaves, front, inMenu, leaveUnsaved, onDisk, open, openNew, press, previewText, skip, switchTo, typeAtEnd, until } from './ui.mjs';

describe('text the browser kept', { skip }, () => {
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
