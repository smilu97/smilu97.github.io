import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCollection } from 'astro:content';

export async function GET({ site }: APIContext) {
  const posts = (await getCollection('posts')).sort((a, b) => a.data.order - b.data.order);
  return rss({
    title: '김영진 기술 블로그',
    description: '김영진의 백엔드·플랫폼 엔지니어링 글',
    site: site!,
    customData: '<language>ko</language>',
    items: posts.map(({ id, data }) => ({
      title: data.title,
      description: data.description,
      pubDate: data.date,
      link: `/posts/${id}/`,
    })),
  });
}
