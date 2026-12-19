import { getCollection } from 'astro:content';

export async function getPosts() {
  return (await getCollection('posts')).sort((a, b) =>
    b.data.date.getTime() - a.data.date.getTime() || (a.data.order ?? 0) - (b.data.order ?? 0)
  );
}

export function publishedDate(date: Date) {
  return date.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\.$/, '');
}

export const categories = [
  { name: '전체', slug: undefined, path: '/posts/' },
  { name: '기술', slug: 'tech', path: '/posts/tech/' },
  { name: '일상', slug: 'daily', path: '/posts/daily/' },
] as const;
