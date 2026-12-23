import mermaid from 'mermaid';
import { renderMermaidSVG } from 'beautiful-mermaid';

// Roughly Mermaid's own 200px label wrapping, in half-width columns (한글 = 2).
const WRAP_COLUMNS = 30;
const MIN_SCALE = 0.85;
const EDGE_LABEL_PADDING = 8;

const columns = (text) =>
  [...text].reduce((sum, char) => sum + (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af\uff00-\uff60]/.test(char) ? 2 : 1), 0);

function wrapLabel(label) {
  const lines = [''];
  for (const word of label.split(' ')) {
    const current = lines.at(-1);
    if (current && columns(`${current} ${word}`) > WRAP_COLUMNS) lines.push(word);
    else lines[lines.length - 1] = current ? `${current} ${word}` : word;
  }
  return lines.join('<br/>');
}

/** The renderer keeps labels on one line, so wrap long quoted flowchart labels ourselves. */
export function wrapFlowchartLabels(source) {
  if (!/^\s*(?:flowchart|graph)\b/.test(source)) return source;
  return source.replace(/"([^"\n]+)"/g, (match, label) =>
    /<br|\\n|`/.test(label) ? match : `"${wrapLabel(label)}"`,
  );
}

/** Renders Mermaid source to an inline SVG figure. Throws on syntax errors and unsupported diagram types. */
export async function renderMermaidFigure(source, id) {
  // The renderer silently skips lines it cannot read; the official parser rejects them.
  await mermaid.parse(source);

  const svg = renderMermaidSVG(wrapFlowchartLabels(source), {
    bg: 'var(--diagram-bg)',
    fg: 'var(--diagram-fg)',
    line: 'var(--diagram-line)',
    accent: 'var(--diagram-accent)',
    muted: 'var(--diagram-muted)',
    surface: 'var(--diagram-surface)',
    border: 'var(--diagram-border)',
    font: 'Inter Variable',
    transparent: true,
    padding: 8,
  });

  const scoped = svg
    // Keep the renderer's CSS and marker IDs from leaking to the page or other diagrams,
    // and drop its Google Fonts request (Inter is self-hosted).
    .replace(/<style>([\s\S]*?)<\/style>/g, (_, css) =>
      `<style>#${id} {${css.replace(/@import url\([^)]*\);/g, '').replace(/(^|\n)(\s*)svg \{/g, '$1$2& {')}}</style>`)
    .replace(/ id="([^"]+)"/g, ` id="${id}-$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${id}-$1)`)
    .replace('<svg ', `<svg id="${id}" `)
    // The renderer underestimates some edge label widths, letting text spill out of its box.
    .replace(/(<g class="edge-label"[^>]*>\s*<rect x=")([\d.]+)(" y="[\d.]+" width=")([\d.]+)/g, (_, open, x, mid, width) =>
      `${open}${Number(x) - EDGE_LABEL_PADDING}${mid}${Number(width) + EDGE_LABEL_PADDING * 2}`)
    // On narrow screens, shrink only while labels stay legible; beyond that the figure scrolls.
    .replace(/ width="([\d.]+)"([^>]*) style="/, (_, width, rest) =>
      ` width="${width}"${rest} style="min-width:${Math.round(width * MIN_SCALE)}px;`);

  return `<figure class="mermaid-diagram" role="group" aria-label="다이어그램" tabindex="0">${scoped}</figure>`;
}

/** Sätteri mdast plugin: replaces ```mermaid code blocks before syntax highlighting runs. */
export function mermaidPlugin() {
  return () => {
    let count = 0;
    return {
      name: 'mermaid',
      async code(node, ctx) {
        if (node.lang !== 'mermaid') return;
        count += 1;
        const id = `mermaid-${count}`;
        try {
          // An html node is emitted verbatim; `{ rawHtml }` would be re-parsed as Markdown.
          return { type: 'html', value: await renderMermaidFigure(node.value, id) };
        } catch (cause) {
          throw new Error(`Mermaid 다이어그램 ${count}번 렌더링 실패 (${ctx.fileURL ?? '알 수 없는 파일'}): ${cause.message}`, { cause });
        }
      },
    };
  };
}
