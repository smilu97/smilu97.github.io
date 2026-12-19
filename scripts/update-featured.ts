import { readFile, readdir, writeFile } from 'node:fs/promises';
import { JWT } from 'google-auth-library';
import { parse } from 'yaml';
import { dateRanges, selectFeatured, type Report } from './featured-ranking.ts';

const selection = 'src/featured-posts.json';
const directory = 'src/content/posts';

async function update() {
  const property = process.env.GA4_PROPERTY_ID?.trim();
  const credentials = process.env.GA4_SERVICE_ACCOUNT_JSON;
  if (!property || !credentials) {
    console.log('GA4 ranking skipped: configuration missing.');
    return;
  }
  const { type, client_email, private_key } = JSON.parse(credentials);
  if (!/^\d+$/.test(property) || type !== 'service_account' || !client_email || !private_key) {
    throw new Error('Invalid analytics configuration');
  }
  const client = new JWT({
    email: client_email,
    key: private_key,
    scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
  });
  const { token } = await client.getAccessToken();
  if (!token) throw new Error('Missing analytics access token');

  const ranges = dateRanges(new Date());
  const response = await fetch(
    `https://analyticsdata.googleapis.com/v1beta/properties/${property}:batchRunReports`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        requests: ranges.map(range => ({
          dateRanges: [range],
          dimensions: [{ name: 'pagePath' }],
          metrics: [{ name: 'screenPageViews' }, { name: 'userEngagementDuration' }],
          dimensionFilter: {
            filter: { fieldName: 'hostName', stringFilter: { matchType: 'EXACT', value: 'smilu97.github.io' } },
          },
          limit: '10000',
        })),
      }),
    },
  );
  if (!response.ok) throw new Error('Analytics API request failed');
  const { reports }: { reports: Report[] } = await response.json();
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

update().catch(() => {
  // Authentication and API errors can include credentials or reporting data.
  console.error('GA4 ranking failed. Verify credentials, property access, time zone, and report completeness.');
  process.exitCode = 1;
});
