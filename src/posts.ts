import { getCollection } from 'astro:content';

export const TECH_PAGE_SIZE = 8;

export async function getPosts() {
  return (await getCollection('posts')).sort((a, b) =>
    b.data.date.getTime() - a.data.date.getTime() || (a.data.order ?? 0) - (b.data.order ?? 0)
  );
}

export async function getTechPosts() {
  return (await getPosts()).filter(({ data }) => data.category === '기술');
}

export function getTechPageHref(page: number) {
  return page <= 1 ? '/#writing' : `/page/${page}/`;
}

export function getTechCanonicalPageHref(page: number) {
  return page <= 1 ? '/' : `/page/${page}/`;
}

export function paginateTechPosts<T>(posts: T[], page: number, pageSize = TECH_PAGE_SIZE) {
  const totalPosts = posts.length;
  const totalPages = Math.max(1, Math.ceil(totalPosts / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const start = (currentPage - 1) * pageSize;
  const items = posts.slice(start, start + pageSize);

  return {
    items,
    currentPage,
    totalPages,
    totalPosts,
    prevHref: currentPage > 1 ? getTechPageHref(currentPage - 1) : undefined,
    nextHref: currentPage < totalPages ? getTechPageHref(currentPage + 1) : undefined,
    prevCanonicalHref: currentPage > 1 ? getTechCanonicalPageHref(currentPage - 1) : undefined,
    nextCanonicalHref: currentPage < totalPages ? getTechCanonicalPageHref(currentPage + 1) : undefined,
  };
}

export function publishedDate(date: Date) {
  return date.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\.$/, '');
}

export const categories = [
  { name: '전체', slug: undefined, path: '/posts/' },
  { name: '기술', slug: 'tech', path: '/posts/tech/' },
  { name: '일상', slug: 'daily', path: '/posts/daily/' },
] as const;
