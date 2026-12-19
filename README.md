# astro-drafts-editor

A browser editor for an Astro site's Markdown and MDX drafts, with the page your site actually renders beside the source. It's an Astro integration for anyone who writes their site's posts in Markdown or MDX, and it only runs under `astro dev`.

![The editor: CodeMirror source on the left, the rendered post on the right](docs/screenshot.png)

I built it for [my own site](https://justin-chae.org) and use it to write every post there.

- **Live preview of the real page**: your own route, layout, components and CSS, swapped in at the same scroll position with no flash.
- **Scroll sync both ways**: double-click anything in the preview to jump to its source line.
- **Autosave to disk**: no save button, and if the file changes on disk under unsaved edits, it asks which version to keep.
- **Publish**: a button moves a draft with no problems into your published folder, dated today, and tells you what to commit.
- **Problems inline**: broken front matter, missing keys, MDX errors and missing imports are flagged, with Astro's own errors over the preview.
- **Vim keys and writing helpers**: shortcuts, footnotes, image paste, and an insert menu for your own components and snippets.

## Quick start

Needs [Node 22.12+](https://nodejs.org) and [git](https://git-scm.com/downloads).

```bash
npx -y github:HuNtErJ1324/astro-drafts-editor demo
```

It makes `astro-drafts-editor-demo/`, a made-up blog with three drafts, and opens the editor in your browser at <http://localhost:4321/edit/>. Ctrl+C stops it; run the same command again to pick up where you left off.

## Learn more

- [Add it to your site](docs/install.md): install, render drafts, security, troubleshooting.
- [Options](docs/options.md): every option, snippets, publishing, theme, Astro's blog template.
- [Features](docs/features.md): everything the editor does, and its keys.
- [The demo](demo/README.md): what it sets up, its flags, and the files to copy.
- [Development](docs/development.md): how it works, running from a clone, tests.

## License

[MIT](LICENSE)
