# Features

Everything the editor does, in full, and its keyboard shortcuts. The source is on the left, and the right side shows the page your site actually renders for that draft.

## What it does

- **Live preview of the real page.** It renders your own route for the draft (say `/blog/<slug>/`). Two iframes take turns, so each new render swaps in at the same scroll position with no flash.
- **Scroll sync both ways.** Double-click anything in the preview to jump to its source line.
- **Autosave to disk.** No save button. If the file changes on disk while you have unsaved edits (another editor, `git pull`, an agent), it asks which version to keep instead of overwriting.
- **Publish.** A button moves the draft into your published folder (`src/content/blog/` by default) with its date set to today, once it has no problems, and tells you what to commit. Deploying stays yours. See [Publishing](options.md#publishing).
- **Problems inline.** It flags broken YAML front matter, missing required keys, MDX syntax errors, and components used without an import. When Astro can't compile a draft, its error shows over the preview with a button to jump to the line. An error partway through rendering, like a component that throws or was never imported, shows up in the preview as Astro's own error overlay or a page that stops short. (Vite also keeps an error from a render no page was open for, such as one you fetched with `curl`, and shows it over the next page that connects. If that overlay turns up over a draft that renders fine, reload the editor.)
- **Vim keys** (on by default, `:w` saves), or plain keys with the checkbox off.
- **Writing helpers.** Bold/italic/code/link shortcuts, footnotes (`Ctrl+Shift+F` adds `[^n]` and its definition at the end), paste or drop an image to save it under `public/`, an insert menu for your own components and snippets, autocomplete for `<Component` names and `[^footnote]` labels, and the import line added for you.
- Word count and reading time, source/split/preview layouts, and a draggable divider.

## Keys

| Key | |
|---|---|
| `Ctrl+S`, `:w` | Save now (it autosaves anyway) |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+E` | Bold / italic / inline code |
| `Ctrl+K` | Link (pasting a URL over selected text does the same) |
| `Ctrl+Shift+F` | Footnote |
| `F8` | Next problem |
| Double-click the preview | Jump to that line in the source |
| `←` / `→` on the divider | Resize the panes |
