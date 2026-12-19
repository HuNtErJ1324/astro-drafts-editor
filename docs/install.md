# Add it to your site

How to add the editor to your own Astro site, make the site render drafts, keep the editor's API to yourself, and fix the one known problem.

## Install

Requires Astro 7, `@astrojs/mdx` for `.mdx` drafts, and Node 22.12+ (22.23.4+ gets the newest Astro and avoids npm's `EBADENGINE` warnings). On the newest Astro, 7.5, `astro dev` has to be restarted before it can render a new `.mdx` draft: see [Troubleshooting](#troubleshooting). The [demo site](../demo/) is a complete working setup to copy from.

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

Or set `componentImport` to the path style you use (see [Options](options.md)).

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
