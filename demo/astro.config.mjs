// @ts-check
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { unified } from '@astrojs/markdown-remark';
// In your own site: import draftsEditor from 'astro-drafts-editor';
import draftsEditor from '../integration.mjs';

export default defineConfig({
	integrations: [
		// Before mdx(), so its dev-only remark plugin reaches MDX too
		draftsEditor({
			// Insert-menu items for src/components/Callout.astro
			snippets: [
				{ group: 'Callouts', label: 'Note', imports: ['Callout'], template: '<Callout>\n${Text}\n</Callout>', block: true },
				{ group: 'Callouts', label: 'Tip', imports: ['Callout'], template: '<Callout type="tip">\n${Text}\n</Callout>', block: true },
				{ group: 'Callouts', label: 'Warning', imports: ['Callout'], template: '<Callout type="warning">\n${Text}\n</Callout>', block: true }
			]
		}),
		mdx()
	],
	markdown: {
		// The remark/rehype processor rather than Astro 7's default (Sätteri),
		// so the editor can map the preview back to source lines
		processor: unified()
	}
});
