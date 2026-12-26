import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(`dist/${path}`, 'utf8');
const links = html => [...html.matchAll(/<h[23]><a href="(\/posts\/[^"]+)"/g)].map(match => match[1]);

test('the homepage removes featured posts, orders #intro -> #work -> #writing, and paginates latest tech posts', () => {
  const html = read('index.html');
  assert.ok(!html.includes('대표 기술 글'), 'Homepage should not render 대표 기술 글');

  const introIdx = html.indexOf('<section class="intro"');
  const workIdx = html.indexOf('<section id="work"');
  const writingIdx = html.indexOf('<section id="writing"');
  assert.ok(introIdx > 0 && workIdx > introIdx && writingIdx > workIdx, 'Homepage section order must be #intro -> #work -> #writing');

  const section = html.match(/<section id="writing"[\s\S]*?<\/section>/)?.[0];
  assert.ok(section, 'Homepage missing #writing section');
  assert.ok(section.includes('최신 기술 글'));
  assert.ok(section.includes('href="/posts/tech/"'));
  assert.ok(section.includes('href="/posts/daily/"'));
  assert.ok(section.includes('href="/rss.xml"'));

  const tech = links(read('posts/tech/index.html'));
  assert.equal(tech.length, 26, 'Expected 26 technical posts');

  const page1Links = links(section);
  assert.equal(page1Links.length, 8, 'Homepage #writing should render 8 latest technical posts');
  assert.deepEqual(page1Links, tech.slice(0, 8));
  assert.ok(!section.includes('/posts/guard-ring/'), 'Homepage #writing should exclude daily posts');

  const listings = [...section.matchAll(/<article class="listing">[\s\S]*?<\/article>/g)].map(m => m[0]);
  assert.equal(listings.length, 8);
  for (const item of listings) {
    assert.ok(item.includes('<p class="byline">'), 'Each listing should include topic/date byline');
    assert.ok(item.includes('<time datetime="'), 'Each listing should include published time');
    assert.ok(/<h3><a href="\/posts\/[^"]+\/">/.test(item), 'Homepage listing should use h3 link');
  }

  const pagination = section.match(/<nav class="pagination"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(pagination, 'Homepage #writing missing pagination nav');
  assert.ok(pagination.includes('aria-disabled="true">← 이전</span>'));
  assert.ok(pagination.includes('aria-current="page">1</span>'));
  assert.ok(pagination.includes('href="/page/2/">2</a>'));
  assert.ok(pagination.includes('href="/page/3/">3</a>'));
  assert.ok(pagination.includes('href="/page/4/">4</a>'));
  assert.ok(pagination.includes('href="/page/2/" rel="next">다음 →</a>'));

  const measurement = process.env.PUBLIC_GA4_MEASUREMENT_ID?.trim();
  assert.equal(html.includes('googletagmanager.com/gtag/js'), /^G-[A-Z0-9]+$/.test(measurement ?? ''));
});

test('paginated /page/2/, /page/3/, and /page/4/ cover all 26 technical posts without duplicates and link cleanly', () => {
  assert.equal(existsSync('dist/page/1/index.html'), false, '/page/1/ should not be generated');
  assert.equal(existsSync('dist/page/2/index.html'), true, '/page/2/ should be generated');
  assert.equal(existsSync('dist/page/3/index.html'), true, '/page/3/ should be generated');
  assert.equal(existsSync('dist/page/4/index.html'), true, '/page/4/ should be generated');
  assert.equal(existsSync('dist/page/5/index.html'), false, '/page/5/ should not exist for 26 posts');

  const tech = links(read('posts/tech/index.html'));
  const homeSection = read('index.html').match(/<section id="writing"[\s\S]*?<\/section>/)?.[0] ?? '';
  const page1 = links(homeSection);
  const page2Html = read('page/2/index.html');
  const page3Html = read('page/3/index.html');
  const page4Html = read('page/4/index.html');
  const page2 = links(page2Html);
  const page3 = links(page3Html);
  const page4 = links(page4Html);

  assert.equal(page1.length, 8);
  assert.equal(page2.length, 8);
  assert.equal(page3.length, 8);
  assert.equal(page4.length, 2);

  const combined = [...page1, ...page2, ...page3, ...page4];
  assert.equal(combined.length, 26);
  assert.equal(new Set(combined).size, 26, 'Paginated pages must not duplicate posts');
  assert.deepEqual(combined, tech, 'Paginated pages must match latest-first tech posts order');
  assert.ok(!combined.includes('/posts/guard-ring/'), 'Paginated pages must exclude daily posts');

  assert.ok(page2Html.includes('<a href="/">← 홈으로</a>'));
  assert.ok(page2Html.includes('2 / 4 페이지'));
  assert.ok(page2Html.includes('href="/#writing" rel="prev">← 이전</a>'));
  assert.ok(page2Html.includes('href="/#writing">1</a>'));
  assert.ok(page2Html.includes('aria-current="page">2</span>'));
  assert.ok(page2Html.includes('href="/page/3/">3</a>'));
  assert.ok(page2Html.includes('href="/page/4/">4</a>'));
  assert.ok(page2Html.includes('href="/page/3/" rel="next">다음 →</a>'));

  assert.ok(page3Html.includes('<a href="/">← 홈으로</a>'));
  assert.ok(page3Html.includes('3 / 4 페이지'));
  assert.ok(page3Html.includes('href="/page/2/" rel="prev">← 이전</a>'));
  assert.ok(page3Html.includes('href="/#writing">1</a>'));
  assert.ok(page3Html.includes('href="/page/2/">2</a>'));
  assert.ok(page3Html.includes('aria-current="page">3</span>'));
  assert.ok(page3Html.includes('href="/page/4/">4</a>'));
  assert.ok(page3Html.includes('href="/page/4/" rel="next">다음 →</a>'));

  assert.ok(page4Html.includes('<a href="/">← 홈으로</a>'));
  assert.ok(page4Html.includes('4 / 4 페이지'));
  assert.ok(page4Html.includes('href="/page/3/" rel="prev">← 이전</a>'));
  assert.ok(page4Html.includes('href="/#writing">1</a>'));
  assert.ok(page4Html.includes('href="/page/2/">2</a>'));
  assert.ok(page4Html.includes('href="/page/3/">3</a>'));
  assert.ok(page4Html.includes('aria-current="page">4</span>'));
  assert.ok(page4Html.includes('aria-disabled="true">다음 →</span>'));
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

  const extractContactAnchors = (fragment) =>
    [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
      href: (m[1].match(/\bhref="([^"]+)"/)?.[1] ?? null)?.replace(/&amp;/g, '&') ?? null,
      target: m[1].match(/\btarget="([^"]+)"/)?.[1] ?? null,
      rel: m[1].match(/\brel="([^"]+)"/)?.[1] ?? null,
      text: stripTags(m[2]),
    }));

  const introContactNav = introSection.match(/<nav class="contact-links"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(introContactNav, 'Homepage #intro missing .contact-links nav');
  assert.deepEqual(extractContactAnchors(introContactNav), [
    {
      href: 'https://github.com/smilu97',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'GitHub',
    },
    {
      href: 'https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'LinkedIn',
    },
    {
      href: 'https://x.com/smilu97',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'X',
    },
    {
      href: 'mailto:smilup2244@gmail.com',
      target: null,
      rel: null,
      text: 'Email',
    },
  ]);
  const introIcons = [...introContactNav.matchAll(/<svg\b[^>]*data-icon="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(introIcons, ['github', 'linkedin', 'x', 'email']);
  assert.ok(!introContactNav.includes('Twitter'), 'Homepage #intro should not show Twitter label');
  assert.ok(!introContactNav.includes('twitter.com'), 'Homepage #intro should use x.com URL');

  const workSection = html.match(/<section id="work"[\s\S]*?<\/section>/)?.[0];
  assert.ok(workSection, 'Homepage missing #work section');
  const workText = stripTags(workSection);
  const workTextLower = workText.toLowerCase();
  for (const product of ['pinpoint', 'pactrip', '팩트립', '소속', '위틀리', 'weatly', 'sosok', 'finder']) {
    assert.ok(!workTextLower.includes(product), `#work visible text should not foreground "${product}"`);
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

  // #work must contain only two top-level groups: 경력 and 학력 (no standalone 수상 및 활동 group).
  const groupTitles = [...workSection.matchAll(/<h3 class="work-group-title">([\s\S]*?)<\/h3>/g)].map((m) =>
    stripTags(m[1]),
  );
  assert.deepEqual(groupTitles, ['경력', '학력'], '#work should render only 경력 and 학력 work-groups');

  const workGroups = workSection.split('<div class="work-group">').slice(1);
  assert.equal(workGroups.length, 2, 'Expected exactly 2 work-group blocks in #work');

  // Each experience item should have at most one link pointing to its work archive page.
  const experienceGroup = workGroups[0];
  const experienceItems = [...experienceGroup.matchAll(/<div class="work-item">[\s\S]*?<\/div>\s*<\/div>/g)].map(
    (m) => m[0],
  );
  assert.equal(experienceItems.length, 3, 'Expected 3 experience items in #work');

  const extractHrefs = (fragment) => [...fragment.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(extractHrefs(experienceItems[0]), ['/work/bluefrog/']);
  assert.ok(stripTags(experienceItems[0]).includes('관련 글 10편 보기'));
  assert.deepEqual(extractHrefs(experienceItems[1]), ['/work/naver/']);
  assert.ok(stripTags(experienceItems[1]).includes('관련 글 11편 보기'));
  assert.deepEqual(extractHrefs(experienceItems[2]), []);
  const earlyBluefrogSummary =
    '가맹점·정산·고객 문의를 다루는 운영 백오피스(Python·React·Electron)를 개발하고, 핵심 API 서버를 Kotlin/Spring Boot로 이관하며 공통 모듈을 분리했습니다. 구독·쿠폰 프로토타입(Spring Boot·Flutter), OAuth 인증 및 BigQuery 이용량 집계 서버, Rust·gRPC 기반 영수증 집계 프로토타입을 개발했습니다.';
  assert.ok(
    experienceItems[2].includes(`<p>${earlyBluefrogSummary}</p>`),
    '2020.09 — 2021.12 Bluefrog item should render approved summary paragraph',
  );
  const earlyBluefrogLower = stripTags(experienceItems[2]).toLowerCase();
  for (const forbidden of ['소속', '위틀리', 'weatly', 'sosok', 'finder', 'pactrip', '팩트립']) {
    assert.ok(
      !earlyBluefrogLower.includes(forbidden),
      `2020.09 — 2021.12 Bluefrog item should not include private product/repo name "${forbidden}"`,
    );
  }

  for (const oldHref of [
    '/posts/coupon-redemption/',
    '/posts/pinpoint-grpc-memory/',
    '/posts/pinpoint-redis-realtime/',
    'https://github.com/pinpoint-apm/pinpoint/pull/10209',
  ]) {
    assert.ok(!workSection.includes(oldHref), `#work should not contain scattered link ${oldHref}`);
  }

  // All 6 award/activity items must be nested inside Hanyang University under 학력 (above 서울고등학교).
  const educationGroup = workGroups[1];
  const educationItems = educationGroup.split('<div class="work-item">').slice(1);
  assert.equal(educationItems.length, 2, 'Expected 2 education items in #work');

  const hanyangItem = educationItems[0];
  const seoulHighItem = educationItems[1];
  assert.ok(hanyangItem.includes('2016.03 — 2022.02'), 'First education item should be Hanyang University');
  assert.ok(hanyangItem.includes('한양대학교'), 'First education item should include 한양대학교');
  assert.ok(seoulHighItem.includes('2013.03 — 2016.02'), 'Second education item should be Seoul High School');
  assert.ok(seoulHighItem.includes('서울고등학교'), 'Second education item should include 서울고등학교');

  const hanyangSublist = hanyangItem.match(/<div class="work-sublist">[\s\S]*?<\/ul>\s*<\/div>/)?.[0];
  assert.ok(hanyangSublist, 'Hanyang University item should contain .work-sublist');
  assert.ok(
    hanyangSublist.includes('<h5 class="work-sublist-title">수상 및 활동</h5>'),
    'Hanyang University sublist should include 수상 및 활동 label',
  );
  assert.ok(
    hanyangItem.indexOf('컴퓨터소프트웨어학과 학사 졸업') < hanyangItem.indexOf('<div class="work-sublist">'),
    'Awards sublist should appear below Hanyang University degree summary',
  );
  assert.equal(
    [...seoulHighItem.matchAll(/<li class="award-item">/g)].length,
    0,
    'Seoul High School item should not contain award items',
  );

  // Verified external links on the 4 approved award items only, all nested under Hanyang University.
  const allAwardItems = [...workSection.matchAll(/<li class="award-item">[\s\S]*?<\/li>/g)].map((m) => m[0]);
  const awardItems = [...hanyangSublist.matchAll(/<li class="award-item">[\s\S]*?<\/li>/g)].map((m) => m[0]);
  assert.equal(allAwardItems.length, 6, 'Expected 6 award items total in #work');
  assert.equal(awardItems.length, 6, 'Expected all 6 award items inside Hanyang University sublist');
  assert.ok(
    workText.indexOf('한양대학교') < workText.indexOf('현대모비스 알고리즘 경진대회') &&
      workText.indexOf('Beginners 부문 1등') < workText.indexOf('서울고등학교'),
    'All 6 awards should appear between 한양대학교 and 서울고등학교',
  );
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
    '/posts/pinpoint-hidden-class-module-permission/',
    '/posts/pinpoint-tomcat-method-filter/',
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
  assert.equal(naverLinks.length, 11);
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

test('non-tistory posts have unique Seoul dates and work archives sort newest-first', () => {
  const seenDays = new Map();
  const postDates = new Map();
  const fmtSeoulDay = (d) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);

  for (const file of readdirSync('src/content/posts').filter((n) => n.endsWith('.md')).sort()) {
    const raw = readFileSync(`src/content/posts/${file}`, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const dateMatch = fm.match(/^date:\s*"?([^"\n]+)"?/m);
    assert.ok(dateMatch, `Missing date in ${file}`);
    const date = new Date(dateMatch[1].trim());
    assert.ok(Number.isFinite(date.getTime()), `Invalid date in ${file}`);
    const slug = file.slice(0, -3);
    postDates.set(`/posts/${slug}/`, date.getTime());

    if (!/^sourceId:/m.test(fm)) {
      const day = fmtSeoulDay(date);
      assert.equal(
        seenDays.has(day),
        false,
        `Duplicate publication day ${day} between ${seenDays.get(day)} and ${file}`,
      );
      seenDays.set(day, file);
    }
  }

  for (const workPath of ['work/bluefrog/index.html', 'work/naver/index.html']) {
    const ordered = links(read(workPath));
    const timestamps = ordered.map((href) => postDates.get(href));
    assert.deepEqual(
      timestamps,
      [...timestamps].sort((a, b) => b - a),
      `${workPath} should be sorted newest-first`,
    );
  }
});

test('common footer renders verified contact links alongside site links across pages', () => {
  const stripTags = (fragment) => fragment.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const extractAnchors = (fragment) =>
    [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
      href: (m[1].match(/\bhref="([^"]+)"/)?.[1] ?? null)?.replace(/&amp;/g, '&') ?? null,
      target: m[1].match(/\btarget="([^"]+)"/)?.[1] ?? null,
      rel: m[1].match(/\brel="([^"]+)"/)?.[1] ?? null,
      text: stripTags(m[2]),
    }));

  const expectedContactLinks = [
    {
      href: 'https://github.com/smilu97',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'GitHub ↗',
    },
    {
      href: 'https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'LinkedIn ↗',
    },
    {
      href: 'https://x.com/smilu97',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'X ↗',
    },
    {
      href: 'mailto:smilup2244@gmail.com',
      target: null,
      rel: null,
      text: 'Email',
    },
  ];

  for (const pagePath of [
    'index.html',
    'posts/pinpoint-grpc-channelz/index.html',
    'work/bluefrog/index.html',
    'work/naver/index.html',
    'page/2/index.html',
  ]) {
    const html = read(pagePath);
    const footer = html.match(/<footer class="shell site-footer"[\s\S]*?<\/footer>/)?.[0];
    assert.ok(footer, `${pagePath} missing .site-footer`);

    const contactNav = footer.match(/<nav class="site-footer-contact"[\s\S]*?<\/nav>/)?.[0];
    assert.ok(contactNav, `${pagePath} footer missing .site-footer-contact`);
    assert.deepEqual(extractAnchors(contactNav), expectedContactLinks);
    const footerIcons = [...contactNav.matchAll(/<svg\b[^>]*data-icon="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(footerIcons, ['github', 'linkedin', 'x', 'email']);
    assert.ok(!contactNav.includes('Twitter'), `${pagePath} footer should not show Twitter label`);
    assert.ok(!contactNav.includes('twitter.com'), `${pagePath} footer should use x.com URL`);

    const siteNav = footer.match(/<nav class="site-footer-nav"[\s\S]*?<\/nav>/)?.[0];
    assert.ok(siteNav, `${pagePath} footer missing .site-footer-nav`);
    assert.deepEqual(
      extractAnchors(siteNav).map((a) => a.href),
      ['/posts/', '/rss.xml', '/privacy/', '/terms/'],
    );
  }
});
