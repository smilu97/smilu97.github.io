import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregate, dateRanges, postId, selectFeatured, type Report } from '../scripts/featured-ranking.ts';

function report(...entries: [string, number, number][]): Report {
  return {
    metadata: { timeZone: 'Asia/Seoul' },
    rowCount: entries.length,
    rows: entries.map(([value, views, engagement]) => ({
      dimensionValues: [{ value }],
      metricValues: [{ value: String(views) }, { value: String(engagement) }],
    })),
  };
}

const current = ['pinpoint-redis-realtime', 'pinpoint-grpc-memory', 'coupon-redemption'];
const posts = ['popular', 'fast', 'slow', 'tiny', 'daily', 'future', current[0]].map(id => ({
  id,
  date: new Date(id === 'future' ? '2026-12-18' : '2026-11-10'),
  category: id === 'daily' ? '일상' : '기술',
}));

test('completed day windows use Seoul dates across months', () => {
  assert.deepEqual(dateRanges(new Date('2026-12-18T18:17:00Z')), [
    { startDate: '2026-11-17', endDate: '2026-12-16' },
    { startDate: '2026-12-10', endDate: '2026-12-16' },
    { startDate: '2026-12-03', endDate: '2026-12-09' },
  ]);
});

test('canonical and alternate URLs aggregate without admitting an external URL', () => {
  assert.equal(postId('https://example.com/posts/popular/'), undefined);
  assert.equal(postId('/posts/%QQ/'), undefined);
  assert.deepEqual([...aggregate(report(
    ['/posts/popular', 10, 90],
    ['/posts/%70opular/?utm_source=example#x', 5, 40],
    ['/posts/popular/index.html', 2, 20],
    ['/posts/tech/', 1, 1],
  ))], [
    ['popular', { views: 17, engagement: 150 }],
    ['tech', { views: 1, engagement: 1 }],
  ]);
});

test('highest weighted score and strongest eligible growth fill distinct slots', () => {
  const month = report(
    ['/posts/popular/', 120, 6000], ['/posts/fast/', 45, 1200], ['/posts/slow/', 85, 4200],
    ['/posts/tiny/', 9, 900000], ['/posts/daily/', 500, 26000], ['/posts/future/', 500, 26000],
    [`/posts/${current[0]}/`, 1000, 20000],
  );
  const recent = report(
    ['/posts/popular/', 50, 2500], ['/posts/fast/', 25, 700], ['/posts/slow/', 30, 1500],
    ['/posts/tiny/', 9, 900000],
  );
  const prior = report(['/posts/popular/', 40, 2000], ['/posts/slow/', 22, 1100]);
  const results = [current[0], 'popular', 'fast'];
  assert.deepEqual(selectFeatured(posts, [month, recent, prior], '2026-12-16', current), results);
  assert.deepEqual(selectFeatured([...posts].reverse(), [month, recent, prior], '2026-12-16', results), results);
});

test('trend ties use weighted score, then lexical ID for equal scores', () => {
  const week = report(['/posts/fast/', 10, 0], ['/posts/slow/', 10, 0], ['/posts/popular/', 30, 0]);
  const prior = report(['/posts/fast/', 5, 0], ['/posts/slow/', 5, 0]);
  const select = (fastViews: number) => selectFeatured(posts, [
    report(['/posts/fast/', fastViews, 0], ['/posts/slow/', 30, 0], ['/posts/popular/', 90, 0]),
    week, prior,
  ], '2026-12-16', current);
  assert.deepEqual(select(20), [current[0], 'popular', 'slow']);
  assert.deepEqual(select(30), [current[0], 'popular', 'fast']);
});

test('weak or missing activity preserves the selection and incomplete reports fail closed', () => {
  const month = report(['/posts/fast/', 10, 100], ['/posts/slow/', 20, 200]);
  const week = report(['/posts/slow/', 5, 50]);
  assert.equal(selectFeatured(posts, [month, week, report()], '2026-12-16', current), current);
  assert.equal(selectFeatured(posts, [report(), report(), report()], '2026-12-16', current), current);
  assert.throws(() => aggregate({ ...month, rowCount: 3 }), /Incomplete/);
  assert.throws(() => aggregate({ ...month, metadata: { timeZone: 'America/New_York' } }), /Incomplete/);
  assert.throws(() => aggregate({ ...month, metadata: { timeZone: 'Asia/Seoul', subjectToThresholding: true } }), /Incomplete/);
  assert.throws(() => aggregate(report(['/posts/fast/', 10, NaN])), /Invalid/);
});
