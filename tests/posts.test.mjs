import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(`dist/${path}`, 'utf8');
const links = html => [...html.matchAll(/<h2><a href="(\/posts\/[^"]+)"/g)].map(match => match[1]);

test('the homepage renders the saved selection in order, with Redis first', () => {
  const saved = JSON.parse(readFileSync('src/featured-posts.json', 'utf8'));
  assert.equal(saved[0], 'pinpoint-redis-realtime');
  assert.equal(new Set(saved).size, 3);
  const html = read('index.html');
  const section = html.match(/<section id="writing".*?<\/section>/s)[0];
  const featured = [...section.matchAll(/<h3><a href="(\/posts\/[^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(featured, saved.map(id => `/posts/${id}/`));
  const measurement = process.env.PUBLIC_GA4_MEASUREMENT_ID?.trim();
  assert.equal(html.includes('googletagmanager.com/gtag/js'), /^G-[A-Z0-9]+$/.test(measurement ?? ''));
});

test('the homepage intro focuses on engineering interests and #work renders experience, education, and awards', () => {
  const html = read('index.html');
  const stripTags = (fragment) => fragment.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const introSection = html.match(/<section class="intro"[\s\S]*?<\/section>/)?.[0];
  assert.ok(introSection, 'Homepage missing .intro section');
  const introText = stripTags(introSection);
  for (const product of ['Pinpoint', 'Pactrip', '팩트립', '소속']) {
    assert.ok(!introText.includes(product), `Homepage intro should not foreground "${product}"`);
  }
  assert.ok(introText.includes('APM·관측성'));
  assert.ok(introText.includes('오프라인'));
  assert.ok(introText.includes('소프트웨어 엔지니어입니다.'));
  assert.ok(introText.includes('만드는 데 집중합니다.'));

  const workSection = html.match(/<section id="work"[\s\S]*?<\/section>/)?.[0];
  assert.ok(workSection, 'Homepage missing #work section');
  const workText = stripTags(workSection);
  for (const product of ['Pinpoint', 'Pactrip', '팩트립', '소속']) {
    assert.ok(!workText.includes(product), `#work visible text should not foreground "${product}"`);
  }
  for (const expected of [
    '경력',
    'Bluefrog',
    '2024.05 — 현재',
    '담당합니다.',
    '정비했습니다.',
    'NAVER',
    '2021.12 — 2024.05',
    '담당했습니다.',
    '해결했습니다.',
    '2020.09 — 2021.12',
    '계약직 · Software Engineer',
    '학력',
    '한양대학교',
    '컴퓨터소프트웨어학과',
    '2016.03 — 2022.02',
    '수상 및 활동',
    '현대모비스 알고리즘 경진대회',
    '한양대학교 알고리즘 경진대회',
    '네이버 AI Challenge',
    'K-Hackathon',
    '스마일게이트 개발자 멤버십 9기',
  ]) {
    assert.ok(workText.includes(expected), `#work missing expected text: "${expected}"`);
  }
  assert.ok(
    workText.indexOf('2024.05 — 현재') < workText.indexOf('2021.12 — 2024.05') &&
      workText.indexOf('2021.12 — 2024.05') < workText.indexOf('2020.09 — 2021.12'),
    '#work experience entries should be in reverse chronological order',
  );
});

test('the archive, categories, feed and sitemap cover every post', () => {
  const posts = readdirSync('src/content/posts').filter(name => name.endsWith('.md'))
    .map(name => `/posts/${name.slice(0, -3)}/`);
  const all = links(read('posts/index.html'));
  const tech = links(read('posts/tech/index.html'));
  const daily = links(read('posts/daily/index.html'));
  assert.deepEqual([...all].sort(), posts.sort());
  assert.deepEqual([...tech, ...daily].sort(), posts);
  assert.ok(daily.includes('/posts/guard-ring/'));
  assert.ok(!read('index.html').includes('/posts/guard-ring/'));

  const rss = read('rss.xml');
  const feed = [...rss.matchAll(/<item>.*?<link>(.*?)<\/link>/gs)].map(match => new URL(match[1]).pathname);
  assert.deepEqual(feed, all);
  const dates = [...rss.matchAll(/<pubDate>(.*?)<\/pubDate>/g)].map(match => Date.parse(match[1]));
  assert.equal(dates.length, posts.length);
  assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
  const sitemap = read('sitemap-0.xml');
  for (const url of all) assert.ok(sitemap.includes(`${url}</loc>`), url);
});
