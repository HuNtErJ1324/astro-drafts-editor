# Features

Everything the editor does, in full, and its keyboard shortcuts. The source is on the left, and the right side shows the page your site actually renders for that draft.

## What it does

- **Live preview of the real page.** It renders your own route for the draft (say `/blog/<slug>/`). Each new render loads out of sight and swaps in at the same scroll position, with no flash. Collapsed sections (`<details>`) stay the way you left them.
- **Scroll sync both ways.** Double-click anything in the preview to jump to its source line.
- **Autosave to disk.** No save button. If the file changes on disk while you have unsaved edits (another editor, `git pull`, an agent), it asks which version to keep instead of overwriting. If the file disappears (a `git stash`, another branch, published elsewhere), your text stays in the editor, and saving carries on once the file is back. Until then you can put it back (unless a draft or post has its name by now), save it as a new draft, or discard it. If you open another draft or close the tab first, the browser keeps the text, also what was saved before the file went, and the draft menu lists it as *not on disk*. (Not when the text is still on disk, in a draft or post you renamed or published it to.)
- **Edits that didn't reach the disk come back.** If the dev server is down, or you close the tab during a save, the browser keeps your edits, and offers them the next time you open the draft. If the file has changed since, it says so, and restoring them asks which version to keep. It doesn't offer edits that the file has by then.
- **Publish.** A button moves the draft into your published folder (`src/content/blog/` by default) with its date set to today, once it has no problems, and tells you what to commit. Deploying stays yours. See [Publishing](options.md#publishing).
- **Problems inline.** It flags broken YAML front matter, missing required keys, MDX syntax errors, and components used without an import. When Astro can't compile a draft, its error shows over the preview with a button to jump to the line. An error partway through rendering, like a component that throws or was never imported, shows up in the preview as Astro's own error overlay or a page that stops short. (Vite also keeps an error from a render no page was open for, such as one you fetched with `curl`, and shows it over the next page that connects. If that overlay turns up over a draft that renders fine, reload the editor.)
- **Vim keys** (on by default, `:w` saves), or plain keys with the checkbox off.
- **Writing helpers.** Bold/italic/code/link shortcuts, footnotes (`Ctrl+Shift+F` adds `[^n]` and its definition at the end), paste or drop an image to save it under `public/`, an insert menu for your own components and snippets, autocomplete for `<Component` names and `[^footnote]` labels, and the import line added for you.
- Word count and reading time, source/split/preview layouts, and a draggable divider. Each draft keeps its undo history while you look at others, until you reload the page, and the browser's Back button returns to the previous draft.

## Keys

| Key | |
|---|---|
| `Ctrl+S`, `:w` | Save now (it autosaves anyway); `Ctrl+S` works in the preview too |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+E` | Bold / italic / inline code (with vim keys: in insert mode, or on a visual selection) |
| `Ctrl+K` | Link (pasting a URL over selected text does the same) |
| `Ctrl+Shift+F` | Footnote |
| `F8` | Next problem |
| Double-click the preview | Jump to that line in the source |
| `←` / `→` on the divider | Resize the panes |
