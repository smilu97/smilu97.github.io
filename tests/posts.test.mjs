import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(`dist/${path}`, 'utf8');
const links = html => [...html.matchAll(/<h2><a href="(\/posts\/[^"]+)"/g)].map(match => match[1]);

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
