import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderThemedImage } from '../src/markdown/themed-image.mjs';

const sample = 'public/images/diagrams/cache-ctx-cancel.webp';

test('an image with a dark variant becomes a sized, lazy light/dark pair', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'themed-image-'));
  t.after(() => rmSync(dir, { recursive: true }));
  copyFileSync(sample, join(dir, 'a.webp'));
  copyFileSync(sample, join(dir, 'a.dark.webp'));
  copyFileSync(sample, join(dir, 'b.webp'));

  const html = await renderThemedImage({ url: '/a.webp', alt: '"A" <B>' }, dir);
  const images = html.match(/<img [^>]*>/g);
  assert.equal(images.length, 2);
  assert.match(images[0], /class="only-light" src="\/a\.webp"/);
  assert.match(images[1], /class="only-dark" src="\/a\.dark\.webp"/);
  for (const image of images) {
    assert.ok(image.includes('alt="&quot;A&quot; &lt;B&gt;"'));
    assert.match(image, / width="\d+" height="\d+" loading="lazy">$/);
  }

  assert.equal(await renderThemedImage({ url: '/b.webp', alt: '' }, dir), undefined);
  assert.equal(await renderThemedImage({ url: 'https://example.com/a.webp', alt: '' }, dir), undefined);
});

test('built posts pair exactly the images that have dark variants', () => {
  for (const name of readdirSync('src/content/posts').filter((file) => file.endsWith('.md'))) {
    const html = readFileSync(`dist/posts/${name.slice(0, -3)}/index.html`, 'utf8');
    for (const [, url] of readFileSync(`src/content/posts/${name}`, 'utf8').matchAll(/!\[[^\]]*\]\((\/[^)\s]+)\)/g)) {
      const dark = url.replace(/(\.\w+)$/, '.dark$1');
      assert.ok(html.includes(`src="${url}"`), `${name}: ${url} missing`);
      assert.equal(html.includes(`src="${dark}"`), existsSync(`public${dark}`), `${name}: ${dark}`);
    }
  }
});

test('formula images are marked for inversion', () => {
  const count = (slug) => readFileSync(`dist/posts/${slug}/index.html`, 'utf8').match(/<img class="ink"/g)?.length;
  assert.equal(count('sim-to-real'), 4);
  assert.equal(count('augmented-random-search'), 3);
});
