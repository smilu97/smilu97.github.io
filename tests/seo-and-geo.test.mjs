import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { buildIndexNowPayload, findIndexNowKey } from '../scripts/ping-indexnow.mjs';

const SITE = 'https://smilu97.github.io';
const readDist = (path) => readFileSync(`dist/${path}`, 'utf8');

function loadPosts() {
  return readdirSync('src/content/posts')
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((file) => {
      const slug = file.slice(0, -3);
      const raw = readFileSync(`src/content/posts/${file}`, 'utf8');
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(match, `Missing frontmatter in ${file}`);
      const fm = YAML.parse(match[1]);
      return {
        slug,
        title: fm.title,
        description: fm.description,
        topic: fm.topic,
        date: new Date(fm.date),
        category: fm.category ?? '기술',
      };
    });
}

function extractJsonLd(html) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  return blocks.map((match) => JSON.parse(match[1]));
}

function extractMeta(html, attrName, attrValue) {
  const re = new RegExp(
    `<meta\\b[^>]*${attrName}="${attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`,
    'i',
  );
  const tag = html.match(re)?.[0];
  if (!tag) return null;
  const content = tag.match(/\bcontent="([^"]*)"/i)?.[1] ?? null;
  return content;
}

test('robots.txt allows major search and AI crawlers and declares sitemap and llms.txt', () => {
  const robots = readDist('robots.txt');
  assert.ok(robots.includes(`# LLMs: ${SITE}/llms.txt`));
  assert.ok(robots.includes(`Sitemap: ${SITE}/sitemap-index.xml`));
  for (const agent of [
    '*',
    'Googlebot',
    'Bingbot',
    'Yeti',
    'OAI-SearchBot',
    'GPTBot',
    'ClaudeBot',
    'Claude-SearchBot',
    'PerplexityBot',
    'Applebot',
  ]) {
    assert.ok(
      robots.includes(`User-agent: ${agent}\nAllow: /`),
      `Expected User-agent: ${agent} Allow: / in robots.txt`,
    );
  }
});

test('llms.txt and llms-full.txt cover every technical post and exclude daily posts', () => {
  const posts = loadPosts();
  const techPosts = posts.filter((p) => p.category !== '일상');
  const dailyPosts = posts.filter((p) => p.category === '일상');

  const llms = readDist('llms.txt');
  assert.ok(llms.startsWith('# 김영진 기술 블로그 (smilu97)\n'));
  assert.ok(llms.includes('> NAVER Pinpoint APM'));
  assert.ok(llms.includes(`- 사이트: ${SITE}/`));
  assert.ok(llms.includes('- GitHub: https://github.com/smilu97'));
  assert.ok(
    llms.includes('- LinkedIn: https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/'),
  );
  assert.ok(llms.includes('- X: https://x.com/smilu97'));
  assert.ok(llms.includes('- Email: smilup2244@gmail.com'));
  assert.ok(llms.includes(`- RSS: ${SITE}/rss.xml`));
  assert.ok(llms.includes(`- Sitemap: ${SITE}/sitemap-index.xml`));
  assert.ok(llms.includes('## 경력별 아카이브'));
  assert.ok(llms.includes(`[Bluefrog 제품팀 관련 글](${SITE}/work/bluefrog/)`));
  assert.ok(llms.includes(`[NAVER Cloud Native Platform 관련 글](${SITE}/work/naver/)`));
  const llmsHeaderAndWork = llms.split('## 핵심 기술 글')[0];
  for (const privateTerm of ['Pactrip', '팩트립', '소속']) {
    assert.ok(
      !llmsHeaderAndWork.includes(privateTerm),
      `llms.txt header and career archive should not include private product term "${privateTerm}"`,
    );
  }
  assert.ok(llms.includes('## 핵심 기술 글 (APM · 관측성 · 분산 시스템)'));
  assert.ok(llms.includes('## 백엔드 · 성능 · 데이터 정합성'));
  assert.ok(llms.includes('## 오프라인 서비스 · 도메인 설계'));
  assert.ok(llms.includes('## 이전 아카이브'));
  assert.ok(llms.includes('## 전체 원문 합본'));
  assert.ok(llms.includes(`${SITE}/llms-full.txt`));

  const llmsFull = readDist('llms-full.txt');
  assert.ok(llmsFull.includes(`- 사이트: ${SITE}/`));
  assert.ok(llmsFull.includes('- GitHub: https://github.com/smilu97'));
  assert.ok(
    llmsFull.includes('- LinkedIn: https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/'),
  );
  assert.ok(llmsFull.includes('- X: https://x.com/smilu97'));
  assert.ok(llmsFull.includes('- Email: smilup2244@gmail.com'));
  assert.ok(llmsFull.includes(`${SITE}/llms.txt`));

  for (const post of techPosts) {
    const mdUrl = `${SITE}/posts/${post.slug}.md`;
    const htmlUrl = `${SITE}/posts/${post.slug}/`;
    assert.ok(llms.includes(mdUrl), `llms.txt missing markdown URL for ${post.slug}`);
    assert.ok(llms.includes(htmlUrl), `llms.txt missing HTML URL for ${post.slug}`);
    assert.ok(llms.includes(post.description), `llms.txt missing description for ${post.slug}`);

    assert.ok(llmsFull.includes(`## ${post.title}`), `llms-full.txt missing heading for ${post.slug}`);
    assert.ok(llmsFull.includes(`- URL: ${htmlUrl}`), `llms-full.txt missing URL for ${post.slug}`);
    assert.ok(llmsFull.includes(`- Markdown: ${mdUrl}`), `llms-full.txt missing Markdown URL for ${post.slug}`);
    assert.ok(llmsFull.includes(`- 주제: ${post.topic}`), `llms-full.txt missing topic for ${post.slug}`);
  }

  for (const post of dailyPosts) {
    assert.ok(!llms.includes(`/posts/${post.slug}.md`), `llms.txt should exclude daily post ${post.slug}`);
    assert.ok(!llmsFull.includes(`/posts/${post.slug}.md`), `llms-full.txt should exclude daily post ${post.slug}`);
  }
});

test('sitemap includes lastmod dates, rss includes Atom self link and categories, and IndexNow key is hosted', () => {
  const posts = loadPosts();
  const sitemapIndex = readDist('sitemap-index.xml');
  assert.ok(sitemapIndex.includes(`${SITE}/sitemap-0.xml`));

  const sitemap = readDist('sitemap-0.xml');
  for (const post of posts) {
    const url = `${SITE}/posts/${post.slug}/`;
    const entryMatch = sitemap.match(
      new RegExp(`<url><loc>${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</loc>(.*?)</url>`),
    );
    assert.ok(entryMatch, `Sitemap missing ${url}`);
    assert.ok(
      entryMatch[1].includes('<lastmod>'),
      `Sitemap entry for ${url} should include <lastmod>`,
    );
  }

  const rss = readDist('rss.xml');
  assert.ok(rss.includes('xmlns:atom="http://www.w3.org/2005/Atom"'));
  assert.ok(rss.includes(`href="${SITE}/rss.xml" rel="self" type="application/rss+xml"`));
  assert.ok(rss.includes('<category>'));
  assert.ok(rss.includes('<description>'));
  assert.ok(rss.includes('<pubDate>'));

  const key = findIndexNowKey('dist');
  assert.match(key, /^[a-f0-9]{32}$/);
  assert.equal(readDist(`${key}.txt`).trim(), key);

  const payload = buildIndexNowPayload();
  assert.equal(payload.host, 'smilu97.github.io');
  assert.equal(payload.key, key);
  assert.equal(payload.keyLocation, `${SITE}/${key}.txt`);
  assert.ok(payload.urlList.includes(`${SITE}/`));
  assert.ok(payload.urlList.includes(`${SITE}/work/bluefrog/`));
  assert.ok(payload.urlList.includes(`${SITE}/work/naver/`));
  assert.ok(payload.urlList.includes(`${SITE}/posts/pinpoint-grpc-channelz/`));
  assert.equal(payload.urlList.length, posts.length + 6);
});

test('homepage and static policy pages have valid JSON-LD, canonical, OG and Twitter metadata', () => {
  const home = readDist('index.html');
  assert.ok(home.includes('<title>김영진 Youngjin Kim</title>'));
  assert.equal(extractMeta(home, 'property', 'og:title'), '김영진 Youngjin Kim');
  assert.equal(extractMeta(home, 'name', 'twitter:title'), '김영진 Youngjin Kim');
  assert.ok(home.includes(`<link rel="canonical" href="${SITE}/">`));
  assert.ok(!home.includes('<link rel="prev"'));
  assert.ok(home.includes(`<link rel="next" href="${SITE}/page/2/">`));
  assert.equal(extractMeta(home, 'property', 'og:image'), `${SITE}/og/default.png`);
  assert.equal(extractMeta(home, 'property', 'og:image:width'), '1200');
  assert.equal(extractMeta(home, 'property', 'og:image:height'), '630');
  assert.equal(extractMeta(home, 'name', 'twitter:card'), 'summary_large_image');
  assert.ok(existsSync('dist/og/default.png'));

  const schemas = extractJsonLd(home);
  const website = schemas.find((s) => s['@type'] === 'WebSite');
  const person = schemas.find((s) => s['@type'] === 'Person');
  assert.ok(website, 'Home page missing WebSite JSON-LD');
  assert.equal(website.url, `${SITE}/`);
  assert.ok(person, 'Home page missing Person JSON-LD');
  assert.equal(person.url, `${SITE}/`);
  assert.equal(person.email, 'mailto:smilup2244@gmail.com');
  assert.ok(person.alternateName.includes('smilu97'));
  assert.deepEqual(person.sameAs, [
    'https://github.com/smilu97',
    'https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/',
    'https://x.com/smilu97',
    'https://smilu97.tistory.com',
  ]);
  assert.deepEqual(person.alumniOf, [
    { '@type': 'Organization', name: 'NAVER' },
    { '@type': 'CollegeOrUniversity', name: '한양대학교' },
    { '@type': 'HighSchool', name: '서울고등학교' },
  ]);
  assert.deepEqual(person.award, [
    '2021 현대모비스 알고리즘 경진대회 5등상 (18~50위)',
    '2020 한양대학교 알고리즘 경진대회 Advanced 부문 3등',
    '2018 네이버 AI Challenge 11등',
    '2017 제5회 K-Hackathon 우수상 (한국컴퓨터정보학회장상)',
    '2016 한양대학교 알고리즘 경진대회 Beginners 부문 1등',
  ]);
  assert.ok(person.knowsAbout.includes('NAVER Pinpoint'));
  assert.ok(person.knowsAbout.includes('OpenTelemetry'));

  for (const page of ['privacy', 'terms']) {
    const html = readDist(`${page}/index.html`);
    assert.ok(html.includes(`<link rel="canonical" href="${SITE}/${page}/">`));
    assert.ok(extractMeta(html, 'name', 'description')?.length > 10);
    assert.equal(extractMeta(html, 'property', 'og:image'), `${SITE}/og/default.png`);
    assert.equal(extractMeta(html, 'name', 'twitter:card'), 'summary_large_image');
  }

  const sitemap = readDist('sitemap-0.xml');
  for (const work of [
    { slug: 'bluefrog', title: 'Bluefrog 제품팀 관련 글' },
    { slug: 'naver', title: 'NAVER Cloud Native Platform 관련 글' },
  ]) {
    const url = `${SITE}/work/${work.slug}/`;
    const html = readDist(`work/${work.slug}/index.html`);
    assert.ok(html.includes(`<title>${work.title} · 김영진</title>`));
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`));
    assert.ok(extractMeta(html, 'name', 'description')?.length > 20);
    assert.equal(extractMeta(html, 'property', 'og:image'), `${SITE}/og/default.png`);
    assert.equal(extractMeta(html, 'name', 'twitter:card'), 'summary_large_image');

    const workSchemas = extractJsonLd(html);
    const breadcrumb = workSchemas.find((s) => s['@type'] === 'BreadcrumbList');
    assert.ok(breadcrumb, `/work/${work.slug}/ missing BreadcrumbList JSON-LD`);
    assert.equal(breadcrumb.itemListElement.length, 3);
    assert.equal(breadcrumb.itemListElement[0].name, '홈');
    assert.equal(breadcrumb.itemListElement[0].item, `${SITE}/`);
    assert.equal(breadcrumb.itemListElement[1].name, '이력');
    assert.equal(breadcrumb.itemListElement[1].item, `${SITE}/#work`);
    assert.equal(breadcrumb.itemListElement[2].name, work.title);
    assert.equal(breadcrumb.itemListElement[2].item, url);

    const entryMatch = sitemap.match(
      new RegExp(`<url><loc>${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</loc>(.*?)</url>`),
    );
    assert.ok(entryMatch, `Sitemap missing ${url}`);
    assert.ok(entryMatch[1].includes('<lastmod>'), `Sitemap entry for ${url} should include <lastmod>`);
  }

  for (const page of [
    { num: 2, prev: `${SITE}/`, next: `${SITE}/page/3/` },
    { num: 3, prev: `${SITE}/page/2/`, next: `${SITE}/page/4/` },
    { num: 4, prev: `${SITE}/page/3/`, next: null },
  ]) {
    const url = `${SITE}/page/${page.num}/`;
    const html = readDist(`page/${page.num}/index.html`);
    const expectedTitle = `최신 기술 글 (${page.num}페이지) · 김영진`;
    assert.ok(html.includes(`<title>${expectedTitle}</title>`));
    assert.equal(extractMeta(html, 'property', 'og:title'), expectedTitle);
    assert.ok(extractMeta(html, 'name', 'description')?.includes(`${page.num}페이지`));
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`));
    assert.equal(extractMeta(html, 'property', 'og:image'), `${SITE}/og/default.png`);
    assert.equal(extractMeta(html, 'name', 'twitter:card'), 'summary_large_image');
    assert.ok(html.includes(`<link rel="prev" href="${page.prev}">`), `/page/${page.num}/ missing rel="prev"`);
    if (page.next) {
      assert.ok(html.includes(`<link rel="next" href="${page.next}">`), `/page/${page.num}/ missing rel="next"`);
    } else {
      assert.ok(!html.includes('<link rel="next"'), `/page/${page.num}/ should not have rel="next"`);
    }

    const pageSchemas = extractJsonLd(html);
    const breadcrumb = pageSchemas.find((s) => s['@type'] === 'BreadcrumbList');
    assert.ok(breadcrumb, `/page/${page.num}/ missing BreadcrumbList JSON-LD`);
    assert.equal(breadcrumb.itemListElement.length, 2);
    assert.equal(breadcrumb.itemListElement[0].item, `${SITE}/`);
    assert.equal(breadcrumb.itemListElement[1].item, url);

    const entryMatch = sitemap.match(
      new RegExp(`<url><loc>${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</loc>(.*?)</url>`),
    );
    assert.ok(entryMatch, `Sitemap missing ${url}`);
    assert.ok(entryMatch[1].includes('<lastmod>'), `Sitemap entry for ${url} should include <lastmod>`);
  }
});

test('every post has a markdown endpoint, alternate link, OG image, JSON-LD, and appropriate related posts', () => {
  const posts = loadPosts();
  assert.equal(posts.length, 27);

  for (const post of posts) {
    const mdPath = `posts/${post.slug}.md`;
    assert.ok(existsSync(`dist/${mdPath}`), `Missing markdown endpoint dist/${mdPath}`);
    const md = readDist(mdPath);
    assert.ok(md.startsWith(`# ${post.title}\n`), `${mdPath} missing H1 title`);
    assert.ok(md.includes(`- 원문 URL: ${SITE}/posts/${post.slug}/`), `${mdPath} missing canonical URL`);
    assert.ok(md.includes(`- 주제: ${post.topic}`), `${mdPath} missing topic`);
    assert.ok(md.includes(`- 요약: ${post.description}`), `${mdPath} missing description`);

    const ogFile = `dist/og/${post.slug}.png`;
    assert.ok(existsSync(ogFile), `Missing OG image ${ogFile}`);
    const ogSize = statSync(ogFile).size;
    assert.ok(ogSize > 2_000 && ogSize <= 60_000, `Unexpected OG size for ${ogFile}: ${ogSize}`);

    const html = readDist(`posts/${post.slug}/index.html`);
    const canonical = `${SITE}/posts/${post.slug}/`;
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), `${post.slug} missing canonical`);
    assert.ok(
      html.includes(`<link rel="alternate" type="text/markdown" href="/posts/${post.slug}.md"`),
      `${post.slug} missing alternate markdown link`,
    );
    assert.equal(extractMeta(html, 'property', 'og:image'), `${SITE}/og/${post.slug}.png`);
    assert.equal(extractMeta(html, 'property', 'og:image:width'), '1200');
    assert.equal(extractMeta(html, 'property', 'og:image:height'), '630');
    assert.equal(extractMeta(html, 'property', 'og:site_name'), '김영진 기술 블로그 (smilu97)');
    assert.equal(extractMeta(html, 'name', 'twitter:card'), 'summary_large_image');
    assert.equal(extractMeta(html, 'name', 'twitter:image'), `${SITE}/og/${post.slug}.png`);
    assert.equal(extractMeta(html, 'name', 'robots'), 'index, follow, max-image-preview:large, max-snippet:-1');
    assert.equal(extractMeta(html, 'property', 'article:section'), post.topic);
    assert.ok(html.includes('property="article:tag"'), `${post.slug} missing article:tag`);

    const schemas = extractJsonLd(html);
    const expectedType = post.category === '일상' ? 'BlogPosting' : 'TechArticle';
    const article = schemas.find((s) => s['@type'] === expectedType);
    const breadcrumb = schemas.find((s) => s['@type'] === 'BreadcrumbList');

    assert.ok(article, `${post.slug} missing ${expectedType} JSON-LD`);
    assert.equal(article.headline, post.title);
    assert.equal(article.description, post.description);
    assert.equal(article.inLanguage, 'ko-KR');
    assert.equal(article.url, canonical);
    assert.equal(article.image, `${SITE}/og/${post.slug}.png`);
    assert.equal(article.author.email, 'mailto:smilup2244@gmail.com');
    assert.deepEqual(article.author.sameAs, [
      'https://github.com/smilu97',
      'https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/',
      'https://x.com/smilu97',
      'https://smilu97.tistory.com',
    ]);
    assert.ok(Array.isArray(article.keywords) && article.keywords.length > 0);
    assert.ok(article.publisher?.name);

    assert.ok(breadcrumb, `${post.slug} missing BreadcrumbList JSON-LD`);
    assert.equal(breadcrumb.itemListElement.length, 3);
    assert.equal(breadcrumb.itemListElement[0].name, '홈');
    assert.equal(breadcrumb.itemListElement[1].name, post.category === '일상' ? '일상' : '기술 글');
    assert.equal(breadcrumb.itemListElement[2].name, post.title);

    const hasRelated = html.includes('class="related-posts"');
    if (post.category === '일상') {
      assert.equal(hasRelated, false, `Daily post ${post.slug} should not show technical related posts`);
    } else {
      assert.equal(hasRelated, true, `Technical post ${post.slug} should render related posts`);
      const relatedSection = html.match(/<section class="related-posts"[\s\S]*?<\/section>/)?.[0] ?? '';
      const relatedLinks = [...relatedSection.matchAll(/class="related-link" href="(\/posts\/[^"]+\/)"/g)].map(
        (m) => m[1],
      );
      assert.ok(
        relatedLinks.length >= 2 && relatedLinks.length <= 3,
        `Expected 2-3 related posts for ${post.slug}, got ${relatedLinks.length}`,
      );
      assert.ok(!relatedLinks.includes(`/posts/${post.slug}/`), `Related posts should not link to self`);
      assert.ok(!relatedLinks.includes('/posts/guard-ring/'), `Related posts should not link to daily post`);
      assert.ok(
        html.indexOf('class="related-posts"') < html.indexOf('class="post-comments"'),
        `Related posts must appear before comments on ${post.slug}`,
      );
    }
  }
});
