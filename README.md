# astro-drafts-editor

A browser editor for an Astro site's Markdown and MDX drafts. The source is on the left, and the right side shows the page your site actually renders for that draft: your layout, your components, your CSS. It saves to the file as you type and only runs under `astro dev`.

![The editor: CodeMirror source on the left, the rendered post on the right](docs/screenshot.png)

I built it for [my own site](https://justin-chae.org) and use it to write every post there.

## Try it in one command

```bash
npx -y github:HuNtErJ1324/astro-drafts-editor demo
```

This makes `astro-drafts-editor-demo/`, a small made-up Astro blog with three drafts, installs it with a copy of the editor in its `vendor/` folder, and starts `astro dev` with the editor open at `/edit/`. One draft has a deliberate problem: the editor flags it, and its preview is Astro's error overlay, with the same error in the terminal. It needs git, which npx uses to fetch the package from GitHub, and Node 22.12+ (22.23.4+ avoids npm's `EBADENGINE` warnings). It installs the newest Astro your Node supports below 7.5, which has a [bug with new MDX files](#troubleshooting). The first run takes a minute or two while npm installs Astro. Ctrl+C stops it; run the same command again to pick up where you left off, which takes seconds, or add `--reset` to start over. `--port <n>` picks the port, and `--help` lists the rest.

From a clone of this repo, `npm install && npm run demo` runs the same demo against your working tree.

## What it does

- **Live preview of the real page.** It renders your own route for the draft (say `/blog/<slug>/`). Two iframes take turns, so each new render swaps in at the same scroll position with no flash.
- **Scroll sync both ways.** Double-click anything in the preview to jump to its source line.
- **Autosave to disk.** No save button. If the file changes on disk while you have unsaved edits (another editor, `git pull`, an agent), it asks which version to keep instead of overwriting.
- **Publish.** A button moves the draft into your published folder (`src/content/blog/` by default) with its date set to today, once it has no problems, and tells you what to commit. Deploying stays yours.
- **Problems inline.** It flags broken YAML front matter, missing required keys, MDX syntax errors, and components used without an import. When Astro can't compile a draft, its error shows over the preview with a button to jump to the line. An error partway through rendering, like a component that throws or was never imported, shows up in the preview as Astro's own error overlay or a page that stops short. (Vite also keeps an error from a render no page was open for, such as one you fetched with `curl`, and shows it over the next page that connects. If that overlay turns up over a draft that renders fine, reload the editor.)
- **Vim keys** (on by default, `:w` saves), or plain keys with the checkbox off.
- **Writing helpers.** Bold/italic/code/link shortcuts, footnotes (`Ctrl+Shift+F` adds `[^n]` and its definition at the end), paste or drop an image to save it under `public/`, an insert menu for your own components and snippets, autocomplete for `<Component` names and `[^footnote]` labels, and the import line added for you.
- Word count and reading time, source/split/preview layouts, and a draggable divider.

## Install

Requires Astro 7, `@astrojs/mdx` for `.mdx` drafts, and Node 22.12+ (22.23.4+ gets the newest Astro and avoids npm's `EBADENGINE` warnings). On the newest Astro, 7.5, `astro dev` has to be restarted before it can render a new `.mdx` draft: see [Troubleshooting](#troubleshooting). The [demo site](demo/) is a complete working setup to copy from.

```bash
npm install -D github:HuNtErJ1324/astro-drafts-editor @astrojs/markdown-remark
mkdir drafts
```

npm fetches the package from GitHub with git, so git has to be installed. `@astrojs/markdown-remark` is Astro's remark-based Markdown processor: the editor needs it, the config below imports it, and Astro 7 no longer installs it by default.

```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { unified } from '@astrojs/markdown-remark';
import draftsEditor from 'astro-drafts-editor';

export default defineConfig({
	// Before mdx(), so its dev-only remark plugin reaches MDX too
	integrations: [draftsEditor(), mdx()],
	markdown: {
		// The remark/rehype processor, for exact scroll sync (Astro 7
		// defaults to Sätteri, which the editor can only sync roughly)
		processor: unified()
	}
});
```

Then [make your site render drafts](#your-site-has-to-render-drafts), restart `npm run dev` (Astro's automatic restart after a config change doesn't always bring the editor back), and open <http://localhost:4321/edit/>. If 4321 is taken, Astro picks the next free port, and the `Drafts editor` line in its log has the URL.

The editor writes component imports with an `@/` alias (`import Chart from '@/components/Chart.astro'`), so they still work after a draft moves from `drafts/` into `src/content/`. Astro reads aliases from `tsconfig.json`:

```json
{
	"extends": "astro/tsconfigs/strict",
	"compilerOptions": {
		"paths": { "@/*": ["./src/*"] }
	}
}
```

Or set `componentImport` to the path style you use.

## Your site has to render drafts

The editor shows whatever page your site renders at `preview` (`/blog/[slug]/` by default), so your site needs to render drafts there under `astro dev`, and nowhere in a build. The integration defines `import.meta.env.SHOW_DRAFTS` for this: `'true'` under `astro dev`, `'false'` for every other command.

Don't gate drafts on `import.meta.env.DEV`. It only means `NODE_ENV !== 'production'`, so `NODE_ENV=development astro build` would publish every draft.

A minimal setup with drafts in a `drafts/` folder:

```ts
// src/content.config.ts
import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const schema = z.object({
	title: z.string(),
	description: z.string().optional(),
	date: z.coerce.date()
});

const blog = defineCollection({
	loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/blog' }),
	schema
});

// Loaded under `astro dev` only
const drafts = defineCollection({
	loader: import.meta.env.SHOW_DRAFTS === 'true'
		? glob({ pattern: '**/*.{md,mdx}', base: './drafts' })
		: () => [],
	schema
});

export const collections = { blog, drafts };
```

```astro
---
// src/pages/blog/[...slug].astro
import { getCollection, render } from 'astro:content';

export async function getStaticPaths() {
	// drafts is empty outside astro dev
	const entries = [...(await getCollection('blog')), ...(await getCollection('drafts'))];
	return entries.map((entry) => ({ params: { slug: entry.id }, props: { entry } }));
}

const { entry } = Astro.props;
const { Content } = await render(entry);
---
<h1>{entry.data.title}</h1>
<Content />
```

Keep drafts out of anything else a build generates too: listings, feeds, the sitemap. A build logs that the `drafts` collection is empty; that's expected.

Scroll sync and jump-to-source map preview elements to source lines with a remark plugin the integration adds to `markdown.processor: unified({ remarkPlugins: [...] })`. With another Markdown processor the editor still works, but only syncs scrolling roughly, and the dev log says so.

## Options

```js
draftsEditor({
	base: '/edit/',
	drafts: 'drafts',
	preview: '/blog/[slug]/',
	published: ['src/content/blog'],
	components: 'src/components',
	componentImport: '@/components/[name].astro',
	assets: 'public/assets/blog/[slug]',
	required: ['title'],
	template: ({ title, slug, date, format }) => `---\ntitle: ${JSON.stringify(title)}\ndate: ${date}\n---\n\n`,
	publish: ({ source, slug, ext, date }) => source,
	snippets: [],
	css: []
});
```

| Option | Default | |
|---|---|---|
| `base` | `'/edit/'` | Where the editor is served. |
| `drafts` | `'drafts'` | The folder of `.md` and `.mdx` drafts, relative to the project root. |
| `preview` | `'/blog/[slug]/'` | The page that renders a draft under `astro dev`. Also the "open ↗" link. |
| `published` | `['src/content/blog']` | Folders whose file names a new draft can't reuse. |
| `components` | `'src/components'` | `.astro` components offered in the insert menu and autocomplete. `false` turns this off. |
| `componentImport` | `'@/components/[name].astro'` | The import path the editor writes for a component. |
| `assets` | `'public/assets/blog/[slug]'` | Where pasted and dropped images are saved. Must be inside `public/`. `false` turns uploads off. |
| `required` | `['title']` | Front matter keys a draft must have. |
| `template` | title, description, date | `({ title, slug, date, format }) => string`: the text of a draft made with "+ new". `date` is today as `YYYY-MM-DD`, `format` is `'md'` or `'mdx'`. |
| `publish` | sets the date | `({ source, slug, ext, date }) => string` or `{ source, notes }`: what the publish button does to a draft's text after its `date:` is set to today (`date`); `notes` are lines the editor shows afterwards. `false` removes the button. See [Publishing](#publishing). |
| `snippets` | `[]` | Extra insert-menu items (below). |
| `css` | `[]` | Stylesheet paths loaded after the editor's own, for fonts or a theme. |

### Snippets

Each item is `{ group, label, template, imports?, block? }`. `template` uses `${field}` placeholders that Tab moves between (`${}` is an empty stop). `imports` lists components the snippet needs; the editor adds their import lines and only offers the item in `.mdx` drafts. `block: true` puts blank lines around it.

```js
snippets: [
	{ group: 'Callouts', label: 'Note', template: ':::note\n${}\n:::', block: true },
	{ group: 'Figures', label: 'Chart', imports: ['Chart'], template: '<Chart title="${Title}" data={${[]}} />', block: true }
]
```

Components in `components` that no snippet covers show up under "Other components" as `<Name />`.

### Publishing

The **publish** button moves the open draft into the first `published` folder, sets its `date:` to today (a checkbox keeps it), and leaves committing and pushing to you. It refuses while the draft has problems, or when a published post already owns the slug. The banner afterwards names the file, the images under `assets` to commit with it, and any relative imports, which moved with the file.

`publish` can rewrite the text on the way, for front matter only drafts carry, and add lines to that banner:

```js
publish: ({ source }) => ({
	source: source.replace(/^share:.*\n/m, ''),
	notes: ['Its share link stops working on the next deploy.']
})
```

The demo's [`astro.config.mjs`](demo/astro.config.mjs) has a working one, which takes a `todo:` line out of the front matter.

### Theme

The editor is dark ([Rosé Pine](https://rosepinetheme.com)) with the system monospace font. To change either, pass a stylesheet in `css` that sets the tokens in `editor.css`:

```css
@font-face {
	font-family: 'My Mono';
	src: url('/fonts/my-mono.woff2') format('woff2');
}

:root {
	--font-body: 'My Mono', ui-monospace, monospace;
	--font-display: 'My Mono', ui-monospace, monospace;
	--rose: #f5a97f;
}
```

The demo's [`src/styles/drafts-editor.css`](demo/src/styles/drafts-editor.css) switches the editor to Rosé Pine Moon this way.

### Astro's blog template

A site made with `npm create astro@latest -- --template blog` dates its posts with `pubDate:` rather than `date:`, needs a `description`, and keeps layout parts (`Header`, `Footer`, ...) in `src/components/`, which would fill the insert menu. Give its `drafts` collection the same schema as `blog`, and the editor these options:

```js
draftsEditor({
	required: ['title', 'description', 'pubDate'],
	template: ({ title, date }) => `---\ntitle: ${JSON.stringify(title)}\ndescription: ""\npubDate: ${date}\n---\n\n`,
	// The publish button only dates a date: line
	publish: ({ source, date }) => ({
		source: source.replace(/^pubDate:.*$/m, `pubDate: ${date}`),
		notes: [`Set its pubDate to ${date}.`]
	}),
	// Or a folder of components meant for posts
	components: false
})
```

The publish banner then also says the draft has no `date:` line, and **keep its date** doesn't keep `pubDate`.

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

## Security

The editor reads and writes files in your project, so it only exists on the dev server and the integration does nothing in a build. Write requests need a custom header, which a page from another origin can only send after a CORS preflight. Vite answers preflights only from local pages (`localhost` and `*.localhost`, `127.0.0.1`, `[::1]`, any port), so websites can't use the editor's API, but a page served by another dev server on your machine can read and write your drafts. To shut those out too, turn CORS off on the dev server as the demo does, unless something else you run needs it:

```js
// astro.config.mjs
export default defineConfig({
	vite: { server: { cors: false } }
});
```

Uploads only accept images and only land in the `assets` folder. Anyone who can reach your dev server can edit your drafts, so be careful with `astro dev --host`, which opens it to your network.

## Troubleshooting

- **A new `.mdx` draft's preview fails with a 500 `UnknownContentCollectionError`.** Astro 7.5 (7.5.0 to at least 7.5.2) can't render an MDX file added while `astro dev` runs until you restart it, with or without this editor. `.md` drafts and MDX files that existed at startup are fine. Restart `npm run dev` after **+ new**, or use Astro 7.4 until a fixed release. The demo stays below 7.5 for this reason, and turns off Astro's update check so `astro dev` doesn't suggest upgrading to it.

## How it works

`integration.mjs` adds middleware to the dev server. `/edit/` serves `editor.html` with the client config, and `/edit/api/` lists, reads, saves, creates and publishes drafts and saves images. `/edit/preview/<slug>/` fetches your `preview` page and strips the Vite client and dev toolbar from it, so that the editor, not Astro's full-page reloads, decides when the preview reloads. A stylesheet your layout imports still loads the Vite client under `astro dev` (for CSS hot updates), so with one the preview can also reload itself, after a save or on the first page load after a cold start, and show Astro's error overlay. The editor sets a reloaded preview up again, so double-click and scroll sync keep working. The integration taps Astro's reload and error messages to the browser and forwards them to the editor as server-sent events, and it watches the drafts folder for outside edits.

`client.js` is the editor, built on [CodeMirror 6](https://codemirror.net) and [codemirror-vim](https://github.com/replit/codemirror-vim). Vite bundles it on the fly. MDX problems come from `@mdx-js/mdx` with GFM and your own remark plugins, and front matter from Astro's own parser, so the editor reads files the way your build does.

## Development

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

## License

MIT
