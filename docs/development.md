# Development

How to run and test the editor from a clone of this repo, and how it works inside.

From a clone of this repo, `npm install && npm run demo` runs the same demo as the [quick start](../README.md#quick-start) against your working tree.

```bash
npm install
npm run demo              # the demo site, run from .demo/ (a scratch copy of demo/)
npm run demo -- --reset   # the same, from a fresh copy
npm test                  # the API on a temporary site, the CLI, the demo under astro dev and astro build,
                          # and the editor page in a browser
npm run test:npx          # npm pack, then the npx demo from the tarball (slow; installs from npm)
```

`npm run demo` loads the editor straight from the working tree: reload the page for changes to `client.js`, `editor.html` and `editor.css`, and restart it for changes to `integration.mjs`. The npx demo copies the editor files from the package npx fetched into the demo's `vendor/astro-drafts-editor/` and installs them from there, so the demo always runs that editor, with no release tag to keep in step. Running it again updates the copy and keeps the demo's drafts. To try a local build the same way, `npm pack`, then `npx -y ./astro-drafts-editor-<version>.tgz demo`.

The browser test drives the editor page in headless Chrome or Edge through [Playwright](https://playwright.dev). Without either it's skipped, or set `CHROME_PATH` to another Chromium.

## How it works

`integration.mjs` adds middleware to the dev server. `/edit/` serves `editor.html` with the client config, and `/edit/api/` lists, reads, saves, creates and publishes drafts and saves images. `/edit/preview/<slug>/` fetches your `preview` page and strips the Vite client and dev toolbar from it, so that the editor, not Astro's full-page reloads, decides when the preview reloads. A stylesheet your layout imports still loads the Vite client under `astro dev` (for CSS hot updates), so with one the preview can also reload itself, after a save or on the first page load after a cold start, and show Astro's error overlay. The editor sets a reloaded preview up again, so double-click and scroll sync keep working. The integration taps Astro's reload and error messages to the browser and forwards them to the editor as server-sent events, and it watches the drafts folder for outside edits.

`client.js` is the editor, built on [CodeMirror 6](https://codemirror.net) and [codemirror-vim](https://github.com/replit/codemirror-vim). Vite bundles it on the fly. MDX problems come from `@mdx-js/mdx` with GFM and your own remark plugins, and front matter from Astro's own parser, so the editor reads files the way your build does.
