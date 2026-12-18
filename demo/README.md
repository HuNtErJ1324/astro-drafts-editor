# astro-drafts-editor demo

A small made-up Astro blog wired up for [astro-drafts-editor](https://github.com/HuNtErJ1324/astro-drafts-editor). It has one published post and three drafts, one of them with a deliberate problem.

```bash
npx -y github:HuNtErJ1324/astro-drafts-editor demo   # anywhere
npm run demo                                        # in a clone of the repo
```

Either one starts `astro dev` and opens the editor at `/edit/`. The editor writes to `drafts/`, and **publish** moves a draft into `src/content/blog/`.

The npx demo installs the editor from `vendor/astro-drafts-editor/`, a copy of the package npx ran. Your own site installs it from GitHub instead (see [Install](https://github.com/HuNtErJ1324/astro-drafts-editor#install)).

The demo stays below Astro 7.5, which can't render a new MDX draft until `astro dev` restarts (see [Troubleshooting](https://github.com/HuNtErJ1324/astro-drafts-editor#troubleshooting)). So it also turns off Astro's update check, in `.astro/settings.json`, which would otherwise suggest upgrading to 7.5. `npx astro preferences enable checkUpdates` turns the check back on.

These are the files to copy into your own site:

| File | What it does |
|---|---|
| `astro.config.mjs` | `draftsEditor()` before `mdx()`, with the options a site is most likely to set: required front matter keys, the template for **+ new**, a `publish` hook that takes out a draft's `todo:` line, a theme, and insert-menu snippets. Also the `unified()` Markdown processor that scroll sync needs, and Vite's CORS turned off so only the editor's own page can use its API |
| `tsconfig.json` | The `@/` alias the editor writes component imports with |
| `src/content.config.ts` | A `drafts` collection that only loads under `astro dev` |
| `src/pages/blog/[...slug].astro` | The page that renders posts and, under `astro dev`, drafts |
| `src/components/Callout.astro` | A component for the insert menu |
| `src/styles/drafts-editor.css` | The editor theme the `css` option loads: Rosé Pine Moon, to match the blog's dark mode |

A build (`npm run build` in the npx demo) leaves the drafts out: `dist/` gets only the published post.
