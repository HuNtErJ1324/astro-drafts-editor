// @ts-check
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { unified } from '@astrojs/markdown-remark';
// In your own site: import draftsEditor from 'astro-drafts-editor';
import draftsEditor from '../integration.mjs';

// Drafts here can carry a `todo:` line of notes to self in their front
// matter. Publishing takes it out, and the editor says so afterwards.
/** @param {{ source: string }} draft */
function dropTodo({ source }) {
	const frontMatter = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---/.exec(source)?.[0] ?? '';
	const todo = /^todo:.*\r?\n/m;
	if (!todo.test(frontMatter)) return source;
	return {
		source: frontMatter.replace(todo, '') + source.slice(frontMatter.length),
		notes: ['Took out its todo: line, which only drafts carry.']
	};
}

export default defineConfig({
	integrations: [
		// Before mdx(), so its dev-only remark plugin reaches MDX too
		draftsEditor({
			// The keys src/content.config.ts can't do without: the editor flags
			// a draft that lacks one, and publish refuses it
			required: ['title', 'date'],
			// What "+ new" writes
			template: ({ title, date }) => `---\ntitle: ${JSON.stringify(title)}\ndescription: ""\ndate: ${date}\ntodo: "Write it."\n---\n\n`,
			// What publish does to a draft after setting its date to today
			publish: dropTodo,
			// The editor in Rosé Pine Moon, the palette of this blog's dark mode
			css: ['src/styles/drafts-editor.css'],
			// Insert-menu items for src/components/Callout.astro
			snippets: [
				{ group: 'Callouts', label: 'Note', imports: ['Callout'], template: '<Callout>\n${Text}\n</Callout>', block: true },
				{ group: 'Callouts', label: 'Tip', imports: ['Callout'], template: '<Callout type="tip">\n${Text}\n</Callout>', block: true },
				{ group: 'Callouts', label: 'Warning', imports: ['Callout'], template: '<Callout type="warning">\n${Text}\n</Callout>', block: true }
			]
		}),
		mdx()
	],
	vite: {
		// Vite answers CORS preflights from any local page by default
		// (localhost, *.localhost, 127.0.0.1, [::1], any port), so a page from
		// another dev server on this machine could use the editor's API.
		// Without CORS only the editor's own page can.
		server: { cors: false }
	},
	markdown: {
		// The remark/rehype processor rather than Astro 7's default (Sätteri),
		// so the editor can map the preview back to source lines
		processor: unified()
	}
});
