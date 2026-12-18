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

// Loaded under `astro dev` only: the drafts editor defines SHOW_DRAFTS as
// 'true' there and 'false' for every other command, so a build never sees them
const drafts = defineCollection({
	loader: import.meta.env.SHOW_DRAFTS === 'true'
		? glob({ pattern: '**/*.{md,mdx}', base: './drafts' })
		: () => [],
	schema
});

export const collections = { blog, drafts };
