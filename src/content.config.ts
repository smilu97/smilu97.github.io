import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const posts = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/posts' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    topic: z.string(),
    date: z.coerce.date(),
    category: z.enum(['기술', '일상']).default('기술'),
    work: z.enum(['bluefrog', 'naver']).optional(),
    order: z.number().int().positive().optional(),
    sourceId: z.number().int().positive().optional(),
  }),
});

export const collections = { posts };
