const origin = 'https://smilu97.github.io';
export const timeZone = 'Asia/Seoul';
const dayMs = 86_400_000;
const pinned = 'pinpoint-redis-realtime';
const minRecentViews = 5;

export type Post = { id: string; date: Date; category: string };
type Totals = { views: number; engagement: number };
type ReportRow = {
  dimensionValues?: { value?: string }[];
  metricValues?: { value?: string }[];
};
export type Report = {
  rowCount?: number;
  rows?: ReportRow[];
  metadata?: {
    timeZone?: string;
    subjectToThresholding?: boolean;
    dataLossFromOtherRow?: boolean;
    samplingMetadatas?: unknown[];
    dataTruncationReasons?: unknown[];
  };
};

function day(date: Date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone }).format(date);
}

export function dateRanges(now: Date) {
  const today = Date.parse(day(now));
  const ago = (days: number) => new Date(today - days * dayMs).toISOString().slice(0, 10);
  return [
    { startDate: ago(32), endDate: ago(3) },
    { startDate: ago(9), endDate: ago(3) },
    { startDate: ago(16), endDate: ago(10) },
  ];
}

export function postId(path: string) {
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin) return undefined;
    const match = /^\/posts\/([^/]+)(?:\/(?:index\.html)?)?$/.exec(url.pathname);
    return match ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

export function aggregate(report: Report) {
  const rows = report.rows ?? [];
  const meta = report.metadata;
  // shortcut: reject a report over the request limit, paginate if the blog outgrows it.
  if (meta?.timeZone !== timeZone || meta.subjectToThresholding || meta.dataLossFromOtherRow ||
      meta.samplingMetadatas?.length || meta.dataTruncationReasons?.length ||
      rows.length !== (report.rowCount ?? 0)) {
    throw new Error('Incomplete analytics report');
  }
  const totals = new Map<string, Totals>();
  for (const row of rows) {
    const id = postId(row.dimensionValues?.[0]?.value ?? '');
    if (!id) continue;
    const [views, engagement] = [0, 1].map(index => {
      const value = row.metricValues?.[index]?.value;
      return value?.trim() ? Number(value) : NaN;
    });
    if (!Number.isSafeInteger(views) || views < 0 || !Number.isFinite(engagement) || engagement < 0) {
      throw new Error('Invalid analytics metric');
    }
    const previous = totals.get(id) ?? { views: 0, engagement: 0 };
    totals.set(id, { views: previous.views + views, engagement: previous.engagement + engagement });
  }
  return totals;
}

export function selectFeatured(posts: Post[], reports: Report[], endDate: string, current: string[]) {
  if (reports.length !== 3) throw new Error('Missing analytics report');
  const [month, week, priorWeek] = reports.map(aggregate);
  const candidates = posts.flatMap(({ id, date, category }) => {
    const total = month.get(id);
    const recent = week.get(id)?.views ?? 0;
    const prior = priorWeek.get(id)?.views ?? 0;
    const age = (Date.parse(endDate) - Date.parse(day(date))) / dayMs;
    if (id === pinned || category !== '기술' || age < 0 || !total || total.views < 10) return [];
    if (recent + prior > total.views) throw new Error('Inconsistent analytics counts');
    return [{
      id, recent,
      views: total.views,
      engagement: total.engagement / total.views,
      freshness: Math.max(0, 1 - age / 30),
      growth: (recent - prior) / Math.max(prior, minRecentViews),
    }];
  });
  if (candidates.length < 2) return current;

  const max = (metric: 'views' | 'recent' | 'engagement') =>
    Math.max(0, ...candidates.map(post => post[metric])) || 1;
  const maxViews = max('views');
  const maxRecent = max('recent');
  const maxEngagement = max('engagement');
  const ranked = candidates.map(post => ({
    ...post,
    score: Math.round(1e9 * (0.4 * post.views / maxViews + 0.3 * post.recent / maxRecent +
      0.2 * post.engagement / maxEngagement + 0.1 * post.freshness)),
  }));
  const byScore = (a: typeof ranked[number], b: typeof ranked[number]) =>
    b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const [popular, ...rest] = ranked.sort(byScore);
  const [trending] = rest.filter(post => post.recent >= minRecentViews)
    .sort((a, b) => b.growth - a.growth || byScore(a, b));
  return trending ? [pinned, popular.id, trending.id] : current;
}
