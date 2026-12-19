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
    order: z.number().int().positive(),
  }),
});

export const collections = { posts };
