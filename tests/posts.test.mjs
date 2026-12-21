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
    '서울고등학교',
    '2013.03 — 2016.02',
    '수상 및 활동',
    '현대모비스 알고리즘 경진대회 5등상 (18~50위)',
    '한양대학교 알고리즘 경진대회',
    '네이버 AI Challenge',
    '제5회 K-Hackathon 우수상 (한국컴퓨터정보학회장상 · See You Again)',
    '스마일게이트 개발자 멤버십 9기',
  ]) {
    assert.ok(workText.includes(expected), `#work missing expected text: "${expected}"`);
  }
  assert.ok(
    workText.indexOf('2024.05 — 현재') < workText.indexOf('2021.12 — 2024.05') &&
      workText.indexOf('2021.12 — 2024.05') < workText.indexOf('2020.09 — 2021.12'),
    '#work experience entries should be in reverse chronological order',
  );
  assert.ok(
    workText.indexOf('2016.03 — 2022.02') < workText.indexOf('2013.03 — 2016.02') &&
      workText.indexOf('한양대학교') < workText.indexOf('서울고등학교'),
    '#work education entries should be in reverse chronological order',
  );

  // Each experience item should have at most one link pointing to its work archive page.
  const experienceGroup = workSection.match(/<div class="work-group">[\s\S]*?<\/div>\s*<div class="work-group">/)?.[0];
  assert.ok(experienceGroup, '#work missing experience work-group');
  const experienceItems = [...experienceGroup.matchAll(/<div class="work-item">[\s\S]*?<\/div>\s*<\/div>/g)].map(
    (m) => m[0],
  );
  assert.equal(experienceItems.length, 3, 'Expected 3 experience items in #work');

  const extractHrefs = (fragment) => [...fragment.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(extractHrefs(experienceItems[0]), ['/work/bluefrog/']);
  assert.ok(stripTags(experienceItems[0]).includes('관련 글 10편 보기'));
  assert.deepEqual(extractHrefs(experienceItems[1]), ['/work/naver/']);
  assert.ok(stripTags(experienceItems[1]).includes('관련 글 9편 보기'));
  assert.deepEqual(extractHrefs(experienceItems[2]), []);

  for (const oldHref of [
    '/posts/coupon-redemption/',
    '/posts/pinpoint-grpc-memory/',
    '/posts/pinpoint-redis-realtime/',
    'https://github.com/pinpoint-apm/pinpoint/pull/10209',
  ]) {
    assert.ok(!workSection.includes(oldHref), `#work should not contain scattered link ${oldHref}`);
  }

  // Verified external links on the 4 approved award items only.
  const awardItems = [...workSection.matchAll(/<li class="award-item">[\s\S]*?<\/li>/g)].map((m) => m[0]);
  assert.equal(awardItems.length, 6, 'Expected 6 award items in #work');
  const extractAnchors = (fragment) =>
    [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
      href: (m[1].match(/\bhref="([^"]+)"/)?.[1] ?? null)?.replace(/&amp;/g, '&') ?? null,
      target: m[1].match(/\btarget="([^"]+)"/)?.[1] ?? null,
      rel: m[1].match(/\brel="([^"]+)"/)?.[1] ?? null,
      text: stripTags(m[2]),
    }));

  assert.deepEqual(extractAnchors(awardItems[0]), [
    {
      href: 'https://www.etnews.com/20210916000187',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '대회 기사 ↗',
    },
  ]);
  assert.deepEqual(extractAnchors(awardItems[1]), []);
  assert.deepEqual(extractAnchors(awardItems[2]), [
    {
      href: 'https://github.com/socc-io/bknet',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '솔루션 저장소 ↗',
    },
  ]);
  assert.deepEqual(extractAnchors(awardItems[3]), [
    {
      href: 'https://swkorea.org/?page_id=838&nType=UFFscUh5dURZeXIzR3ZoQWxZYnd4eEdhMk9zTHlDTWhQV1NHb1BEd3lyME5NNldvUTRVTHdDRWdNVlk1Nm1id2VqVXBpSjJ1TlJoNDRHbExZSUt6d1RadHFHcm5uT1NUdDFPa004QmNjckJZYnk3SDlPOVRWTEJRS3lzZEZBdXc=',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '결과 보고 ↗',
    },
    {
      href: 'https://swkorea.org/wp-content/uploads/2017/09/k%ED%95%B4%EC%BB%A4%ED%86%A4%ED%95%B8%EB%93%9C%EB%B6%81-1.pdf',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '결선 핸드북 ↗',
    },
  ]);
  assert.deepEqual(extractAnchors(awardItems[4]), [
    {
      href: 'https://www.futurelab.center/front/program/program-view/179',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '퓨처랩 프로젝트 ↗',
    },
    {
      href: 'https://github.com/socc-io/Hawki',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Hawki 저장소 ↗',
    },
  ]);
  assert.deepEqual(extractAnchors(awardItems[5]), []);
});

test('work archive pages render only posts belonging to each experience period', () => {
  const stripTags = (fragment) => fragment.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const expectedBluefrog = [
    '/posts/sql-logging-observer-effect/',
    '/posts/cache-invalidation-race/',
    '/posts/shared-room-allocation/',
    '/posts/otel-sql-sampling/',
    '/posts/response-compression-latency/',
    '/posts/spring-to-go/',
    '/posts/gps-store-visit/',
    '/posts/late-stamp-visits/',
    '/posts/coupon-support-tracing/',
    '/posts/coupon-redemption/',
  ];
  const expectedNaver = [
    '/posts/pinpoint-grpc-channelz/',
    '/posts/pinpoint-grpc-memory/',
    '/posts/pinpoint-redis-realtime/',
    '/posts/pinpoint-openj9/',
    '/posts/flink-job-memory/',
    '/posts/flink-event-time/',
    '/posts/classpath-index/',
    '/posts/java9-service-loader/',
    '/posts/pinpoint-setup/',
  ];
  const excludedPosts = [
    '/posts/sim-to-real/',
    '/posts/augmented-random-search/',
    '/posts/hamtris/',
    '/posts/pcc-occ/',
    '/posts/guard-ring/',
  ];

  const bluefrogHtml = read('work/bluefrog/index.html');
  const naverHtml = read('work/naver/index.html');

  assert.ok(bluefrogHtml.includes('href="/#work"'));
  assert.ok(bluefrogHtml.includes('2024.05 — 현재'));
  assert.ok(bluefrogHtml.includes('Bluefrog 제품팀 관련 글'));
  for (const forbidden of ['Pactrip', '팩트립', '소속']) {
    assert.ok(!stripTags(bluefrogHtml).includes(forbidden), `/work/bluefrog/ must not expose "${forbidden}"`);
  }
  const bluefrogLinks = links(bluefrogHtml);
  assert.equal(bluefrogLinks.length, 10);
  assert.deepEqual([...bluefrogLinks].sort(), [...expectedBluefrog].sort());

  assert.ok(naverHtml.includes('href="/#work"'));
  assert.ok(naverHtml.includes('2021.12 — 2024.05'));
  assert.ok(naverHtml.includes('NAVER Cloud Native Platform 관련 글'));
  for (const forbidden of ['Pactrip', '팩트립', '소속']) {
    assert.ok(!stripTags(naverHtml).includes(forbidden), `/work/naver/ must not expose "${forbidden}"`);
  }
  const naverLinks = links(naverHtml);
  assert.equal(naverLinks.length, 9);
  assert.deepEqual([...naverLinks].sort(), [...expectedNaver].sort());

  for (const excluded of excludedPosts) {
    assert.ok(!bluefrogLinks.includes(excluded), `/work/bluefrog/ should exclude ${excluded}`);
    assert.ok(!naverLinks.includes(excluded), `/work/naver/ should exclude ${excluded}`);
  }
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
