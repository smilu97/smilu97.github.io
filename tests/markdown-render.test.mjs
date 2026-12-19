import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const BLOCK_TAG_RE = /<\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|tr|td|th|section|header|footer|hr|br)\b[^>]*>/gi;

function decodeEntities(text) {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function extractArticleTextWithoutCode(html) {
  const match = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  assert.ok(match, 'Built post HTML must contain an <article> element');

  const withoutCode = match[1]
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const withLineBreaks = withoutCode
    .replace(BLOCK_TAG_RE, '\n')
    .replace(/<[^>]+>/g, '');

  return decodeEntities(withLineBreaks)
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

export function findUnrenderedBold(html) {
  const lines = extractArticleTextWithoutCode(html);
  return lines.filter(line => line.includes('**'));
}

test('broken-bold detector catches unrendered ** in prose while ignoring pre/code blocks', () => {
  const brokenSample = `
    <article>
      <p>정상 <strong>강조</strong> 문장이다.</p>
      <p>이 문장은 **관찰자 효과(Observer Effect)**를 설명한다.</p>
      <li>닫히지 않은 **마커가 남은 항목이다.</li>
    </article>
  `;
  assert.deepEqual(findUnrenderedBold(brokenSample), [
    '이 문장은 **관찰자 효과(Observer Effect)**를 설명한다.',
    '닫히지 않은 **마커가 남은 항목이다.',
  ]);

  const cleanSample = `
    <article>
      <p>정상 <strong>강조</strong>와 인라인 코드 <code>x ** 2</code>가 있다.</p>
      <pre><code>// **not rendered bold inside code block**</code></pre>
    </article>
  `;
  assert.deepEqual(findUnrenderedBold(cleanSample), []);
});

test('every built post article renders without unparsed ** bold markers outside code blocks', () => {
  const slugs = readdirSync('src/content/posts')
    .filter(name => name.endsWith('.md'))
    .map(name => name.slice(0, -3))
    .sort();

  assert.ok(slugs.length > 0, 'Expected at least one post in src/content/posts');

  const violations = [];
  for (const slug of slugs) {
    const filePath = `dist/posts/${slug}/index.html`;
    const html = readFileSync(filePath, 'utf8');
    for (const sentence of findUnrenderedBold(html)) {
      violations.push(`${filePath}: ${sentence}`);
    }
  }

  assert.equal(
    violations.length,
    0,
    `Found unrendered "**" markdown bold markers in built HTML:\n${violations.join('\n')}`,
  );
});
