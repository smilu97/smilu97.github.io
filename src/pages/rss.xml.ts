import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getPosts } from '../posts';

export async function GET({ site }: APIContext) {
  const posts = await getPosts();
  return rss({
    title: '김영진 블로그',
    description: '김영진의 APM(애플리케이션 성능 모니터링)과 오프라인 서비스 개발, 일상 이야기',
    site: site!,
    customData: '<language>ko</language>',
    items: posts.map(({ id, data }) => ({
      title: data.title,
      description: data.description,
      pubDate: data.date,
      categories: [data.category],
      link: `/posts/${id}/`,
    })),
  });
}
