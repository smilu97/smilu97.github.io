import type { APIRoute } from 'astro';
import { AUTHOR_EMAIL, CONTACT_LINKS } from '../data/contact';
import { WORK_ENTRIES } from '../data/work';
import { getPosts } from '../posts';
import {
  LLMS_SECTIONS,
  SITE_URL,
  classifyLlmsSection,
  postMarkdownUrl,
  postUrl,
  type PostEntry,
} from '../seo';

export const GET: APIRoute = async () => {
  const techPosts = (await getPosts()).filter(({ data }) => data.category !== '일상');
  const grouped = new Map<string, PostEntry[]>(
    LLMS_SECTIONS.map((section) => [section.id, []]),
  );

  for (const post of techPosts) {
    const sectionId = classifyLlmsSection(post);
    grouped.get(sectionId)!.push(post);
  }

  const contactLines = CONTACT_LINKS.map(
    (link) => `- ${link.label}: ${link.id === 'email' ? AUTHOR_EMAIL : link.href}`,
  );

  const lines: string[] = [
    '# 김영진 기술 블로그 (smilu97)',
    '',
    '> NAVER Pinpoint APM 및 오프라인 서비스 백엔드·인프라 개발자 김영진(github.com/smilu97)의 실전 엔지니어링 기록입니다.',
    '',
    `- 사이트: ${SITE_URL}/`,
    ...contactLines,
    `- RSS: ${SITE_URL}/rss.xml`,
    `- Sitemap: ${SITE_URL}/sitemap-index.xml`,
    '',
    '## 경력별 아카이브',
    '',
    ...WORK_ENTRIES.map(
      (work) =>
        `- [${work.title}](${SITE_URL}/work/${work.slug}/) (${work.period}): ${work.description}`,
    ),
    '',
  ];

  for (const section of LLMS_SECTIONS) {
    const items = grouped.get(section.id) ?? [];
    if (items.length === 0) continue;
    lines.push(`## ${section.heading}`, '');
    for (const post of items) {
      lines.push(
        `- [${post.data.title}](${postMarkdownUrl(post.id)}): ${post.data.description} (HTML: ${postUrl(post.id)})`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## 전체 원문 합본',
    '',
    `- [전체 기술 글 마크다운 합본 (llms-full.txt)](${SITE_URL}/llms-full.txt): 모든 기술 글(${techPosts.length}편)의 메타데이터와 순수 마크다운 본문을 하나의 텍스트로 제공합니다.`,
    '',
  );

  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
};
