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
