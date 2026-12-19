# Options

Everything `draftsEditor()` takes, with recipes for snippets, publishing, the editor's theme, and Astro's blog template.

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

## Snippets

Each item is `{ group, label, template, imports?, block? }`. `template` uses `${field}` placeholders that Tab moves between (`${}` is an empty stop). `imports` lists components the snippet needs; the editor adds their import lines and only offers the item in `.mdx` drafts. `block: true` puts blank lines around it.

```js
snippets: [
	{ group: 'Callouts', label: 'Note', template: ':::note\n${}\n:::', block: true },
	{ group: 'Figures', label: 'Chart', imports: ['Chart'], template: '<Chart title="${Title}" data={${[]}} />', block: true }
]
```

Components in `components` that no snippet covers show up under "Other components" as `<Name />`.

## Publishing

The **publish** button moves the open draft into the first `published` folder, sets its `date:` to today (a checkbox keeps it), and leaves committing and pushing to you. It refuses while the draft has problems, or when a published post already owns the slug. The banner afterwards names the file, the images under `assets` to commit with it, and any relative imports, which moved with the file.

`publish` can rewrite the text on the way, for front matter only drafts carry, and add lines to that banner:

```js
publish: ({ source }) => ({
	source: source.replace(/^share:.*\n/m, ''),
	notes: ['Its share link stops working on the next deploy.']
})
```

The demo's [`astro.config.mjs`](../demo/astro.config.mjs) has a working one, which takes a `todo:` line out of the front matter.

## Theme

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

The demo's [`src/styles/drafts-editor.css`](../demo/src/styles/drafts-editor.css) switches the editor to Rosé Pine Moon this way.

## Astro's blog template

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
