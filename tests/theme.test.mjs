import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(`dist/${path}`, 'utf8');
const css = readFileSync('src/styles/site.css', 'utf8');

function luminance(hex) {
  const [r, g, b] = hex.match(/[0-9a-f]{2}/gi).map((part) => {
    const value = parseInt(part, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}
const tokens = Object.fromEntries(
  [...css.matchAll(/--([\w-]+): light-dark\(([^,]+), ([^)]+)\)/g)].map(([, name, light, dark]) => [
    name,
    [light, dark].map((color) => (color === 'white' ? '#ffffff' : color)),
  ]),
);

test('text colors meet WCAG AA contrast in both themes', () => {
  for (const [index, theme] of ['light', 'dark'].entries()) {
    for (const text of ['ink', 'body', 'soft', 'muted', 'accent']) {
      for (const background of ['bg', 'surface', 'hover']) {
        const ratio = contrast(tokens[text][index], tokens[background][index]);
        assert.ok(ratio >= 4.5, `${theme}: --${text} on --${background} is ${ratio.toFixed(2)}`);
      }
    }
  }
});

test('colors outside the token block come from tokens', () => {
  const rules = css.slice(css.indexOf('*, *::before'));
  assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b(?=[^{}]*[;}])/gi) ?? [], []);
});

test('pages apply a stored theme before paint and offer a toggle', () => {
  for (const page of ['index.html', 'posts/index.html', 'privacy/index.html', 'posts/pinpoint-tomcat-method-filter/index.html']) {
    const html = read(page);
    const restore = html.indexOf("localStorage.getItem('theme')");
    assert.ok(restore > 0 && restore < html.indexOf('<body'), `${page}: theme must be restored in <head>`);
    assert.ok(html.includes('<meta name="color-scheme" content="light dark"'), page);
    assert.match(html, /<button class="theme-toggle"[^>]*aria-label="다크 모드"[^>]*hidden/);
  }
});

test('built CSS keeps light-dark() and both explicit overrides', () => {
  const built = readdirSync('dist/_astro').filter((name) => name.endsWith('.css')).map((name) => read(`_astro/${name}`)).join('');
  assert.ok(built.includes('light-dark(var(--shiki-light)'));
  assert.match(built, /\[data-theme=["']?light["']?\]\s*\{\s*color-scheme:\s*light/);
  assert.match(built, /\[data-theme=["']?dark["']?\]\s*\{\s*color-scheme:\s*dark/);
});
