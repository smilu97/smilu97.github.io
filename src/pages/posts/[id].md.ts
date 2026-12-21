import { getCollection } from 'astro:content';
import type { APIRoute, GetStaticPaths } from 'astro';
import { isoSeoulDate, postUrl, type PostEntry } from '../../seo';

export const getStaticPaths: GetStaticPaths = async () => {
  const posts = await getCollection('posts');
  return posts.map((post) => ({
    params: { id: post.id },
    props: { post },
  }));
};

export const GET: APIRoute = async ({ props }) => {
  const post = props.post as PostEntry;
  const { title, description, topic, date, category, sourceId } = post.data;
  const body = (post.body ?? '').trim();

  const meta = [
    `# ${title}`,
    '',
    `- 게시일: ${isoSeoulDate(date)}`,
    `- 주제: ${topic}`,
    `- 분류: ${category}`,
    `- 원문 URL: ${postUrl(post.id)}`,
    `- 요약: ${description}`,
  ];

  if (sourceId) {
    meta.push(`- 티스토리 원문: https://smilu97.tistory.com/${sourceId}`);
  }

  const content = [...meta, '', '---', '', body, ''].join('\n');

  return new Response(content, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
    },
  });
};
