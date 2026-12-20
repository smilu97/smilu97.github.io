import { readFile, readdir, writeFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { dateRanges, selectFeatured, type Report } from './featured-ranking.ts';

const selection = 'src/featured-posts.json';
const directory = 'src/content/posts';

export async function update(env = process.env, request = fetch) {
  const property = env.GA4_PROPERTY_ID?.trim();
  const clientId = env.GA4_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GA4_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = env.GA4_OAUTH_REFRESH_TOKEN?.trim();
  if (!property || !clientId || !clientSecret || !refreshToken) {
    console.log('GA4 ranking skipped: configuration missing.');
    return;
  }
  if (!/^\d+$/.test(property)) throw new Error('Invalid analytics configuration');
  const tokenResponse = await request('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!tokenResponse.ok) throw new Error('Analytics token refresh failed');
  const { access_token: token } = await tokenResponse.json();
  if (typeof token !== 'string' || !token.trim()) throw new Error('Missing analytics access token');

  const ranges = dateRanges(new Date());
  const reports: Report[] = await Promise.all(ranges.map(async range => {
    const response = await request(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        dateRanges: [range],
        dimensions: [{ name: 'pagePath' }],
        metrics: [{ name: 'screenPageViews' }, { name: 'userEngagementDuration' }],
        dimensionFilter: {
          filter: { fieldName: 'hostName', stringFilter: { matchType: 'EXACT', value: 'smilu97.github.io' } },
        },
        limit: '10000',
      }),
    });
    if (!response.ok) throw new Error('Analytics API request failed');
    return response.json();
  }));
  const posts = await Promise.all((await readdir(directory)).filter(name => name.endsWith('.md')).map(async name => {
    const source = await readFile(`${directory}/${name}`, 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
    if (!frontmatter) throw new Error('Missing post metadata');
    const data = parse(frontmatter[1]);
    const date = new Date(data.date);
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid publication date');
    return { id: String(data.slug || name.slice(0, -3)), date, category: data.category ?? '기술' };
  }));
  const current: string[] = JSON.parse(await readFile(selection, 'utf8'));
  const next = selectFeatured(posts, reports, ranges[0].endDate, current);
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    await writeFile(selection, `${JSON.stringify(next, null, 2)}\n`);
    console.log('Featured selection changed.');
  } else {
    console.log('Featured selection unchanged.');
  }
}

if (import.meta.main) update().catch(() => {
  // Authentication and API errors can include credentials or reporting data.
  console.error('GA4 ranking failed. Verify credentials, property access, time zone, and report completeness.');
  process.exitCode = 1;
});
