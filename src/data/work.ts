import type { PostEntry } from '../seo';

export const WORK_SLUGS = ['bluefrog', 'naver'] as const;
export type WorkSlug = (typeof WORK_SLUGS)[number];

export interface WorkMeta {
  slug: WorkSlug;
  period: string;
  title: string;
  description: string;
}

export const WORK_ENTRIES: readonly WorkMeta[] = [
  {
    slug: 'bluefrog',
    period: '2024.05 — 현재',
    title: 'Bluefrog 제품팀 관련 글',
    description:
      '오프라인 매장·로컬 서비스의 백엔드, 앱, 관리자 도구, 인프라를 개발하고 운영하며 다룬 성능 측정, 동시성·정합성, 도메인 설계 글들입니다.',
  },
  {
    slug: 'naver',
    period: '2021.12 — 2024.05',
    title: 'NAVER Cloud Native Platform 관련 글',
    description:
      '오픈소스 APM(애플리케이션 성능 모니터링)을 개발하고 운영하며 다룬 gRPC, Flink, JVM 모듈, 실시간 통신 아키텍처 글들입니다.',
  },
] as const;

export const WORK_BY_SLUG: Record<WorkSlug, WorkMeta> = Object.fromEntries(
  WORK_ENTRIES.map((entry) => [entry.slug, entry]),
) as Record<WorkSlug, WorkMeta>;

// Fallback mapping for Tistory-migrated posts so the 8 original files stay untouched.
export const LEGACY_WORK_BY_POST_ID: Partial<Record<string, WorkSlug>> = {
  'classpath-index': 'naver',
  'java9-service-loader': 'naver',
  'pinpoint-setup': 'naver',
};

export function resolvePostWork(
  post: Pick<PostEntry, 'id'> & { data: { work?: WorkSlug } },
): WorkSlug | undefined {
  return post.data.work ?? LEGACY_WORK_BY_POST_ID[post.id];
}

export function getPostsByWork(work: WorkSlug, posts: PostEntry[]): PostEntry[] {
  return posts.filter((post) => resolvePostWork(post) === work);
}
