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

CI runs the tests a second time on the newest Astro. Astro 7.5 can't render an `.mdx` file added while `astro dev` runs (see [Troubleshooting](install.md#troubleshooting)), so a browser test that adds a draft uses `.md`, or writes its `.mdx` before the server starts.

CI runs on pull requests and on pushes to `main`. To run the tests on GitHub instead of your machine while you work, push a branch and start a quick run: one job (Linux with Node 24, about 2 minutes) instead of nine.

```bash
git push origin <branch>
gh workflow run ci.yml --ref <branch> -f quick=true   # prints the run's address, which ends in its id
gh run watch <run-id> --exit-status
```

It doesn't replace the full run that a pull request starts. Leave out `-f quick=true` to start a full run by hand.

## How it works

`integration.mjs` adds middleware to the dev server. `/edit/` serves `editor.html` with the client config, and `/edit/api/` lists, reads, saves, creates and publishes drafts and saves images. `/edit/preview/<slug>/` fetches your `preview` page and strips the Vite client and dev toolbar from it, so that the editor, not Astro's full-page reloads, decides when the preview reloads. A stylesheet your layout imports still loads the Vite client under `astro dev` (for CSS hot updates and Astro's error overlay), and that client would reload the visible preview after every save. So each preview page starts with a small script, `/edit/preview.js`, that drops Vite's full-reload messages and lets the rest through. If a preview does reload itself, the editor sets it up again, so double-click and scroll sync keep working. The integration taps Astro's reload and error messages to the browser and forwards them to the editor as server-sent events, and it watches the drafts folder for outside edits.

Astro asks for a reload more than once per save. Each preview page carries an id made from the draft's text, the page's HTML (minus the counters some components put in their element ids) and the changes seen outside the drafts, and the editor sends the id of the one it shows with the next request. If the new render has the same id, the server answers `same` instead of the page, and the editor keeps what it has. Each render gets an iframe of its own: the loads of one that is used again would join the tab's history, and the browser's Back would step through them.

Text that can't reach the disk is copied to the browser's `localStorage`, under `drafts-editor:backup:<site>:<slug>`. `<site>` is an id made from the drafts folder's path, because a browser keeps one storage for every site it has seen at an address like `localhost:4321`. A copy holds the text, the version of the file the edits were made to with its hash, and what a save with no answer sent. When the draft opens again, those tell whether something else has changed the file since, and the text and the older version tell whether the file already has the edits. Earlier versions kept their copies under `backup:<slug>`, with no site or older version in them; the editor still offers those, and asks about every one whose hash isn't the file's.

A draft whose file is gone counts as unsaved, also when nothing was typed since the last save, unless its text turns up under another name. The editor asks the server for that (`/edit/api/drafts/<slug>/find`): a draft or post with exactly this text, or, if nothing was typed since the last save, a post with the draft's slug and body whose front matter differs only as publishing changes it.

`client.js` is the editor, built on [CodeMirror 6](https://codemirror.net) and [codemirror-vim](https://github.com/replit/codemirror-vim). Vite bundles it on the fly. MDX problems come from `@mdx-js/mdx` with GFM and your own remark plugins, and front matter from Astro's own parser, so the editor reads files the way your build does.
