import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { renderMermaidFigure, wrapFlowchartLabels } from '../src/markdown/mermaid.mjs';

const posts = readdirSync('src/content/posts')
  .filter((name) => name.endsWith('.md'))
  .map((name) => {
    const slug = name.slice(0, -3);
    const source = readFileSync(`src/content/posts/${name}`, 'utf8').replace(/\r\n/g, '\n');
    return {
      slug,
      source,
      diagrams: [...source.matchAll(/^```mermaid\n([\s\S]*?)^```$/gm)].map((match) => match[1]),
      html: readFileSync(`dist/posts/${slug}/index.html`, 'utf8'),
    };
  });
const figuresOf = (html) => html.match(/<figure class="mermaid-diagram"[\s\S]*?<\/figure>/g) ?? [];

test('every mermaid block in posts is built as an inline SVG and none is left as code', () => {
  const counts = Object.fromEntries(posts.map(({ slug, diagrams }) => [slug, diagrams.length]));
  assert.equal(counts['pinpoint-tomcat-method-filter'], 1);
  assert.equal(counts['pinpoint-hidden-class-module-permission'], 2);

  for (const { slug, diagrams, html } of posts) {
    const figures = figuresOf(html);
    assert.equal(figures.length, diagrams.length, `${slug}: diagram count mismatch`);
    assert.ok(!/data-language="mermaid"|language-mermaid/.test(html), `${slug}: raw mermaid code block remains`);
    figures.forEach((figure, index) => {
      assert.match(figure, /<svg id="mermaid-\d+"[^>]*viewBox="0 0 [\d.]+ [\d.]+"/);
      assert.ok(!/<p>|NaN|undefined/.test(figure), `${slug}: broken SVG markup`);
      if (!/^\s*(?:flowchart|graph)\b/.test(diagrams[index])) return;
      const nodeIds = new Set([...diagrams[index].matchAll(/\b([A-Z])(?=[[{(])/g)].map((match) => match[1]));
      for (const id of nodeIds) assert.ok(figure.includes(`class="node" data-id="${id}"`), `${slug}: node ${id} missing`);
      const edges = diagrams[index].match(/-->/g)?.length ?? 0;
      assert.equal(figure.match(/class="edge"/g)?.length ?? 0, edges, `${slug}: edge count mismatch`);
    });
  }
});

test('diagrams use site theme variables, unique ids, and no external requests', () => {
  const { html } = posts.find(({ slug }) => slug === 'pinpoint-hidden-class-module-permission');
  const figures = figuresOf(html);
  const ids = figures.flatMap((figure) => [...figure.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  assert.equal(new Set(ids).size, ids.length, 'SVG ids must not collide within a page');
  for (const figure of figures) {
    for (const [, target] of figure.matchAll(/url\(#([^)]+)\)/g)) assert.ok(ids.includes(target), `dangling ${target}`);
    assert.ok(figure.includes('--bg:var(--diagram-bg)'));
    assert.ok(!/@import|fonts\.googleapis|<script/.test(figure));
  }
});

test('Shiki code blocks and Markdown endpoints keep their original content', () => {
  const tomcat = posts.find(({ slug }) => slug === 'pinpoint-tomcat-method-filter');
  assert.match(tomcat.html, /<pre class="astro-code[^>]*--shiki-dark/);
  for (const { slug, diagrams } of posts) {
    const markdown = readFileSync(`dist/posts/${slug}.md`, 'utf8').replace(/\r\n/g, '\n');
    for (const diagram of diagrams) assert.ok(markdown.includes(`\`\`\`mermaid\n${diagram}\`\`\``), `${slug}.md lost mermaid source`);
  }
});

test('long flowchart labels wrap while other diagram types stay untouched', () => {
  assert.equal(
    wrapFlowchartLabels('flowchart TD\n  A["공통 키 확인: profiler.server.trace.excludemethod"]'),
    'flowchart TD\n  A["공통 키 확인:<br/>profiler.server.trace.excludemethod"]',
  );
  assert.equal(wrapFlowchartLabels('flowchart TD\n  A["짧은 라벨"]'), 'flowchart TD\n  A["짧은 라벨"]');
  const sequence = 'sequenceDiagram\n  A->>B: "a very long message that should never be wrapped"';
  assert.equal(wrapFlowchartLabels(sequence), sequence);
});

test('invalid or unsupported diagrams fail instead of rendering partially', async () => {
  await assert.rejects(renderMermaidFigure('flowchart TD\n  A --> B[[[', 'x'));
  await assert.rejects(renderMermaidFigure('flowchart TD\n  A --> B\n  garbage here !!', 'x'));
  await assert.rejects(renderMermaidFigure('pie\n  "a": 1', 'x'));
});
