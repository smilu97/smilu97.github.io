import type { CollectionEntry } from 'astro:content';
import { AUTHOR_EMAIL_HREF, SOCIAL_SAME_AS } from './data/contact';

export type PostEntry = CollectionEntry<'posts'>;

export const SITE_URL = 'https://smilu97.github.io';
export const SITE_NAME = '김영진 기술 블로그 (smilu97)';
export const SITE_DESCRIPTION =
  '대규모 시스템의 성능 관측(APM·관측성)과 오프라인 서비스 백엔드·인프라를 다루는 소프트웨어 엔지니어 김영진의 기술 블로그와 이력입니다.';
export const AUTHOR_NAME = '김영진';
export const AUTHOR_ALT_NAMES = ['Youngjin Kim', 'smilu97'] as const;
export const AUTHOR_EMAIL = AUTHOR_EMAIL_HREF;
export const AUTHOR_SAME_AS = [
  ...SOCIAL_SAME_AS,
  'https://smilu97.tistory.com',
] as const;
export const AUTHOR_KNOWS_ABOUT = [
  'APM',
  'Application Performance Monitoring',
  'NAVER Pinpoint',
  'OpenTelemetry',
  'Distributed Tracing',
  'Apache Flink',
  'gRPC',
  'Go',
  'Java',
  'Backend Engineering',
] as const;

export const INDEXNOW_KEY = '6de8016d2f8cb1bf342da8c58fc67639';

export function isoSeoulDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

export function postUrl(id: string): string {
  return `${SITE_URL}/posts/${id}/`;
}

export function postMarkdownPath(id: string): string {
  return `/posts/${id}.md`;
}

export function postMarkdownUrl(id: string): string {
  return `${SITE_URL}${postMarkdownPath(id)}`;
}

export function postOgImagePath(id?: string): string {
  return id ? `/og/${id}.png` : '/og/default.png';
}

export function postOgImageUrl(id?: string): string {
  return `${SITE_URL}${postOgImagePath(id)}`;
}

export function splitTopicParts(topic: string): string[] {
  return topic
    .split('·')
    .map((part) => part.trim())
    .filter(Boolean);
}

const KEYWORD_RULES: [RegExp, string][] = [
  [/pinpoint/i, 'NAVER Pinpoint'],
  [/pinpoint|apm/i, 'APM'],
  [/grpc|channelz|netty/i, 'gRPC'],
  [/netty/i, 'Netty'],
  [/redis|pub\/sub/i, 'Redis'],
  [/flink|watermark|taskmanager/i, 'Apache Flink'],
  [/opentelemetry|otel|스팬|트레이스/i, 'OpenTelemetry'],
  [/관측성|계측|트레이스|샘플링/i, '관측성'],
  [/\bgo\b|컨텍스트/i, 'Go'],
  [/java|jvm|openj9|jar|serviceloader|spring/i, 'Java'],
  [/spring/i, 'Spring Boot'],
  [/kotlin/i, 'Kotlin'],
  [/kubernetes|노드 교체/i, 'Kubernetes'],
  [/캐시|cache/i, '캐시'],
  [/동시성|경합|트랜잭션|pcc|occ|멱등/i, '동시성 제어'],
  [/성능|지연|p95|압축|gzip|병목|힙|메모리/i, '성능 최적화'],
  [/오프라인|매장|쿠폰|스탬프|위치|팩트립/i, '오프라인 서비스'],
  [/쿠폰|정산/i, '쿠폰'],
  [/스탬프/i, '스탬프 투어'],
  [/sql|쿼리/i, 'SQL'],
  [/강화학습|random search|sim-to-real/i, '강화학습'],
  [/c\+\+|opengl|테트리스/i, 'C++'],
];

export function extractKeywords(post: PostEntry): string[] {
  const { title, description, topic, category } = post.data;
  const hay = `${topic} ${title} ${description} ${post.id}`;
  const set = new Set<string>(splitTopicParts(topic));
  if (category === '기술') {
    for (const [pattern, tag] of KEYWORD_RULES) {
      if (pattern.test(hay)) set.add(tag);
    }
  }
  return [...set];
}

export const LLMS_SECTIONS = [
  {
    id: 'apm-observability',
    heading: '핵심 기술 글 (APM · 관측성 · 분산 시스템)',
  },
  {
    id: 'backend-performance',
    heading: '백엔드 · 성능 · 데이터 정합성',
  },
  {
    id: 'offline-domain',
    heading: '오프라인 서비스 · 도메인 설계',
  },
  {
    id: 'archive',
    heading: '이전 아카이브',
  },
] as const;

export type LlmsSectionId = (typeof LLMS_SECTIONS)[number]['id'];

export function classifyLlmsSection(post: PostEntry): LlmsSectionId {
  const { topic, sourceId } = post.data;
  const id = post.id;

  if (
    id === 'pinpoint-setup' ||
    id === 'hamtris' ||
    id === 'augmented-random-search' ||
    id === 'sim-to-real' ||
    topic.includes('강화학습') ||
    topic.includes('게임 개발') ||
    topic.includes('개발 환경')
  ) {
    return 'archive';
  }

  if (
    topic.includes('Pinpoint') ||
    topic.includes('OpenTelemetry') ||
    topic.includes('관측성') ||
    topic.includes('Flink')
  ) {
    return 'apm-observability';
  }

  if (
    topic.includes('오프라인 서비스') ||
    topic.includes('제품 설계')
  ) {
    return 'offline-domain';
  }

  if (sourceId && post.data.date.getUTCFullYear() < 2022) {
    return 'archive';
  }

  return 'backend-performance';
}

function tokenize(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [];
  const stop = new Set([
    '정리한다', '살펴봅니다', '어떻게', '이유와', '과정을', '설계를', '방법을',
    '사이의', '에서', '으로', '하는', '있는', '없는', '위한', '통해', '대한',
    '기술', '사례', '구현', '분석', '설계', '원인', '경계를', '방식',
  ]);
  return new Set(matches.filter((token) => !stop.has(token)));
}

export function getRelatedPosts(
  current: PostEntry,
  allPosts: PostEntry[],
  limit = 3,
): PostEntry[] {
  if (current.data.category === '일상') return [];

  const currentParts = new Set(splitTopicParts(current.data.topic));
  const currentKeywords = new Set(extractKeywords(current));
  const currentSection = classifyLlmsSection(current);
  const currentTokens = tokenize(`${current.data.title} ${current.data.description}`);

  const scored = allPosts
    .filter((candidate) => candidate.id !== current.id && candidate.data.category !== '일상')
    .map((candidate) => {
      let score = 0;

      if (candidate.data.topic === current.data.topic) {
        score += 10;
      }

      for (const part of splitTopicParts(candidate.data.topic)) {
        if (currentParts.has(part)) score += 5;
      }

      for (const kw of extractKeywords(candidate)) {
        if (currentKeywords.has(kw)) score += 3;
      }

      if (classifyLlmsSection(candidate) === currentSection) {
        score += 2;
      }

      let tokenHits = 0;
      for (const token of tokenize(`${candidate.data.title} ${candidate.data.description}`)) {
        if (currentTokens.has(token)) {
          tokenHits += 1;
          if (tokenHits >= 4) break;
        }
      }
      score += tokenHits;

      return { candidate, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.candidate.data.date.getTime() - a.candidate.data.date.getTime() ||
        a.candidate.id.localeCompare(b.candidate.id),
    );

  return scored.slice(0, limit).map(({ candidate }) => candidate);
}

export function personJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'Person',
    '@id': `${SITE_URL}/#person`,
    name: AUTHOR_NAME,
    alternateName: [...AUTHOR_ALT_NAMES],
    url: `${SITE_URL}/`,
    email: AUTHOR_EMAIL,
    sameAs: [...AUTHOR_SAME_AS],
    jobTitle: 'Backend & Infrastructure Engineer',
    worksFor: {
      '@type': 'Organization',
      name: 'Bluefrog',
    },
    alumniOf: [
      {
        '@type': 'Organization',
        name: 'NAVER',
      },
      {
        '@type': 'CollegeOrUniversity',
        name: '한양대학교',
      },
      {
        '@type': 'HighSchool',
        name: '서울고등학교',
      },
    ],
    award: [
      '2021 현대모비스 알고리즘 경진대회 5등상 (18~50위)',
      '2020 한양대학교 알고리즘 경진대회 Advanced 부문 3등',
      '2018 네이버 AI Challenge 11등',
      '2017 제5회 K-Hackathon 우수상 (한국컴퓨터정보학회장상)',
      '2016 한양대학교 알고리즘 경진대회 Beginners 부문 1등',
    ],
    knowsAbout: [...AUTHOR_KNOWS_ABOUT],
  };
}

export function websiteJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${SITE_URL}/#website`,
    name: SITE_NAME,
    alternateName: 'smilu97',
    url: `${SITE_URL}/`,
    description: SITE_DESCRIPTION,
    inLanguage: 'ko-KR',
    author: {
      '@id': `${SITE_URL}/#person`,
    },
  };
}

export function articleJsonLd(post: PostEntry) {
  const { title, description, date, topic, category } = post.data;
  const url = postUrl(post.id);
  const image = postOgImageUrl(post.id);
  const keywords = extractKeywords(post);

  return {
    '@context': 'https://schema.org',
    '@type': category === '일상' ? 'BlogPosting' : 'TechArticle',
    headline: title,
    description,
    datePublished: date.toISOString(),
    dateModified: date.toISOString(),
    inLanguage: 'ko-KR',
    url,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': url,
    },
    image,
    articleSection: topic,
    keywords,
    author: {
      '@type': 'Person',
      name: AUTHOR_NAME,
      alternateName: [...AUTHOR_ALT_NAMES],
      url: `${SITE_URL}/`,
      email: AUTHOR_EMAIL,
      sameAs: [...AUTHOR_SAME_AS],
    },
    publisher: {
      '@type': 'Person',
      name: AUTHOR_NAME,
      url: `${SITE_URL}/`,
    },
  };
}

export function breadcrumbJsonLd(post: PostEntry) {
  const isDaily = post.data.category === '일상';
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: '홈',
        item: `${SITE_URL}/`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: isDaily ? '일상' : '기술 글',
        item: isDaily ? `${SITE_URL}/posts/daily/` : `${SITE_URL}/posts/tech/`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: post.data.title,
        item: postUrl(post.id),
      },
    ],
  };
}

export function workBreadcrumbJsonLd(work: { slug: string; title: string }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: '홈',
        item: `${SITE_URL}/`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: '이력',
        item: `${SITE_URL}/#work`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: work.title,
        item: `${SITE_URL}/work/${work.slug}/`,
      },
    ],
  };
}

export function pageBreadcrumbJsonLd(page: number) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: '홈',
        item: `${SITE_URL}/`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: `최신 기술 글 (${page}페이지)`,
        item: `${SITE_URL}/page/${page}/`,
      },
    ],
  };
}

export function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
