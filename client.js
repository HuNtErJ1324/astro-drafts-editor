// Drafts editor client (dev only). Vite serves and bundles this module for
// the page that integration.mjs serves at /edit/ (the `base` option).
//
// The source pane is CodeMirror; every edit autosaves to drafts/<slug>.mdx.
// The preview pane shows /edit/preview/<slug>/ in an iframe: when Astro
// re-renders, a hidden second one loads the new version, scrolls to the
// reader's place, and takes over, so the preview never flashes or jumps.
import { autocompletion, completionKeymap, snippet } from '@codemirror/autocomplete';
import { defaultKeymap, history as undoHistory, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import {
    bracketMatching,
    foldGutter,
    foldKeymap,
    HighlightStyle,
    indentOnInput,
    indentUnit,
    syntaxHighlighting
} from '@codemirror/language';
import { lintGutter, lintKeymap, nextDiagnostic, setDiagnostics } from '@codemirror/lint';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state';
import {
    Decoration,
    drawSelection,
    dropCursor,
    EditorView,
    highlightActiveLine,
    highlightActiveLineGutter,
    highlightSpecialChars,
    keymap,
    lineNumbers,
    MatchDecorator,
    ViewPlugin
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { getCM, Vim, vim } from '@replit/codemirror-vim';

const $ = (selector) => document.querySelector(selector);

// Set by the integration: where the editor lives, the page that renders a
// draft, how components are imported, and the site's own insert-menu items
const config = JSON.parse($('#drafts-editor-config')?.textContent || '{}');
const BASE = config.base ?? '/edit/';
const fill = (pattern, values) => pattern.replace(/\[(\w+)\]/g, (match, key) => values[key] ?? match);
const postUrl = (slug) => fill(config.preview ?? '/blog/[slug]/', { slug });
const els = {
    select: $('#draft-select'),
    newButton: $('#new-draft'),
    insertButton: $('#insert-button'),
    insertMenu: $('#insert-menu'),
    saveStatus: $('#save-status'),
    flash: $('#flash'),
    sync: $('#sync-scroll'),
    vim: $('#vim-mode'),
    openPost: $('#open-post'),
    banner: $('#banner'),
    panes: $('#panes'),
    divider: $('#divider'),
    editor: $('#editor'),
    previewPane: $('.pane-preview'),
    previewError: $('#preview-error'),
    previewErrorTitle: $('#preview-error-title'),
    previewErrorText: $('#preview-error-text'),
    previewErrorJump: $('#preview-error-jump'),
    previewBusy: $('#preview-busy'),
    cursorPos: $('#cursor-pos'),
    wordCount: $('#word-count'),
    problemCount: $('#problem-count'),
    filePath: $('#file-path'),
    newDialog: $('#new-dialog'),
    newForm: $('#new-form'),
    newTitle: $('#new-title'),
    newSlug: $('#new-slug'),
    newSlugPreview: $('#new-slug-preview'),
    newError: $('#new-error'),
    newCancel: $('#new-cancel'),
    publishButton: $('#publish-draft'),
    publishDialog: $('#publish-dialog'),
    publishForm: $('#publish-form'),
    publishFrom: $('#publish-from'),
    publishTo: $('#publish-to'),
    publishKeepDate: $('#publish-keep-date'),
    publishError: $('#publish-error'),
    publishCancel: $('#publish-cancel'),
    imageInput: $('#image-input')
};

const SAVE_DELAY = 450;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (text) => text.replace(/\r\n?/g, '\n');

// Per-browser conveniences only (layout, last draft, cursor); the files on
// disk are the source of truth.
const store = {
    get(key, fallback) {
        try {
            const value = localStorage.getItem(`drafts-editor:${key}`);
            return value == null ? fallback : JSON.parse(value);
        } catch {
            return fallback;
        }
    },
    set(key, value) {
        try {
            if (value === undefined) localStorage.removeItem(`drafts-editor:${key}`);
            else localStorage.setItem(`drafts-editor:${key}`, JSON.stringify(value));
        } catch {
            // Storage blocked: nothing to remember
        }
    },
    // What follows `prefix` in the keys that start with it
    keys(prefix) {
        const start = `drafts-editor:${prefix}`;
        try {
            return Object.keys(localStorage).filter((key) => key.startsWith(start)).map((key) => key.slice(start.length));
        } catch {
            return [];
        }
    }
};

async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'X-Drafts-Editor': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}api/${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

// ---------------------------------------------------------------------------
// Editor setup
// ---------------------------------------------------------------------------

const theme = EditorView.theme({
    '&': {
        height: '100%',
        color: 'var(--text)',
        backgroundColor: 'var(--bg)',
        fontSize: '0.95rem'
    },
    '.cm-scroller': {
        fontFamily: 'var(--font-body)',
        lineHeight: '1.7'
    },
    '.cm-content': {
        maxWidth: '52rem',
        padding: '1.25rem 0 45vh',
        caretColor: 'var(--rose)'
    },
    '.cm-line': {
        padding: '0 1.5rem 0 0.75rem'
    },
    '.cm-gutters': {
        backgroundColor: 'var(--bg)',
        color: 'var(--muted)',
        border: 'none'
    },
    '.cm-activeLine': {
        backgroundColor: 'rgb(38 35 58 / 0.6)'
    },
    '.cm-activeLineGutter': {
        backgroundColor: 'transparent',
        color: 'var(--subtle)'
    },
    '&.cm-focused .cm-cursor': {
        borderLeftColor: 'var(--rose)',
        borderLeftWidth: '2px'
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
        backgroundColor: 'rgb(82 79 103 / 0.75)'
    },
    '.cm-selectionMatch': {
        backgroundColor: 'rgb(196 167 231 / 0.15)'
    },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
        backgroundColor: 'transparent',
        outline: '1px solid var(--border-bright)'
    },
    '.cm-foldPlaceholder': {
        backgroundColor: 'var(--bg-inset)',
        border: '1px solid var(--border)',
        color: 'var(--subtle)'
    },
    '.cm-tooltip': {
        backgroundColor: 'var(--bg-raised)',
        border: '1px solid var(--border-bright)',
        color: 'var(--text)'
    },
    '.cm-tooltip-autocomplete > ul': {
        fontFamily: 'var(--font-body)'
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: 'var(--bg-inset)',
        color: 'var(--rose)'
    },
    '.cm-completionDetail': {
        color: 'var(--muted)',
        fontStyle: 'normal',
        marginLeft: '1em'
    },
    '.cm-panels': {
        backgroundColor: 'var(--bg-raised)',
        color: 'var(--text)'
    },
    '.cm-panels-top': {
        borderBottom: '1px solid var(--border)'
    },
    '.cm-panel input, .cm-panel button, .cm-textfield, .cm-button': {
        backgroundColor: 'var(--bg-inset)',
        backgroundImage: 'none',
        border: '1px solid var(--border)',
        color: 'var(--text)',
        borderRadius: '4px'
    },
    '.cm-searchMatch': {
        backgroundColor: 'rgb(246 193 119 / 0.22)'
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: 'rgb(235 188 186 / 0.4)'
    },
    '.cm-diagnostic-error': {
        borderLeftColor: 'var(--love)'
    },
    '.cm-fat-cursor': {
        background: 'var(--rose) !important',
        color: 'var(--bg) !important'
    },
    '&:not(.cm-focused) .cm-fat-cursor': {
        background: 'none !important',
        outline: '1px solid var(--rose)'
    },
    '.cm-vim-panel': {
        padding: '0.15rem 0.75rem',
        borderTop: '1px solid var(--border)',
        backgroundColor: 'var(--bg-raised)',
        color: 'var(--gold)',
        fontFamily: 'var(--font-body)'
    },
    '.cm-vim-panel input': {
        color: 'var(--text)',
        fontFamily: 'var(--font-body)'
    },
    '.cm-mdx-esm': { color: 'var(--muted)' },
    '.cm-mdx-tag': { color: 'var(--foam)' },
    '.cm-mdx-comment': { color: 'var(--muted)', fontStyle: 'italic' },
    '.cm-mdx-directive': { color: 'var(--gold)' },
    '.cm-footnote-ref': { color: 'var(--iris)' }
}, { dark: true });

const highlightStyle = HighlightStyle.define([
    { tag: t.heading, color: 'var(--rose)', fontWeight: '700' },
    { tag: t.strong, fontWeight: '700' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
    { tag: t.link, color: 'var(--iris)' },
    { tag: t.url, color: 'var(--subtle)' },
    { tag: t.monospace, color: 'var(--foam)' },
    { tag: t.quote, color: 'var(--subtle)', fontStyle: 'italic' },
    { tag: [t.processingInstruction, t.contentSeparator, t.meta], color: 'var(--muted)' },
    { tag: t.labelName, color: 'var(--iris)' },
    { tag: [t.tagName, t.angleBracket], color: 'var(--foam)' },
    { tag: [t.attributeName, t.propertyName, t.definition(t.propertyName)], color: 'var(--gold)' },
    { tag: [t.number, t.bool, t.null], color: 'var(--iris)' },
    { tag: [t.attributeValue, t.string], color: 'var(--subtle)' },
    { tag: t.comment, color: 'var(--muted)', fontStyle: 'italic' },
    { tag: t.escape, color: 'var(--gold)' }
]);

// MDX bits the markdown grammar doesn't know: ESM lines, component tags,
// {/* comments */}, ::: directives and [^footnote] references.
const mdxMarks = new MatchDecorator({
    regexp: /^(?:import|export)\s.*$|\{\/\*.*?\*\/\}|<\/?[A-Z][\w.]*|\/>|^:{3,}[\w-]*|\[\^[^\]\s]+\]/g,
    decoration: (match) => {
        const text = match[0];
        if (/^(import|export)/.test(text)) return Decoration.mark({ class: 'cm-mdx-esm' });
        if (text.startsWith('{/*')) return Decoration.mark({ class: 'cm-mdx-comment' });
        if (text.startsWith(':')) return Decoration.mark({ class: 'cm-mdx-directive' });
        if (text.startsWith('[^')) return Decoration.mark({ class: 'cm-footnote-ref' });
        return Decoration.mark({ class: 'cm-mdx-tag' });
    }
});

const mdxHighlighter = ViewPlugin.fromClass(class {
    constructor(view) {
        this.decorations = mdxMarks.createDeco(view);
    }

    update(update) {
        this.decorations = mdxMarks.updateDeco(update, this.decorations);
    }
}, { decorations: (plugin) => plugin.decorations });

// ---------------------------------------------------------------------------
// Draft state and saving
// ---------------------------------------------------------------------------

const draft = {
    slug: null,
    ext: '.mdx',
    file: '',
    crlf: false,
    savedText: '',
    savedHash: '',
    sending: null,
    conflict: null,
    gone: false,
    elsewhere: null,
    putBack: false,
    backup: null,
    problems: [],
    again: false,
    pendingDiskCheck: false,
    newUntil: 0
};
let drafts = [];
let components = [];
let saveTimer = 0;
let retryTimer = 0;
let currentSave = null;

function setStatus(state, text) {
    els.saveStatus.dataset.state = state;
    els.saveStatus.textContent = text;
}

// A short note in the bottom line, apart from the save status, which the next
// autosave would write over
let flashTimer = 0;
function flash(text, ms = 3500) {
    els.flash.textContent = text;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { els.flash.textContent = ''; }, ms);
}

// While a save has no answer the file may hold what it sent, and while a question
// is open it holds the other version, whatever savedText says
const unsaved = () => {
    const text = view.state.doc.toString();
    return draft.conflict ? text !== draft.conflict.text : text !== draft.savedText || draft.sending !== null;
};
// Whether the editor's text is nowhere on the disk. Once a draft's file is gone
// that goes for all of it, unless checkElsewhere found it under another name.
const onlyHere = () => (draft.gone ? view.state.doc.toString() !== draft.elsewhere : unsaved());
const forFile = (text) => (draft.crlf ? text.replace(/\n/g, '\r\n') : text);

function scheduleSave() {
    if (!draft.slug || draft.conflict) return;
    setStatus('editing', 'editing…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DELAY);
}

function save() {
    clearTimeout(saveTimer);
    if (currentSave) {
        draft.again = true;
        return currentSave;
    }
    currentSave = writeDraft().finally(() => {
        currentSave = null;
        if (draft.pendingDiskCheck) {
            draft.pendingDiskCheck = false;
            checkDisk();
        }
        if (draft.again) {
            draft.again = false;
            return save();
        }
        return undefined;
    });
    return currentSave;
}

async function writeDraft() {
    if (!draft.slug || draft.conflict) return;
    const slug = draft.slug;
    const text = view.state.doc.toString();
    const create = draft.putBack;
    draft.putBack = false;
    if (draft.gone && !create) {
        keepBackup();
        setStatus('error', 'not on disk');
        return;
    }
    if (!unsaved() && !create) {
        dropCopies(text);
        setStatus('saved', 'saved');
        return;
    }
    setStatus('saving', 'saving…');
    draft.sending = text;
    try {
        const { status, data } = await api(`drafts/${slug}`, {
            method: 'PUT',
            body: create
                ? { content: forFile(text), baseHash: draft.savedHash, create, ext: draft.ext }
                : { content: text, baseHash: draft.savedHash }
        });
        if (slug !== draft.slug) return;
        // Without an answer it stays: the save may have landed all the same
        draft.sending = null;
        if (status === 409 && data.hash) {
            enterConflict(normalize(data.content), data.hash);
            return;
        }
        if (create && status !== 200) {
            enterGone(`Couldn't put ${draft.file} back: ${data.error ?? `HTTP ${status}.`}`);
            return;
        }
        // Only the editor's own 404 says why; a dev server still starting up
        // answers with a page
        if (status === 404 && data.error) {
            enterGone();
            return;
        }
        if (status !== 200) throw new Error(data.error ?? `HTTP ${status}`);
        draft.savedText = text;
        draft.savedHash = data.hash;
        if (create) {
            draft.gone = false;
            hideBanner();
        }
        clearTimeout(retryTimer);
        // Text typed since is still only here, and in the copy a closing tab made
        if (view.state.doc.toString() === text) dropBackup();
        else dropCopies(text);
        showProblems(data.problems ?? []);
        if (view.state.doc.toString() === text) setStatus('saved', 'saved');
    } catch (err) {
        console.error('[drafts editor] save failed', err);
        if (slug !== draft.slug) return;
        setStatus('error', 'not saved, retrying');
        keepBackup();
        clearTimeout(retryTimer);
        retryTimer = setTimeout(save, 3000);
    }
}

function flushSave() {
    clearTimeout(saveTimer);
    return save();
}

// Swap the editor's text for `text` as one minimal change, so the cursor and
// scroll position survive an outside edit.
function replaceDoc(text, { remote = true } = {}) {
    const old = view.state.doc.toString();
    if (old === text) return;
    let start = 0;
    while (start < old.length && start < text.length && old[start] === text[start]) start++;
    let endOld = old.length;
    let endNew = text.length;
    while (endOld > start && endNew > start && old[endOld - 1] === text[endNew - 1]) {
        endOld--;
        endNew--;
    }
    view.dispatch({
        changes: { from: start, to: endOld, insert: text.slice(start, endNew) },
        annotations: remote ? Transaction.remote.of(true) : undefined
    });
}

function enterConflict(diskText, diskHash) {
    draft.conflict = { text: diskText, hash: diskHash };
    draft.gone = false;
    clearTimeout(saveTimer);
    setStatus('conflict', 'changed on disk');
    showBanner(`${draft.file} changed on disk while you had unsaved edits here.`, 'warn', [
        {
            label: 'load the disk version',
            run: () => {
                draft.conflict = null;
                replaceDoc(diskText);
                Object.assign(draft, { savedText: diskText, savedHash: diskHash, sending: null });
                dropBackup();
                hideBanner();
                setStatus('saved', 'saved');
            }
        },
        {
            label: 'keep mine (overwrite the file)',
            run: () => {
                draft.conflict = null;
                Object.assign(draft, { savedText: diskText, savedHash: diskHash });
                hideBanner();
                save();
            }
        }
    ]);
}

// This browser's copies of text that isn't on the disk. A browser keeps one
// storage for all the sites it has seen at an address, so a copy's key says
// which site it is from. Older versions left that out (`backup:<slug>`): those
// copies count too, except the ones that name another site.
const backupKey = (slug) => (config.site ? `backup:${config.site}:${slug}` : `backup:${slug}`);
const backupsOf = (slug) => [backupKey(slug), `backup:${slug}`]
    .map((key) => ({ ...store.get(key, null), key }))
    .filter((copy) => typeof copy.text === 'string' && (copy.site ?? config.site) === config.site);

// Unsaved text that can't reach the disk for now is kept in this browser, and
// this tells whether it is there. A copy that isn't this tab's (another tab's,
// or one that offerBackup is still asking about) is never written over.
function keepBackup() {
    if (!draft.slug || !onlyHere()) return true;
    const key = backupKey(draft.slug);
    const text = view.state.doc.toString();
    const kept = store.get(key, null);
    if (kept && kept.text !== text && kept.text !== draft.backup) return false;
    // The file the edits were made to, for offerBackup to see what they were: as
    // it was read or last saved. Of a file that is gone, all of the text matters.
    // A save with no answer yet may have reached the disk or not, so what it sent
    // only tells this editor's own change of the file from somebody else's.
    const base = draft.gone ? null : draft.savedText;
    const sent = draft.sending ?? null;
    if (kept?.text !== text || kept.base !== base || kept.sent !== sent || kept.baseHash !== draft.savedHash) {
        const time = kept?.text === text ? kept.time : Date.now();
        store.set(key, { text, base, sent, baseHash: draft.savedHash, time, ext: draft.ext, file: draft.file, crlf: draft.crlf, site: config.site });
        if (store.get(key, null)?.text !== text) return false;
    }
    // It takes the place of the copy an older version kept
    for (const copy of backupsOf(draft.slug)) {
        if (copy.key !== key && [text, draft.backup].includes(copy.text)) store.set(copy.key, undefined);
    }
    draft.backup = text;
    return true;
}

// Removes the open draft's copies that hold one of these texts
function dropCopies(...texts) {
    for (const { key, text } of backupsOf(draft.slug)) {
        if (texts.includes(text)) store.set(key, undefined);
    }
}
const dropBackup = () => dropCopies(draft.backup, draft.savedText);

// Whether the text of a draft whose file is gone is on the disk after all: in a
// file with another name, or in the post it was published as. If so there is
// nothing to keep, and if not (or without an answer) this browser keeps it.
// Publishing can change front matter, but what was typed since the last save
// can't have been published: then only exactly this text will do.
async function checkElsewhere() {
    const { slug } = draft;
    const text = view.state.doc.toString();
    const { data } = await api(`drafts/${slug}/find`, { method: 'POST', body: { content: forFile(text), published: !unsaved() } })
        .catch(() => ({ data: {} }));
    if (slug !== draft.slug || !draft.gone) return;
    draft.elsewhere = data.file ? text : null;
    if (data.file) dropCopies(text);
    keepBackup();
}

// The open draft's file is gone: a branch switch or a stash took it, or it was
// deleted, renamed or published elsewhere. Saving waits until the file is back
// or a button here says what to do with the text.
function enterGone(message = `${draft.file} was deleted or renamed on disk.`) {
    draft.gone = true;
    draft.elsewhere = null;
    draft.conflict = null;
    clearTimeout(retryTimer);
    // Text that was in the file may only have moved with it
    if (unsaved()) keepBackup();
    checkElsewhere();
    setStatus('error', 'not on disk');
    hidePreviewError();
    showBanner(message, 'warn', [
        {
            label: 'put it back',
            run: () => {
                draft.putBack = true;
                save();
            }
        },
        { label: 'save as a new draft', run: saveAsNew },
        {
            label: 'discard it',
            run: async () => {
                const { slug } = draft;
                await checkElsewhere();
                if (slug !== draft.slug || !draft.gone) return;
                if (onlyHere() && !window.confirm(`Discard your text for ${draft.file}? It isn't saved anywhere else.`)) return;
                dropBackup();
                hideBanner();
                leaveForNext();
            }
        }
    ]);
}

// For a draft whose name is taken by now, by a post for example
async function saveAsNew() {
    const { slug, ext } = draft;
    const text = view.state.doc.toString();
    hideBanner();
    let name;
    let answer;
    try {
        for (let n = 2; !answer || answer.status === 409; n++) {
            name = `${slug}-${n}`;
            answer = await api(`drafts/${name}`, { method: 'PUT', body: { content: forFile(text), create: true, ext } });
        }
    } catch {
        answer = { data: { error: 'no answer from the dev server.' } };
    }
    if (slug !== draft.slug) return;
    if (answer.status !== 200) {
        enterGone(`Couldn't save ${name}${ext}: ${answer.data.error ?? `HTTP ${answer.status}.`}`);
        return;
    }
    // On disk now, under its new name
    draft.savedText = text;
    draft.elsewhere = text;
    dropBackup();
    store.set(`pos:${name}`, store.get(`pos:${slug}`));
    await loadDraftList();
    openDraft(name, { isNew: true });
}

// A draft changed on disk: take it if there are no local edits, else ask.
async function checkDisk() {
    const slug = draft.slug;
    if (!slug) return;
    if (currentSave) {
        draft.pendingDiskCheck = true;
        return;
    }
    const before = draft.savedHash;
    const { status, data } = await api(`drafts/${slug}`);
    if (slug !== draft.slug || (status !== 200 && !(status === 404 && data.error))) return;
    // A save started or landed while this read was on the wire, so the read
    // may predate it: look again once the saving is done
    if (currentSave) {
        draft.pendingDiskCheck = true;
        return;
    }
    if (draft.savedHash !== before) {
        checkDisk();
        return;
    }
    if (status === 404) {
        if (draft.gone) checkElsewhere();
        else enterGone();
        return;
    }
    // Renamed from .md to .mdx, or back
    if (data.file !== draft.file) {
        Object.assign(draft, { ext: data.ext, file: data.file });
        els.filePath.textContent = data.file;
        showProblems(data.problems ?? []);
    }
    if (draft.gone) {
        draft.gone = false;
        hideBanner();
        refreshDraftListSoon();
        setStatus('saved', 'saved');
        if (data.hash === draft.savedHash) save();
    }
    if (data.hash === draft.savedHash) return;
    const disk = normalize(data.content);
    if (!draft.conflict && !unsaved()) {
        replaceDoc(disk);
        Object.assign(draft, { savedText: disk, savedHash: data.hash, sending: null });
        dropBackup();
        showProblems(data.problems ?? []);
        flash('reloaded from disk');
    } else {
        enterConflict(disk, data.hash);
    }
}

// ---------------------------------------------------------------------------
// Problems, status line
// ---------------------------------------------------------------------------

function showProblems(problems) {
    draft.problems = problems;
    const doc = view.state.doc;
    const diagnostics = problems.map((problem) => {
        const line = doc.line(clamp(problem.line, 1, doc.lines));
        let from = Math.min(line.from + Math.max(0, problem.column - 1), line.to);
        if (from === line.to && from > line.from) from--;
        return { from, to: Math.min(line.to, from + 1), severity: 'error', message: problem.message, source: 'drafts editor' };
    });
    view.dispatch(setDiagnostics(view.state, diagnostics));
    els.problemCount.hidden = problems.length === 0;
    els.problemCount.textContent = `${problems.length} problem${problems.length === 1 ? '' : 's'}`;
}

// A fenced code block, also in a list, quote or component
const FENCE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}(?!.*`)|~{3,})[\s\S]*?^[ \t>]*\1[`~]*[ \t]*$/gm;
// A component's opening or closing tag, without the text between them. Its
// attributes can hold > in quotes and in {expressions}, nested four deep.
const BRACES = [1, 2, 3].reduce((inner) => String.raw`\{(?:[^{}]|${inner})*\}`, String.raw`\{[^{}]*\}`);
const COMPONENT_TAG = new RegExp(String.raw`<\/?[A-Z][\w.]*(?:"[^"]*"|'[^']*'|${BRACES}|[^<>"'{])*>`, 'g');

// Prose words only (no code, imports or component tags), at 200 a minute
function updateStats() {
    const body = view.state.doc.toString().replace(/^---\n[\s\S]*?\n---/, '');
    const prose = body
        .replace(/^(import|export)\s.*$/gm, '')
        .replace(FENCE, '')
        .replace(COMPONENT_TAG, ' ');
    const words = prose.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    els.wordCount.textContent = `${words.toLocaleString()} words · ${Math.max(1, Math.round(words / 200))} min read`;
}

function updateCursorPos() {
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    els.cursorPos.textContent = `Ln ${line.number}, Col ${head - line.from + 1}`;
}

let statsTimer = 0;
let lastEditAt = 0;
function onUpdate(update) {
    if (update.docChanged) {
        if (!update.transactions.some((tr) => tr.annotation(Transaction.remote))) {
            lastEditAt = performance.now();
            scheduleSave();
        }
        clearTimeout(statsTimer);
        statsTimer = setTimeout(updateStats, 300);
    }
    if (update.docChanged || update.selectionSet) {
        updateCursorPos();
        const fromUser = update.transactions.some((tr) => tr.isUserEvent('select') || tr.isUserEvent('input') || tr.isUserEvent('delete'));
        scheduleHighlight(fromUser);
        rememberPosition();
    }
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

function showBanner(message, tone, actions = []) {
    const text = document.createElement('span');
    text.textContent = message;
    const buttons = document.createElement('div');
    buttons.className = 'banner-actions';
    for (const action of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn';
        button.textContent = action.label;
        button.addEventListener('click', action.run);
        buttons.append(button);
    }
    els.banner.replaceChildren(text, buttons);
    els.banner.dataset.tone = tone;
    els.banner.hidden = false;
}

function hideBanner() {
    els.banner.hidden = true;
    els.banner.replaceChildren();
}

// Closes a notice, and brings back the question it covered, if any
function dismissBanner() {
    hideBanner();
    if (draft.conflict) enterConflict(draft.conflict.text, draft.conflict.hash);
    else if (draft.gone) enterGone();
}

// ---------------------------------------------------------------------------
// Editing commands
// ---------------------------------------------------------------------------

function toggleWrap(view, mark) {
    if (view.state.selection.main.empty) enterInsertMode(view);
    const { state } = view;
    view.dispatch(state.changeByRange((range) => {
        const before = state.sliceDoc(Math.max(0, range.from - mark.length), range.from);
        const after = state.sliceDoc(range.to, range.to + mark.length);
        if (before === mark && after === mark) {
            return {
                changes: [{ from: range.from - mark.length, to: range.from }, { from: range.to, to: range.to + mark.length }],
                range: EditorSelection.range(range.from - mark.length, range.to - mark.length)
            };
        }
        return {
            changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
            range: EditorSelection.range(range.from + mark.length, range.to + mark.length)
        };
    }), { userEvent: 'input.format' });
    view.focus();
    return true;
}

function insertLink(view) {
    enterInsertMode(view);
    const { state } = view;
    view.dispatch(state.changeByRange((range) => {
        const text = state.sliceDoc(range.from, range.to);
        if (/^https?:\/\/\S+$/.test(text)) {
            return {
                changes: { from: range.from, to: range.to, insert: `[](${text})` },
                range: EditorSelection.cursor(range.from + 1)
            };
        }
        const urlFrom = range.from + text.length + 3;
        return {
            changes: { from: range.from, to: range.to, insert: `[${text}](url)` },
            range: text ? EditorSelection.range(urlFrom, urlFrom + 3) : EditorSelection.cursor(range.from + 1)
        };
    }), { userEvent: 'input.format' });
    view.focus();
    return true;
}

// Adds [^n] at the cursor and its definition at the end, then moves there.
// Ctrl+U (undo selection) jumps back; in vim mode, where insert-mode Ctrl+U
// deletes the line, the jump goes on vim's jump list for Esc then Ctrl+O.
function insertFootnote(view) {
    enterInsertMode(view);
    const { state } = view;
    const text = state.doc.toString();
    const used = new Set([...text.matchAll(/\[\^([^\]\s]+)\]/g)].map((m) => m[1]));
    let n = 1;
    while (used.has(String(n))) n++;
    const ref = `[^${n}]`;
    const at = state.selection.main.to;
    const end = state.doc.length;
    const definition = `${text.endsWith('\n') ? '' : '\n'}\n${ref}: `;
    const cursor = end + ref.length + definition.length;
    view.dispatch({
        changes: [{ from: at, insert: ref }, { from: end, insert: definition }],
        selection: EditorSelection.cursor(cursor),
        scrollIntoView: true,
        userEvent: 'input.footnote'
    });
    view.focus();
    const cm = getCM(view);
    if (cm?.state.vim) {
        Vim.getVimGlobalState_().jumpList.add(cm, cm.posFromIndex(at + ref.length), cm.posFromIndex(cursor));
        flash('footnote added at the end · Esc then Ctrl+O jumps back');
    } else {
        flash('footnote added at the end · Ctrl+U jumps back');
    }
    return true;
}

// Adds `import X from '@/components/X.astro';` (the componentImport option)
// for any missing names.
function ensureImports(view, names) {
    if (draft.ext !== '.mdx' || !names?.length) return;
    const text = view.state.doc.toString();
    const missing = names.filter((name) => !new RegExp(`^import\\s+(?:${name}\\b|\\{[^}]*\\b${name}\\b)`, 'm').test(text));
    if (!missing.length) return;
    const lines = missing.map((name) => `import ${name} from '${fill(config.componentImport ?? '@/components/[name].astro', { name })}';`).join('\n');
    const imports = [...text.matchAll(/^import\s.*$/gm)];
    let from;
    let insert;
    if (imports.length) {
        const last = imports[imports.length - 1];
        from = last.index + last[0].length;
        insert = `\n${lines}`;
    } else {
        const frontMatter = /^---\n[\s\S]*?\n---[^\n]*\n?/.exec(text);
        from = frontMatter ? frontMatter[0].length : 0;
        insert = frontMatter ? `\n${lines}\n` : `${lines}\n\n`;
    }
    view.dispatch({ changes: { from, insert }, userEvent: 'input.import' });
    flash(`added import for ${missing.join(', ')}`);
}

// Inserts a snippet template (${field} placeholders, Tab to move between
// them). Block templates get blank lines around them.
function applyTemplate(view, template, from, to, { block = false } = {}) {
    let text = template;
    if (block) {
        const { doc } = view.state;
        const startLine = doc.lineAt(from);
        const endLine = doc.lineAt(to);
        if (doc.sliceString(startLine.from, from).trim()) text = `\n\n${text}`;
        else if (startLine.number > 1 && doc.line(startLine.number - 1).text.trim()) text = `\n${text}`;
        if (doc.sliceString(to, endLine.to).trim()) text = `${text}\n\n`;
        else if (endLine.number < doc.lines && doc.line(endLine.number + 1).text.trim()) text = `${text}\n`;
    }
    snippet(text)(view, null, from, to);
    view.focus();
}

function insertSnippet(view, item) {
    if (item.imports?.length && draft.ext !== '.mdx') {
        flash('components need an .mdx draft');
        return;
    }
    enterInsertMode(view);
    ensureImports(view, item.imports);
    const { from, to } = view.state.selection.main;
    applyTemplate(view, item.template, from, to, { block: item.block });
}

// Built-in items, then the site's own (the snippets option): each is
// { group, label, template, imports?, block? }, with ${field} placeholders.
const SNIPPETS = [
    { group: 'Text', label: 'Footnote', keys: 'Ctrl+Shift+F', run: insertFootnote },
    ...(config.uploads ? [{ group: 'Text', label: 'Image', keys: 'or paste', run: () => els.imageInput.click() }] : []),
    { group: 'Text', label: 'Section heading', template: '## ${Heading}', block: true },
    { group: 'Text', label: 'Table', template: '| ${Column} | ${Column} |\n| --- | --- |\n| ${} | |', block: true },
    { group: 'Text', label: 'Code block', template: '```${lang}\n${}\n```', block: true },
    ...(config.snippets ?? [])
];

const snippetFor = (name) => SNIPPETS.find((item) => item.imports?.[0] === name);

function componentItem(name) {
    return snippetFor(name) ?? { label: name, imports: [name], template: `<${name} \${} />`, block: true };
}

// ---------------------------------------------------------------------------
// Completions: [^footnote] labels and <Component> names
// ---------------------------------------------------------------------------

function footnoteCompletions(context) {
    const match = context.matchBefore(/\[\^[^\]\s]*/);
    if (!match) return null;
    const definitions = new Map();
    for (const m of context.state.doc.toString().matchAll(/^\[\^([^\]\s]+)\]:\s*(.*)$/gm)) {
        definitions.set(m[1], m[2]);
    }
    return {
        from: match.from + 2,
        validFor: /^[^\]\s]*$/,
        options: [...definitions].map(([label, text]) => ({
            label,
            detail: text.length > 50 ? `${text.slice(0, 50)}…` : text,
            apply: (view, _completion, from, to) => {
                const close = view.state.sliceDoc(to, to + 1) === ']' ? '' : ']';
                view.dispatch({
                    changes: { from, to, insert: label + close },
                    selection: EditorSelection.cursor(from + label.length + 1)
                });
            }
        }))
    };
}

function componentCompletions(context) {
    if (draft.ext !== '.mdx') return null;
    const match = context.matchBefore(/<[A-Z]\w*/);
    if (!match) return null;
    return {
        from: match.from + 1,
        validFor: /^[A-Z]?\w*$/,
        options: components.map((name) => ({
            label: name,
            type: 'class',
            detail: snippetFor(name) ? snippetFor(name).label.toLowerCase() : 'component',
            apply: (view, _completion, from, to) => {
                const item = componentItem(name);
                ensureImports(view, item.imports);
                // The import may have shifted the typed "<Name"
                const head = view.state.selection.main.head;
                const start = head - (to - from) - 1;
                applyTemplate(view, item.template, start, head, { block: false });
            }
        }))
    };
}

// ---------------------------------------------------------------------------
// Images: paste, drop, or pick, saved under the assets option's folder
// (public/assets/blog/<slug>/)
// ---------------------------------------------------------------------------

const imageName = (file) => {
    if (file.name && file.name !== 'image.png') return file.name;
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    return `pasted-${stamp}.${(file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg')}`;
};

// Rounded up, so a file just over the limit doesn't read as the limit
const megabytes = (bytes) => `${Math.ceil(bytes / 1024 / 1024 * 10) / 10} MB`;

async function uploadImages(files, pos) {
    const slug = draft.slug;
    const urls = [];
    const failed = [];
    let dir = '';
    const fail = (message) => {
        failed.push(message);
        showBanner(failed.join(' '), 'warn', [{ label: 'dismiss', run: dismissBanner }]);
    };
    for (const file of files) {
        const name = file.name || 'image';
        if (file.size > config.maxImageBytes) {
            fail(`${name} is ${megabytes(file.size)}; the limit is ${megabytes(config.maxImageBytes)}.`);
            continue;
        }
        flash(`uploading ${name}…`, 10000);
        try {
            const res = await fetch(`${BASE}api/assets/${slug}`, {
                method: 'POST',
                headers: {
                    'X-Drafts-Editor': '1',
                    'X-File-Name': encodeURIComponent(imageName(file)),
                    'Content-Type': file.type || 'application/octet-stream'
                },
                body: file
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                fail(data.error ?? `Upload failed (HTTP ${res.status}).`);
                continue;
            }
            urls.push(data.url);
            dir = data.dir;
        } catch (err) {
            console.error('[drafts editor] upload failed', err);
            fail(`Couldn't upload ${name}: no answer from the dev server.`);
        }
    }
    flash('');
    if (!urls.length || slug !== draft.slug) return;
    enterInsertMode(view);
    const at = clamp(pos, 0, view.state.doc.length);
    if (urls.length === 1) {
        applyTemplate(view, `![\${Describe the image}](${urls[0]})`, at, at, { block: true });
    } else {
        applyTemplate(view, urls.map((url) => `![](${url})`).join('\n\n'), at, at, { block: true });
    }
    flash(`saved to ${dir}`);
}

const imagesIn = (list) => [...(list ?? [])].filter((file) => file.type.startsWith('image/'));

function onPaste(event, view) {
    const images = imagesIn(event.clipboardData?.files);
    if (images.length && config.uploads) {
        event.preventDefault();
        uploadImages(images, view.state.selection.main.head);
        return true;
    }
    // Pasting a URL over selected text makes a link
    const pasted = event.clipboardData?.getData('text/plain')?.trim() ?? '';
    const range = view.state.selection.main;
    const selected = view.state.sliceDoc(range.from, range.to);
    if (!range.empty && /^https?:\/\/\S+$/.test(pasted) && !selected.includes('\n') && !/^https?:\/\//.test(selected)) {
        event.preventDefault();
        view.dispatch({ changes: { from: range.from, to: range.to, insert: `[${selected}](${pasted})` }, userEvent: 'input.paste' });
        return true;
    }
    return false;
}

function onDrop(event, view) {
    const images = imagesIn(event.dataTransfer?.files);
    if (!images.length || !config.uploads) return false;
    event.preventDefault();
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
    uploadImages(images, pos);
    return true;
}

// ---------------------------------------------------------------------------
// The editor view
// ---------------------------------------------------------------------------

let activePane = 'editor';

// Vim keys, on unless the "vim" checkbox is cleared. vim() must come before
// every keymap. :w saves at once.
const vimMode = new Compartment();
const vimWanted = () => store.get('vim', true);
const vimExtension = () => (vimWanted() ? vim({ status: true }) : []);
Vim.defineEx('write', 'w', () => { flushSave(); });
Vim.defineEx('wq', 'wq', () => { flushSave(); });
Vim.defineEx('xit', 'x', () => { flushSave(); });

// Snippets, footnotes and links leave the cursor where you type next, so in
// vim mode they switch to insert mode first, keeping the selection (a
// selection made outside insert mode would turn into visual mode instead).
function enterInsertMode(view) {
    const cm = getCM(view);
    const state = cm?.state.vim;
    if (!state || state.insertMode) return;
    const selection = view.state.selection;
    if (state.visualMode) Vim.exitVisualMode(cm, false);
    Vim.handleKey(cm, 'i', 'mapping');
    if (!view.state.selection.eq(selection)) view.dispatch({ selection });
}

// vim() takes every key before the keymap does. That is right in normal mode,
// where Ctrl+B and Ctrl+E scroll, but on a visual selection they should format
// it, so this goes in front of vim().
const VISUAL_MARKS = { b: '**', i: '*', e: '`' };
function formatVisualSelection(event, view) {
    const mark = VISUAL_MARKS[event.key.toLowerCase()];
    if (!mark || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
    return getCM(view)?.state.vim?.visualMode ? toggleWrap(view, mark) : false;
}

const editorKeys = [
    { key: 'Mod-s', run: () => { flushSave(); return true; }, preventDefault: true },
    { key: 'Mod-b', run: (v) => toggleWrap(v, '**') },
    { key: 'Mod-i', run: (v) => toggleWrap(v, '*') },
    { key: 'Mod-e', run: (v) => toggleWrap(v, '`') },
    { key: 'Mod-k', run: insertLink, preventDefault: true },
    { key: 'Mod-Shift-f', run: insertFootnote, preventDefault: true },
    { key: 'F8', run: nextDiagnostic }
];

const extensions = () => [
    EditorView.domEventHandlers({ keydown: formatVisualSelection }),
    vimMode.of(vimExtension()),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    undoHistory(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentUnit.of('\t'),
    EditorState.tabSize.of(4),
    // With no draft open, text would go nowhere
    EditorState.changeFilter.of(() => draft.slug !== null),
    bracketMatching(),
    autocompletion({ override: [footnoteCompletions, componentCompletions], icons: false }),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    lintGutter(),
    yamlFrontmatter({ content: markdown({ base: markdownLanguage }) }),
    syntaxHighlighting(highlightStyle),
    mdxHighlighter,
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'off', autocapitalize: 'off' }),
    theme,
    keymap.of([
        ...editorKeys,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...lintKeymap,
        ...defaultKeymap,
        indentWithTab
    ]),
    EditorView.updateListener.of(onUpdate),
    EditorView.domEventHandlers({
        paste: onPaste,
        drop: onDrop
    })
];

const view = new EditorView({
    parent: els.editor,
    state: EditorState.create({ doc: '', extensions: extensions() })
});

for (const type of ['pointerenter', 'pointerdown', 'wheel', 'touchstart', 'keydown']) {
    els.editor.addEventListener(type, () => { activePane = 'editor'; }, { capture: true, passive: true });
}

// Top edge of the editor viewport, as a fractional 1-based line number
function editorTopLine() {
    const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
    const block = view.lineBlockAtHeight(Math.max(0, top));
    const line = view.state.doc.lineAt(block.from).number;
    return line + clamp((top - block.top) / Math.max(1, block.height), 0, 0.999);
}

// Scrolls made here (sync, restoring position) must not echo back as if
// the reader had scrolled that pane.
let quietEditorUntil = 0;
let quietPreviewUntil = 0;

function scrollEditorToLine(lineFrac, offset = 0) {
    const doc = view.state.doc;
    const n = clamp(Math.floor(lineFrac), 1, doc.lines);
    const block = view.lineBlockAt(doc.line(n).from);
    const target = block.top + (lineFrac - n) * block.height;
    const visibleTop = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
    quietEditorUntil = performance.now() + 150;
    view.scrollDOM.scrollTop += target - visibleTop - offset;
}

let positionTimer = 0;
function rememberPosition() {
    if (!draft.slug) return;
    clearTimeout(positionTimer);
    const slug = draft.slug;
    positionTimer = setTimeout(() => {
        if (slug !== draft.slug) return;
        const { anchor, head } = view.state.selection.main;
        store.set(`pos:${slug}`, { anchor, head, line: editorTopLine() });
    }, 400);
}
view.scrollDOM.addEventListener('scroll', rememberPosition, { passive: true });

// ---------------------------------------------------------------------------
// Preview: an iframe per render, which takes over when it is ready
// ---------------------------------------------------------------------------

let front = $('.frame');
// The frames whose current document prepareFrame() has set up. It keeps the
// document, since a frame can load a new one by itself (a reload).
const preparedDocs = new WeakMap();
const prepared = {
    has: (frame) => preparedDocs.get(frame) === frame.contentDocument,
    add: (frame) => preparedDocs.set(frame, frame.contentDocument),
    delete: (frame) => preparedDocs.delete(frame)
};
const pointCache = new WeakMap();
let previewToken = 0;
let previewBusy = false;
let previewAgain = false;
let lastPreviewInput = 0;

// Injected into each preview document (post pages allow inline styles)
const PREVIEW_CSS = `
html { scroll-behavior: auto !important; }
.drafts-editor-active { outline: 1px dashed #ebbcba; outline-offset: 6px; border-radius: 2px; }
.reveal-hidden, .reveal-visible { opacity: 1 !important; transform: none !important; transition: none !important; }
.reveal-visible li { opacity: 1 !important; animation: none !important; }
`;

// For .md drafts Astro renders the body without front matter, so its line
// numbers start after it; .mdx keeps the file's numbering.
function lineOffset() {
    if (draft.ext !== '.md') return 0;
    if (view.state.doc !== offsetDoc) {
        offsetDoc = view.state.doc;
        offsetLines = readLineOffset(offsetDoc.toString());
    }
    return offsetLines;
}

// Asked for once per preview block, so kept until the document changes (every
// edit makes a new one)
let offsetDoc = null;
let offsetLines = 0;
function readLineOffset(text) {
    const frontMatter = /^---\n[\s\S]*?\n---[^\n]*\n/.exec(text);
    if (!frontMatter) return 0;
    const rest = text.slice(frontMatter[0].length);
    const leading = /^(\s*\n)*/.exec(rest)[0];
    return (frontMatter[0] + leading).split('\n').length - 1;
}

const sourceLines = (el) => {
    const offset = lineOffset();
    const start = Number(el.dataset.line) + offset;
    return { start, end: Number(el.dataset.lineEnd || el.dataset.line) + offset };
};

// Whether an element is laid out (not inside a closed <details>)
function isShown(el) {
    const closed = el.closest('details:not([open])');
    if (closed && !closed.querySelector(':scope > summary')?.contains(el)) return false;
    return el.getClientRects().length > 0;
}

// (line, y) pairs from every tagged block, non-decreasing in both
function previewPoints(frame) {
    if (pointCache.has(frame)) return pointCache.get(frame);
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc?.body || !prepared.has(frame)) return null;
    const points = [{ line: 1, y: 0 }];
    for (const el of doc.querySelectorAll('[data-line]')) {
        if (!isShown(el)) continue;
        const rect = el.getBoundingClientRect();
        if (!rect.height) continue;
        const { start, end } = sourceLines(el);
        const top = rect.top + win.scrollY;
        points.push({ line: start, y: top }, { line: end + 1, y: top + rect.height });
    }
    points.push({ line: view.state.doc.lines + 1, y: doc.documentElement.scrollHeight });
    points.sort((a, b) => a.line - b.line || a.y - b.y);
    const monotonic = [];
    for (const point of points) {
        const last = monotonic[monotonic.length - 1];
        if (last && point.y < last.y) continue;
        monotonic.push(point);
    }
    pointCache.set(frame, monotonic);
    return monotonic;
}

const invalidatePoints = (frame) => pointCache.delete(frame);

function interpolate(points, key, value, other) {
    if (!points?.length) return 0;
    if (value <= points[0][key]) return points[0][other];
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        if (value <= b[key]) {
            const span = b[key] - a[key];
            return span <= 0 ? b[other] : a[other] + ((value - a[key]) / span) * (b[other] - a[other]);
        }
    }
    return points[points.length - 1][other];
}

const yForLine = (frame, line) => interpolate(previewPoints(frame), 'line', line, 'y');
const lineAtTop = (frame) => interpolate(previewPoints(frame), 'y', frame.contentWindow.scrollY, 'line');

function scrollPreview(frame, y) {
    quietPreviewUntil = performance.now() + 150;
    frame.contentWindow.scrollTo({ top: y, behavior: 'instant' });
}

let syncRequest = 0;
view.scrollDOM.addEventListener('scroll', () => {
    if (activePane !== 'editor' || !els.sync.checked || !prepared.has(front)) return;
    if (performance.now() < quietEditorUntil) return;
    cancelAnimationFrame(syncRequest);
    syncRequest = requestAnimationFrame(() => scrollPreview(front, yForLine(front, editorTopLine())));
}, { passive: true });

function onPreviewScroll(frame) {
    if (frame !== front || activePane !== 'preview' || !els.sync.checked) return;
    if (performance.now() < quietPreviewUntil) return;
    cancelAnimationFrame(syncRequest);
    syncRequest = requestAnimationFrame(() => scrollEditorToLine(lineAtTop(frame)));
}

// Swapping iframes under a resting pointer fires a synthetic pointerenter
let lastSwap = 0;
els.previewPane.addEventListener('pointerenter', () => {
    if (performance.now() - lastSwap > 500) activePane = 'preview';
});

// Outline the preview block that holds the cursor
let highlightRequest = 0;
let activeElement = null;
function scheduleHighlight(fromUser = false) {
    cancelAnimationFrame(highlightRequest);
    highlightRequest = requestAnimationFrame(() => highlightActive(fromUser));
}

function highlightActive(fromUser = false) {
    activeElement?.classList.remove('drafts-editor-active');
    activeElement = null;
    if (!prepared.has(front)) return;
    const line = view.state.doc.lineAt(view.state.selection.main.head).number;
    let best = null;
    let bestSpan = Infinity;
    for (const el of front.contentDocument.querySelectorAll('[data-line]')) {
        const { start, end } = sourceLines(el);
        if (line < start || line > end) continue;
        const span = end - start;
        if (span <= bestSpan) {
            best = el;
            bestSpan = span;
        }
    }
    if (!best) return;
    best.classList.add('drafts-editor-active');
    activeElement = best;
    if (!fromUser || activePane !== 'editor') return;
    // Typing inside a collapsed Fold or trace block opens it
    for (let d = best.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) {
        openFold(d);
    }
    const rect = best.getBoundingClientRect();
    const height = front.contentWindow.innerHeight;
    if (rect.bottom < 0 || rect.top > height) {
        scrollPreview(front, rect.top + front.contentWindow.scrollY - height / 3);
    }
}

// Double-click in the preview: put the cursor on that word in the source
function jumpToSource(frame, event) {
    const doc = frame.contentDocument;
    const target = event.target.nodeType === 1 ? event.target : event.target.parentElement;
    if (!target) return;
    const selection = doc.getSelection();
    const word = selection?.toString().trim() ?? '';
    const block = target.closest('[data-line]');
    let range = null;
    let anchorEl = block;
    if (block) {
        const { start, end } = sourceLines(block);
        range = locateWord(start, end, word, textRatio(block, selection));
    } else if (target.closest('.post-header')) {
        range = locateFrontMatter(target);
        anchorEl = target;
    } else if (target.closest('.post-content')) {
        range = locateComponent(doc, target);
        anchorEl = target.closest('figure, details, .tex, div') ?? target;
    }
    if (!range) return;
    if (els.panes.dataset.view === 'preview') setView('split');
    const offset = anchorEl ? anchorEl.getBoundingClientRect().top : 0;
    activePane = 'preview';
    view.dispatch({ selection: EditorSelection.range(range.from, range.to), userEvent: 'select.jump' });
    view.focus();
    requestAnimationFrame(() => {
        scrollEditorToLine(view.state.doc.lineAt(range.from).number, clamp(offset, 40, view.scrollDOM.clientHeight - 80));
        activePane = 'preview';
    });
}

function textRatio(el, selection) {
    try {
        const range = selection.getRangeAt(0);
        const before = el.ownerDocument.createRange();
        before.selectNodeContents(el);
        before.setEnd(range.startContainer, range.startOffset);
        return before.toString().length / Math.max(1, el.textContent.length);
    } catch {
        return 0;
    }
}

const firstText = (line) => line.from + (/^\s*/.exec(line.text)?.[0].length ?? 0);

function locateWord(start, end, word, ratio) {
    const doc = view.state.doc;
    const first = doc.line(clamp(start, 1, doc.lines));
    const last = doc.line(clamp(end, first.number, doc.lines));
    const at = firstText(first);
    if (!word) return { from: at, to: at };
    // The preview has curly quotes; the source has straight ones
    const plain = (s) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    const text = plain(doc.sliceString(first.from, last.to));
    const needle = plain(word);
    const hits = [];
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) hits.push(i);
    if (!hits.length) return { from: at, to: at };
    const goal = ratio * text.length;
    const best = hits.reduce((a, b) => (Math.abs(b - goal) < Math.abs(a - goal) ? b : a));
    return { from: first.from + best, to: first.from + best + needle.length };
}

function locateFrontMatter(target) {
    const key = target.closest('h1') ? 'title'
        : target.closest('.chip-tag') ? 'tags'
        : target.closest('.chip:not(.chip-draft)') ? 'category'
        : target.closest('.post-date') ? 'date'
        : null;
    if (!key) return null;
    const doc = view.state.doc;
    for (let n = 1; n <= Math.min(doc.lines, 40); n++) {
        const line = doc.line(n);
        if (line.text.startsWith(`${key}:`)) {
            const from = line.from + key.length + 1 + (/^\s*/.exec(line.text.slice(key.length + 1))[0].length);
            return { from, to: line.to };
        }
    }
    return null;
}

// Components carry no line numbers: find the tag between the tagged blocks
// around it.
function locateComponent(doc, target) {
    let previous = null;
    let next = null;
    for (const el of doc.querySelectorAll('[data-line]')) {
        const position = el.compareDocumentPosition(target);
        if (position & Node.DOCUMENT_POSITION_FOLLOWING) previous = el;
        else if (position & Node.DOCUMENT_POSITION_PRECEDING) {
            next = el;
            break;
        }
    }
    const source = view.state.doc;
    const lo = previous ? sourceLines(previous).end + 1 : 1;
    const hi = next ? sourceLines(next).start - 1 : source.lines;
    for (let n = clamp(lo, 1, source.lines); n <= clamp(hi, 1, source.lines); n++) {
        const line = source.line(n);
        if (/^\s*<[A-Za-z]/.test(line.text)) return { from: firstText(line), to: firstText(line) };
    }
    const line = source.line(clamp(lo, 1, source.lines));
    return { from: firstText(line), to: firstText(line) };
}

// The <details> the reader opened or closed in this draft's preview, kept
// through its next renders. Each goes by its summary, and by which one of that
// name it is. The ones the editor opens around the cursor don't count.
const folds = new Map();
const openedHere = new WeakSet();
function openFold(el) {
    openedHere.add(el);
    el.open = true;
}

function keepFolds(frame) {
    const seen = new Map();
    for (const el of frame.contentDocument.querySelectorAll('details')) {
        const label = el.querySelector(':scope > summary')?.textContent.trim() ?? '';
        seen.set(label, (seen.get(label) ?? 0) + 1);
        const key = `${seen.get(label)} ${label}`;
        const written = el.open;
        if (folds.has(key)) el.open = folds.get(key);
        el.addEventListener('toggle', () => {
            if (openedHere.delete(el) || !prepared.has(frame)) return;
            if (el.open === written) folds.delete(key);
            else folds.set(key, el.open);
        });
    }
}

// Links open in a new tab, so the preview stays on the draft
function interceptLinks(event) {
    const link = event.target.closest?.('a[href]');
    if (!link) return;
    const url = new URL(link.getAttribute('href'), link.ownerDocument.baseURI);
    const here = new URL(link.ownerDocument.URL);
    if (url.origin === here.origin && url.pathname === here.pathname && url.hash) return;
    event.preventDefault();
    event.stopPropagation();
    window.open(url.href, '_blank', 'noopener');
}

function prepareFrame(frame) {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    const style = doc.createElement('style');
    style.textContent = PREVIEW_CSS;
    doc.head.append(style);
    const markInput = () => {
        activePane = 'preview';
        lastPreviewInput = performance.now();
    };
    for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart']) {
        doc.addEventListener(type, markInput, { capture: true, passive: true });
    }
    doc.addEventListener('dblclick', (event) => jumpToSource(frame, event));
    doc.addEventListener('click', interceptLinks, true);
    doc.addEventListener('keydown', saveOnCtrlS);
    doc.addEventListener('toggle', () => invalidatePoints(frame), true);
    keepFolds(frame);
    win.addEventListener('scroll', () => onPreviewScroll(frame), { passive: true });
    win.addEventListener('resize', () => invalidatePoints(frame));
    new ResizeObserver(() => invalidatePoints(frame)).observe(doc.body);
    prepared.add(frame);
}

// Each render gets an iframe of its own, behind the one in view. The loads of
// an iframe that is used again join the tab's history, and the browser's Back
// would bring an old one back, over the render on its way.
function addFrame(url) {
    const frame = document.createElement('iframe');
    frame.className = 'frame';
    frame.title = 'Preview, loading';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.src = url;
    front.after(frame);
    return frame;
}

// Whether the frame loaded a document of this site (not the browser's own
// error page) within `ms`
function waitForLoad(frame, ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        frame.addEventListener('load', () => {
            clearTimeout(timer);
            resolve(frame.contentDocument !== null);
        }, { once: true });
    });
}

// Fonts and MathJax change heights; let them land before measuring
async function settle(frame) {
    const win = frame.contentWindow;
    const waits = [win.document.fonts?.ready, win.MathJax?.startup?.promise].filter(Boolean);
    await Promise.race([Promise.all(waits), sleep(2500)]);
}

// Keep the reader's place through late layout shifts after a swap
function holdPosition(frame, target) {
    const started = performance.now();
    const observer = new ResizeObserver(() => {
        if (frame !== front || lastPreviewInput > started || performance.now() - started > 2000) {
            observer.disconnect();
            return;
        }
        invalidatePoints(frame);
        scrollPreview(frame, target());
    });
    observer.observe(frame.contentDocument.body);
    setTimeout(() => observer.disconnect(), 2100);
}

function showFrame(frame) {
    lastSwap = performance.now();
    front.remove();
    front = frame;
    front.classList.add('is-front');
    front.title = 'Preview';
    front.removeAttribute('aria-hidden');
    front.removeAttribute('tabindex');
    front.addEventListener('load', onFrontLoad);
}

// What the server says about a preview document, in a <meta>: `error` or `same`
// instead of a page, or the id of the `render` that the page is
const editorMeta = (frame, name) => frame.contentDocument.querySelector(`meta[name="drafts-editor-${name}"]`)?.content;

// The render in view, for the server to answer "same" if the next one is no
// different. Not under Vite's error overlay, which only a new page takes off.
const shownRender = () => (prepared.has(front) && !front.contentDocument.querySelector('vite-error-overlay') ? editorMeta(front, 'render') : null);

async function render() {
    const token = ++previewToken;
    const url = `${BASE}preview/${draft.slug}/?r=${token}`;
    const shown = shownRender();
    const frame = addFrame(shown ? `${url}&shown=${shown}` : url);
    try {
        await renderInto(frame, token, url);
    } finally {
        if (frame !== front) frame.remove();
    }
}

async function renderInto(frame, token, url) {
    const slug = draft.slug;
    const loaded = await waitForLoad(frame, 30000);
    if (!loaded || slug !== draft.slug || token !== previewToken) return;
    if (editorMeta(frame, 'same')) {
        hidePreviewError();
        // The source can have moved, even where the page hasn't
        invalidatePoints(front);
        highlightActive();
        return;
    }
    const marker = editorMeta(frame, 'error');
    if (marker) {
        const error = JSON.parse(marker);
        if (error.status === 404) {
            // Astro takes a moment to load a new file, and then asks for a reload
            while (performance.now() < draft.newUntil && !previewAgain && slug === draft.slug) await sleep(50);
            if (previewAgain || slug !== draft.slug) return;
            // The file is gone: its last render stays up
            if (draft.gone && prepared.has(front)) return;
        }
        showPreviewError(error);
        return;
    }
    // If this page reloads itself, it should get the page again, not "same"
    frame.contentWindow.history.replaceState(frame.contentWindow.history.state, '', url);
    await settle(frame);
    if (slug !== draft.slug || token !== previewToken) return;
    hidePreviewError();
    prepareFrame(frame);
    // Land where the reader is looking. When the editor leads (or the old
    // preview shows another draft): the cursor's text at the cursor's height,
    // with any fold around it open, or else the editor's top line. Otherwise
    // the old preview's top line.
    const editorLeads = !prepared.has(front) || (els.sync.checked && activePane === 'editor');
    let target;
    if (editorLeads) {
        const cursor = cursorAnchor();
        if (cursor) {
            openFoldsAround(frame, Math.floor(cursor.line));
            target = () => Math.max(0, yForLine(frame, cursor.line) - cursor.offset);
        } else {
            const line = editorTopLine();
            target = () => yForLine(frame, line);
        }
    } else {
        const line = lineAtTop(front);
        target = () => yForLine(frame, line);
    }
    scrollPreview(frame, target());
    showFrame(frame);
    holdPosition(front, target);
    highlightActive();
}

// Where the cursor sits, when it is on screen: its fractional line and its
// distance from the top of the editor viewport.
function cursorAnchor() {
    const head = view.state.selection.main.head;
    const coords = view.coordsAtPos(head);
    const rect = view.scrollDOM.getBoundingClientRect();
    if (!coords || coords.top < rect.top || coords.bottom > rect.bottom) return null;
    const block = view.lineBlockAt(head);
    const docY = coords.top - view.documentTop;
    const fraction = clamp((docY - block.top) / Math.max(1, block.height), 0, 0.999);
    return { line: view.state.doc.lineAt(head).number + fraction, offset: coords.top - rect.top };
}

function openFoldsAround(frame, line) {
    let opened = false;
    for (const el of frame.contentDocument.querySelectorAll('[data-line]')) {
        const { start, end } = sourceLines(el);
        if (line < start || line > end) continue;
        for (let d = el.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) {
            openFold(d);
            opened = true;
        }
    }
    if (opened) invalidatePoints(frame);
}

async function refreshPreview() {
    if (!draft.slug) return;
    if (previewBusy) {
        previewAgain = true;
        return;
    }
    previewBusy = true;
    const busyTimer = setTimeout(() => { els.previewBusy.hidden = false; }, prepared.has(front) ? 400 : 0);
    try {
        do {
            previewAgain = false;
            await render();
        } while (previewAgain);
    } finally {
        previewBusy = false;
        clearTimeout(busyTimer);
        els.previewBusy.hidden = true;
    }
}

// The front frame navigated away (a vim `h`/`l` key, a form): bring it back.
// If it reloaded the draft's preview by itself (a full reload from Vite,
// whose client a site's stylesheet can bring into the preview), set up the
// new document as a render would.
function onFrontLoad() {
    if (!draft.slug) return;
    let href = 'cross-origin';
    try {
        href = front.contentWindow.location.href;
    } catch {
        // Cross-origin: certainly not the preview
    }
    if (!href.includes(`${BASE}preview/${draft.slug}/`)) {
        refreshPreview();
    } else if (!prepared.has(front) && !editorMeta(front, 'error')) {
        invalidatePoints(front);
        prepareFrame(front);
        highlightActive();
    }
}

let previewErrorLine = null;
let previewErrorTimer = 0;
const ERROR_PATIENCE = 1500;
function showPreviewError(error) {
    // Half-typed tags break the render all the time; say so only once the
    // typing pauses (the old preview stays up meanwhile)
    clearTimeout(previewErrorTimer);
    const wait = lastEditAt + ERROR_PATIENCE - performance.now();
    if (wait > 0 && prepared.has(front)) {
        previewErrorTimer = setTimeout(() => showPreviewError(error), wait);
        return;
    }
    const parts = [error.title, error.message, error.hint && `Hint: ${error.hint}`]
        .filter((part, i, all) => part && all.indexOf(part) === i);
    // The editor's own parse is the clearer message when Astro gave no place
    const own = draft.problems[0];
    if (own && !error.loc?.line) parts.unshift(`Line ${own.line}: ${own.message}`);
    const loc = error.loc;
    const ownFile = loc?.file && draft.file && loc.file.replace(/\\/g, '/').endsWith(draft.file.replace(/^drafts\//, '/'));
    if (loc?.file && !ownFile) parts.push(`in ${loc.file}${loc.line ? `:${loc.line}` : ''}`);
    els.previewErrorTitle.textContent = prepared.has(front)
        ? "Preview paused: this version doesn't render. Showing the last one that did."
        : "Preview unavailable: this version doesn't render.";
    els.previewErrorText.textContent = parts.join('\n\n') || 'Render error. The dev server terminal has the details.';
    previewErrorLine = ownFile && loc.line ? loc.line : draft.problems[0]?.line ?? null;
    els.previewErrorJump.hidden = previewErrorLine == null;
    els.previewError.hidden = false;
}

function hidePreviewError() {
    clearTimeout(previewErrorTimer);
    els.previewError.hidden = true;
}

els.previewErrorJump.addEventListener('click', () => {
    if (previewErrorLine == null) return;
    const line = view.state.doc.line(clamp(previewErrorLine, 1, view.state.doc.lines));
    view.dispatch({ selection: EditorSelection.cursor(line.from), effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    view.focus();
});

// ---------------------------------------------------------------------------
// Drafts: list, open, create
// ---------------------------------------------------------------------------

// This browser's copy of a draft, if it can stand in for a missing file: the
// older ones don't say what file that was
const backupOf = (slug) => backupsOf(slug).find((copy) => copy.site) ?? null;

// The drafts on disk, then the ones whose text is only here
function fillDraftMenu() {
    const here = [...new Set(store.keys('backup:').map((key) => key.split(':').pop()))].filter(backupOf);
    if (draft.gone && !here.includes(draft.slug)) here.push(draft.slug);
    els.select.replaceChildren(
        ...drafts.map((d) => {
            const option = new Option(d.title, d.slug);
            option.title = d.file;
            return option;
        }),
        ...here.filter((slug) => !drafts.some((d) => d.slug === slug)).map((slug) => new Option(`${slug} (not on disk)`, slug))
    );
    els.select.value = draft.slug ?? '';
}

let listFailed = false;
async function loadDraftList() {
    const { status, data } = await api('drafts');
    if (status !== 200) {
        // Not over the open draft's own warning, which has the buttons
        if (!listFailed && !draft.gone) showBanner(data.error ?? `Couldn't list drafts (HTTP ${status}).`, 'warn');
        listFailed = true;
        fillDraftMenu();
        return [];
    }
    if (listFailed) dismissBanner();
    listFailed = false;
    drafts = data.drafts;
    fillDraftMenu();
    return drafts;
}

let listTimer = 0;
const refreshDraftListSoon = () => {
    clearTimeout(listTimer);
    listTimer = setTimeout(loadDraftList, 500);
};

// The editor states of drafts left behind, so that coming back to one brings
// its undo history back too
const leftStates = new Map();
const MAX_LEFT_STATES = 10;
function keepState() {
    if (!draft.slug || unsaved()) return;
    leftStates.delete(draft.slug);
    leftStates.set(draft.slug, view.state);
    if (leftStates.size > MAX_LEFT_STATES) leftStates.delete(leftStates.keys().next().value);
}

// Saves the open draft, and tells whether the editor can move on from it. Text
// that has no file, or couldn't be saved, may stay behind once this browser has
// a copy.
async function canLeave() {
    if (!draft.slug) return true;
    await flushSave();
    if (draft.gone) await checkElsewhere();
    if (!draft.conflict && keepBackup()) return true;
    els.select.value = draft.slug;
    flash(draft.conflict ? 'resolve the conflict first' : 'not saved yet');
    return false;
}

const NEW_DRAFT_PATIENCE = 5000;
async function openDraft(slug, { push = true, isNew = false } = {}) {
    if (!(await canLeave())) return false;
    const { status, data } = await api(`drafts/${slug}`)
        .catch(() => ({ data: { error: `Couldn't open ${slug}: no answer from the dev server.` } }));
    // No file (404) or no folder (503), but this browser has text for it
    const backup = (status === 404 || status === 503) && data.error ? backupOf(slug) : null;
    if (status !== 200 && !backup) {
        showBanner(data.error ?? `Couldn't open ${slug}.`, 'warn', [{ label: 'dismiss', run: dismissBanner }]);
        els.select.value = draft.slug ?? '';
        return false;
    }
    // Again, for what was typed while the file was on its way
    if (!keepBackup()) {
        els.select.value = draft.slug;
        flash('not saved yet');
        return false;
    }
    const leftBehind = draft.gone && onlyHere() ? draft.slug : null;
    // Back can get here with the publish dialog open, which names the last draft
    els.publishDialog.close();
    keepState();
    hideBanner();
    hidePreviewError();
    flash(leftBehind ? `your text for ${leftBehind} is kept in the draft menu` : '');
    folds.clear();
    const text = backup ? backup.text : normalize(data.content);
    Object.assign(draft, {
        slug,
        ext: (backup ?? data).ext,
        file: (backup ?? data).file,
        crlf: backup ? backup.crlf : data.content.includes('\r\n'),
        savedText: backup ? null : text,
        savedHash: backup ? backup.baseHash : data.hash,
        conflict: null,
        gone: false,
        elsewhere: null,
        sending: null,
        putBack: false,
        backup: backup ? text : null,
        problems: [],
        again: false,
        pendingDiskCheck: false,
        newUntil: isNew ? performance.now() + NEW_DRAFT_PATIENCE : 0
    });
    const saved = store.get(`pos:${slug}`, null);
    const left = leftStates.get(slug);
    if (left?.doc.toString() === text) {
        view.setState(left);
        // The vim checkbox may have changed since
        view.dispatch({ effects: vimMode.reconfigure(vimExtension()) });
    } else {
        const start = isNew ? text.length : 0;
        view.setState(EditorState.create({
            doc: text,
            selection: EditorSelection.range(clamp(saved?.anchor ?? start, 0, text.length), clamp(saved?.head ?? start, 0, text.length)),
            extensions: extensions()
        }));
    }
    // Let CodeMirror scroll once it has measured the new document; setting
    // scrollTop before that measure gets reset to the top
    if (saved?.line) {
        const line = view.state.doc.line(clamp(Math.floor(saved.line), 1, view.state.doc.lines));
        view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'start' }) });
    } else if (isNew) {
        view.dispatch({ effects: EditorView.scrollIntoView(text.length) });
    }
    const title = drafts.find((d) => d.slug === slug)?.title ?? slug;
    document.title = `${title} · drafts editor`;
    els.openPost.href = postUrl(slug);
    els.filePath.textContent = draft.file;
    if (push) window.history.pushState({ slug }, '', BASE + slug);
    else window.history.replaceState({ slug }, '', BASE + slug);
    store.set('last', slug);
    showProblems(data.problems ?? []);
    updateStats();
    updateCursorPos();
    setStatus('saved', 'saved');
    activePane = 'editor';
    prepared.delete(front);
    if (backup) enterGone(`${draft.file} isn't on disk. This is the text this browser kept for it.`);
    else offerBackup();
    fillDraftMenu();
    refreshPreview();
    view.focus();
    return true;
}

// Moves on from a draft that is finished with, or leaves the editor empty
async function leaveForNext() {
    store.set(`pos:${draft.slug}`, undefined);
    leftStates.delete(draft.slug);
    // Its file left the drafts folder on purpose, so a `file` event is no deletion
    draft.slug = null;
    draft.gone = false;
    const list = await loadDraftList().catch(() => []);
    if (!list.length || !(await openDraft(list[0].slug, { push: false }))) closeDraft();
}

// Whether `disk` has the edits that made `base` into `text`: the lines they
// changed, with the nearest line of writing on either side, as they are in
// `text`. When `base` has those lines too, there is no telling, so no. Without
// a `base`, whether it has all of `text`.
function hasEdits(disk, base, text) {
    const has = (doc, part) => `\n${doc}\n`.includes(`\n${part}\n`);
    if (typeof base !== 'string') return has(disk, text.trim());
    const old = base.split('\n');
    const lines = text.split('\n');
    const blank = (line) => !lines[line].trim();
    let from = 0;
    while (from < lines.length && lines[from] === old[from]) from++;
    let to = lines.length;
    for (let end = old.length; to > from && end > from && lines[to - 1] === old[end - 1]; end--) to--;
    do from--; while (from > 0 && blank(from));
    do to++; while (to < lines.length && blank(to - 1));
    from = Math.max(from, 0);
    to = Math.min(to, lines.length);
    while (from < to && blank(from)) from++;
    while (to > from && blank(to - 1)) to--;
    if (from === to) return false;
    const edited = lines.slice(from, to).join('\n');
    // Nor may it lack a line of the copy that somebody else took out
    const there = new Set(disk.split('\n'));
    return has(disk, edited) && !has(base, edited) && lines.every((line) => !line.trim() || there.has(line));
}

// Whether the open draft's file is another than the one a copy's edits were made to
const changedSince = (copy) => copy.baseHash !== draft.savedHash && ![copy.base, copy.sent].includes(draft.savedText);

// Offers back the text this browser kept because it might not reach the disk
// (the dev server was down, or the tab was closed during a save). When it did,
// and only the file has moved on since, there is nothing to offer.
function offerBackup() {
    for (const copy of backupsOf(draft.slug)) {
        // This tab's own, of what is in the editor
        if (copy.text === draft.backup) continue;
        const changed = changedSince(copy);
        if (copy.text === draft.savedText || (changed && hasEdits(draft.savedText, copy.base, copy.text))) {
            store.set(copy.key, undefined);
            continue;
        }
        const edits = `This browser has edits to ${draft.file} from ${new Date(copy.time).toLocaleString()}`;
        const message = changed
            ? `${edits}. The file ${copy.baseHash ? 'has' : 'may have'} changed since, and may not have them.`
            : `${edits} that aren't in the file.`;
        showBanner(message, 'info', [
            { label: 'restore them', run: () => restoreBackup(copy) },
            {
                label: 'discard',
                run: () => {
                    dropCopies(copy.text);
                    hideBanner();
                    offerBackup();
                }
            }
        ]);
        return;
    }
}

async function restoreBackup(copy) {
    const { slug } = draft;
    hideBanner();
    // What was typed since goes to the file first, as one side of the question
    await flushSave();
    if (slug !== draft.slug || draft.conflict || draft.gone) return;
    if (unsaved()) {
        offerBackup();
        flash('not saved yet');
        return;
    }
    draft.backup = copy.text;
    if (copy.text === draft.savedText) {
        dropBackup();
        return;
    }
    const changed = changedSince(copy);
    const { savedText, savedHash } = draft;
    replaceDoc(copy.text, { remote: false });
    if (!changed) return;
    // As if they had been in the editor when the file changed
    draft.savedText = copy.base ?? null;
    draft.savedHash = copy.baseHash ?? null;
    enterConflict(savedText, savedHash);
}

els.select.addEventListener('change', () => openDraft(els.select.value));

// The draft in the address
const slugInAddress = () => (location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length).replace(/\/$/, '') : '');

window.addEventListener('popstate', async () => {
    const slug = slugInAddress();
    if (!slug || slug === draft.slug || await openDraft(slug, { push: false }) || !draft.slug) return;
    // It didn't open (it's gone, or the open draft needs an answer first), so
    // the address goes back to the draft that is open
    window.history.replaceState({ slug: draft.slug }, '', BASE + draft.slug);
});

const slugify = (text) => text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');

let slugEdited = false;
els.newButton.addEventListener('click', async () => {
    if (!(await canLeave())) return;
    els.newForm.reset();
    slugEdited = false;
    els.newError.hidden = true;
    els.newSlugPreview.textContent = postUrl('my-post-title');
    els.newDialog.showModal();
    els.newTitle.focus();
});
els.newTitle.addEventListener('input', () => {
    if (slugEdited) return;
    els.newSlug.value = slugify(els.newTitle.value);
    els.newSlugPreview.textContent = postUrl(els.newSlug.value || 'my-post-title');
});
els.newSlug.addEventListener('input', () => {
    slugEdited = true;
    els.newSlugPreview.textContent = postUrl(els.newSlug.value || 'my-post-title');
});
els.newCancel.addEventListener('click', () => els.newDialog.close());
els.newForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(els.newForm);
    const { status, data } = await api('drafts', {
        method: 'POST',
        body: { slug: String(form.get('slug')), title: String(form.get('title')), format: String(form.get('format')) }
    });
    if (status !== 201) {
        els.newError.textContent = data.error ?? `Couldn't create the draft (HTTP ${status}).`;
        els.newError.hidden = false;
        return;
    }
    els.newDialog.close();
    await loadDraftList();
    openDraft(data.slug, { isNew: true });
});

// ---------------------------------------------------------------------------
// Publish: move the draft into the published folder
// ---------------------------------------------------------------------------

els.publishButton.hidden = !config.publish;

// Leave the editor empty, for when the last draft is published
function closeDraft() {
    Object.assign(draft, {
        slug: null,
        file: '',
        savedText: '',
        savedHash: '',
        conflict: null,
        gone: false,
        elsewhere: null,
        sending: null,
        putBack: false,
        backup: null,
        problems: [],
        again: false,
        pendingDiskCheck: false
    });
    previewToken++;
    view.setState(EditorState.create({ doc: '', extensions: extensions() }));
    document.title = 'Drafts editor';
    els.select.value = '';
    els.openPost.removeAttribute('href');
    els.filePath.textContent = '';
    window.history.replaceState({}, '', BASE);
    store.set('last', undefined);
    hidePreviewError();
    showFrame(addFrame('about:blank'));
    showProblems([]);
    updateStats();
    updateCursorPos();
    setStatus('saved', '');
}

els.publishButton.addEventListener('click', async () => {
    if (!draft.slug) return;
    await flushSave();
    if (draft.conflict) {
        flash('resolve the conflict first');
        return;
    }
    if (draft.gone || unsaved()) {
        flash('not saved yet');
        return;
    }
    if (draft.problems.length > 0) {
        flash(`fix the ${draft.problems.length === 1 ? 'problem' : 'problems'} first`);
        view.focus();
        nextDiagnostic(view);
        return;
    }
    els.publishFrom.textContent = draft.file;
    els.publishTo.textContent = config.publish + draft.slug + draft.ext;
    els.publishKeepDate.checked = false;
    els.publishError.hidden = true;
    els.publishDialog.showModal();
});
els.publishCancel.addEventListener('click', () => els.publishDialog.close());
els.publishForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const slug = draft.slug;
    const { status, data } = await api(`drafts/${slug}/publish`, {
        method: 'POST',
        body: { keepDate: els.publishKeepDate.checked }
    });
    if (status !== 200) {
        els.publishError.textContent = data.error ?? `Couldn't publish (HTTP ${status}).`;
        els.publishError.hidden = false;
        if (slug !== draft.slug) flash(`${slug} wasn't published: ${els.publishError.textContent}`, 8000);
        else if (data.problems) showProblems(data.problems);
        return;
    }
    if (slug === draft.slug) {
        els.publishDialog.close();
        dropBackup();
        await leaveForNext();
    } else {
        refreshDraftListSoon();
    }
    const message = [
        `Published ${data.file}. Commit and push it${data.assets ? ` and its images in ${data.assets}` : ''} to deploy.`,
        ...(data.notes ?? [])
    ].join(' ');
    showBanner(message, 'info', [
        { label: 'open the post', run: () => window.open(data.url, '_blank', 'noopener') },
        { label: 'dismiss', run: hideBanner }
    ]);
});

// ---------------------------------------------------------------------------
// Toolbar, insert menu, layout
// ---------------------------------------------------------------------------

const commands = {
    bold: () => toggleWrap(view, '**'),
    italic: () => toggleWrap(view, '*'),
    code: () => toggleWrap(view, '`'),
    link: () => insertLink(view),
    footnote: () => insertFootnote(view),
    image: () => els.imageInput.click()
};
for (const button of document.querySelectorAll('[data-cmd]')) {
    button.addEventListener('click', () => commands[button.dataset.cmd]());
}
$('[data-cmd="image"]').hidden = !config.uploads;

els.imageInput.addEventListener('change', () => {
    const images = imagesIn(els.imageInput.files);
    if (images.length) uploadImages(images, view.state.selection.main.head);
    els.imageInput.value = '';
});

function buildInsertMenu() {
    const items = [...SNIPPETS];
    const covered = new Set(SNIPPETS.flatMap((item) => item.imports ?? []));
    for (const name of components) {
        if (!covered.has(name)) items.push({ ...componentItem(name), group: 'Other components' });
    }
    const children = [];
    let group = null;
    for (const item of items) {
        if (item.group !== group) {
            group = item.group;
            const heading = document.createElement('div');
            heading.className = 'menu-heading';
            heading.textContent = group;
            children.push(heading);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'menu-item';
        button.setAttribute('role', 'menuitem');
        button.tabIndex = -1;
        const label = document.createElement('span');
        label.textContent = item.label;
        button.append(label);
        const needsMdx = item.imports?.length && draft.ext !== '.mdx';
        if (item.keys || needsMdx) {
            const note = document.createElement('small');
            note.textContent = needsMdx ? 'mdx only' : item.keys;
            button.append(note);
        }
        button.disabled = Boolean(needsMdx);
        button.addEventListener('click', () => {
            closeInsertMenu();
            if (item.run) item.run(view);
            else insertSnippet(view, item);
        });
        children.push(button);
    }
    els.insertMenu.replaceChildren(...children);
}

function openInsertMenu() {
    buildInsertMenu();
    els.insertMenu.hidden = false;
    // Keep it on screen in narrow windows
    els.insertMenu.style.left = '';
    const overflow = els.insertMenu.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (overflow > 0) els.insertMenu.style.left = `${-overflow}px`;
    els.insertButton.setAttribute('aria-expanded', 'true');
    els.insertMenu.querySelector('.menu-item:not(:disabled)')?.focus();
}

function closeInsertMenu({ refocus = false } = {}) {
    if (els.insertMenu.hidden) return;
    els.insertMenu.hidden = true;
    els.insertButton.setAttribute('aria-expanded', 'false');
    if (refocus) els.insertButton.focus();
}

els.insertButton.addEventListener('click', () => {
    if (els.insertMenu.hidden) openInsertMenu();
    else closeInsertMenu();
});
els.insertMenu.addEventListener('keydown', (event) => {
    const items = [...els.insertMenu.querySelectorAll('.menu-item:not(:disabled)')];
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + step + items.length) % items.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
    } else if (event.key === 'Escape') {
        event.preventDefault();
        closeInsertMenu({ refocus: true });
    }
});
document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('.menu')) closeInsertMenu();
});

function setView(mode) {
    els.panes.dataset.view = mode;
    for (const button of document.querySelectorAll('[data-view]')) {
        button.setAttribute('aria-pressed', String(button.dataset.view === mode));
    }
    store.set('view', mode);
    invalidatePoints(front);
    view.requestMeasure();
}
for (const button of document.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => setView(button.dataset.view));
}

els.vim.checked = vimWanted();
els.vim.addEventListener('change', () => {
    store.set('vim', els.vim.checked);
    view.dispatch({ effects: vimMode.reconfigure(vimExtension()) });
    view.focus();
});

els.sync.checked = store.get('sync', true);
els.sync.addEventListener('change', () => {
    store.set('sync', els.sync.checked);
    if (els.sync.checked && prepared.has(front)) scrollPreview(front, yForLine(front, editorTopLine()));
});

const setSplit = (percent) => {
    const value = clamp(percent, 20, 80);
    els.panes.style.setProperty('--split', `${value}%`);
    store.set('split', value);
    invalidatePoints(front);
};
setSplit(store.get('split', 50));

els.divider.addEventListener('pointerdown', (event) => {
    if (getComputedStyle(els.divider).cursor !== 'col-resize') return;
    event.preventDefault();
    els.divider.setPointerCapture(event.pointerId);
    els.divider.classList.add('dragging');
    els.panes.classList.add('dragging');
    const move = (e) => {
        const rect = els.panes.getBoundingClientRect();
        setSplit(((e.clientX - rect.left) / rect.width) * 100);
    };
    const stop = () => {
        els.divider.classList.remove('dragging');
        els.panes.classList.remove('dragging');
        els.divider.removeEventListener('pointermove', move);
        els.divider.removeEventListener('pointerup', stop);
        els.divider.removeEventListener('pointercancel', stop);
    };
    els.divider.addEventListener('pointermove', move);
    els.divider.addEventListener('pointerup', stop);
    els.divider.addEventListener('pointercancel', stop);
});
els.divider.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    setSplit(store.get('split', 50) + (event.key === 'ArrowLeft' ? -2 : 2));
});

els.problemCount.addEventListener('click', () => {
    view.focus();
    nextDiagnostic(view);
});

// Ctrl+S anywhere on the page or in the preview (the editor binds it too)
function saveOnCtrlS(event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        flushSave();
    }
}
document.addEventListener('keydown', saveOnCtrlS);

// Closing the tab inside the autosave delay: send the last edit with a
// keepalive request, keep a copy here in case it doesn't land, and only ask
// to stay when there is an unresolved conflict, or no file or copy to go to.
window.addEventListener('beforeunload', (event) => {
    if (!draft.slug || (!onlyHere() && !currentSave)) return;
    const text = view.state.doc.toString();
    const kept = keepBackup();
    if (draft.conflict || draft.gone || !kept) event.preventDefault();
    if (draft.conflict || draft.gone) return;
    fetch(`${BASE}api/drafts/${draft.slug}`, {
        method: 'PUT',
        keepalive: true,
        headers: { 'X-Drafts-Editor': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, baseHash: draft.savedHash })
    });
});

// ---------------------------------------------------------------------------
// Server events
// ---------------------------------------------------------------------------

function connectEvents() {
    const source = new EventSource(`${BASE}api/events`);
    let lost = false;
    source.addEventListener('open', () => {
        if (!lost) return;
        lost = false;
        dismissBanner();
        refreshPreview();
        checkDisk();
        loadDraftList();
    });
    source.addEventListener('error', () => {
        if (lost) return;
        lost = true;
        showBanner('Lost the dev server. Is `npm run dev` still running? Edits stay here and save once it is back.', 'warn');
    });
    source.addEventListener('reload', () => refreshPreview());
    source.addEventListener('file', (event) => {
        const { slug, hash, file } = JSON.parse(event.data);
        refreshDraftListSoon();
        if (slug !== draft.slug) return;
        if (hash === null) {
            if (!draft.gone) enterGone();
            return;
        }
        if (hash === draft.savedHash && file === draft.file && !draft.gone) return;
        if (currentSave) draft.pendingDiskCheck = true;
        else checkDisk();
    });
    // What went missing can come back without an event: a drafts folder made
    // again isn't the one being watched
    setInterval(async () => {
        try {
            if (draft.gone) await checkDisk();
            if (listFailed) await loadDraftList();
        } catch {
            // No dev server: the event source says so
        }
    }, 3000);
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function init() {
    setView(store.get('view', 'split'));
    const [list] = await Promise.all([
        loadDraftList(),
        api('components').then(({ data }) => { components = data.components ?? []; })
    ]);
    connectEvents();
    const fromUrl = slugInAddress();
    const last = store.get('last', null);
    const slug = [fromUrl, last, list[0]?.slug].find((s) => s && (list.some((d) => d.slug === s) || backupOf(s)));
    if (slug) {
        await openDraft(slug, { push: false });
        if (fromUrl && fromUrl !== slug) flash(`no draft named ${fromUrl}`);
    } else if (!listFailed) {
        setStatus('saved', '');
        showBanner('No drafts yet.', 'info', [{ label: 'start one', run: () => els.newButton.click() }]);
    }
}

init().catch((err) => {
    console.error('[drafts editor] no start', err);
    showBanner("Couldn't load the drafts: no answer from the dev server.", 'warn', [{ label: 'try again', run: () => location.reload() }]);
});
