import type { APIRoute } from 'astro';
import { AUTHOR_EMAIL, CONTACT_LINKS } from '../data/contact';
import { getPosts } from '../posts';
import {
  SITE_URL,
  isoSeoulDate,
  postMarkdownUrl,
  postUrl,
} from '../seo';

export const GET: APIRoute = async () => {
  const techPosts = (await getPosts()).filter(({ data }) => data.category !== '일상');
  const contactLines = CONTACT_LINKS.map(
    (link) => `- ${link.label}: ${link.id === 'email' ? AUTHOR_EMAIL : link.href}`,
  );

  const header = [
    '# 김영진 기술 블로그 (smilu97) — 전체 기술 글 원문 합본',
    '',
    '> NAVER Pinpoint APM 및 오프라인 서비스 백엔드·인프라 개발자 김영진(github.com/smilu97)의 전체 기술 글 마크다운 합본입니다.',
    '',
    `- 사이트: ${SITE_URL}/`,
    ...contactLines,
    `- 색인: ${SITE_URL}/llms.txt`,
    `- 수록 글 수: ${techPosts.length}편`,
    '',
  ].join('\n');

  const sections = techPosts.map((post) => {
    const body = (post.body ?? '').trim();
    return [
      '---',
      '',
      `## ${post.data.title}`,
      '',
      `- URL: ${postUrl(post.id)}`,
      `- Markdown: ${postMarkdownUrl(post.id)}`,
      `- 게시일: ${isoSeoulDate(post.data.date)}`,
      `- 주제: ${post.data.topic}`,
      `- 요약: ${post.data.description}`,
      '',
      body,
      '',
    ].join('\n');
  });

  return new Response(`${header}\n${sections.join('\n')}`, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
};
