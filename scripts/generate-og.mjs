import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import YAML from 'yaml';

const POSTS_DIR = 'src/content/posts';
const OUT_DIR = 'public/og';
const WIDTH = 1200;
const HEIGHT = 630;

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function charWidth(ch) {
  const code = ch.codePointAt(0) ?? 0;
  if (ch === ' ') return 0.28;
  if (
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
    (code >= 0x3130 && code <= 0x318f) || // Hangul jamo
    (code >= 0x4e00 && code <= 0x9fff)    // CJK
  ) {
    return 0.96;
  }
  if (/[A-ZMW@#%&]/.test(ch)) return 0.68;
  if (/[ilI1.,:;'`!|()\[\]]/.test(ch)) return 0.34;
  if (/[—–]/.test(ch)) return 0.85;
  return 0.56;
}

function measure(text) {
  let total = 0;
  for (const ch of text) total += charWidth(ch);
  return total;
}

function trimToWidth(text, maxUnits) {
  let out = '';
  let w = 0;
  for (const ch of text) {
    const cw = charWidth(ch);
    if (w + cw + 0.8 > maxUnits) break;
    out += ch;
    w += cw;
  }
  return `${out.trimEnd()}…`;
}

function wrapText(text, maxUnits, maxLines) {
  const words = text.trim().split(/\s+/);
  const lines = [];
  let current = '';

  const pushWordHard = (word) => {
    let chunk = '';
    for (const ch of word) {
      if (measure(chunk + ch) > maxUnits && chunk) {
        lines.push(chunk);
        chunk = ch;
        if (lines.length === maxLines) return '';
      } else {
        chunk += ch;
      }
    }
    return chunk;
  };

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate) <= maxUnits) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(current);
      if (lines.length === maxLines) {
        lines[maxLines - 1] = trimToWidth(`${lines[maxLines - 1]} ${word}`, maxUnits);
        return lines;
      }
      current = '';
    }

    if (measure(word) <= maxUnits) {
      current = word;
    } else {
      current = pushWordHard(word);
      if (lines.length === maxLines) {
        lines[maxLines - 1] = trimToWidth(lines[maxLines - 1], maxUnits);
        return lines;
      }
    }
  }

  if (current) {
    if (lines.length < maxLines) {
      lines.push(current);
    } else {
      lines[maxLines - 1] = trimToWidth(`${lines[maxLines - 1]} ${current}`, maxUnits);
    }
  }

  return lines;
}

function formatKoreanDate(value) {
  const date = new Date(value);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}.${month}.${day}`;
}

function renderCardSvg({ topic, title, description, footerRight, isDefault = false }) {
  const fontStack = "'Apple SD Gothic Neo', 'Noto Sans KR', 'Inter', sans-serif";
  const titleUnits = measure(title);
  const titleSize = isDefault ? 56 : titleUnits > 38 ? 44 : titleUnits > 26 ? 50 : 54;
  const titleLineHeight = Math.round(titleSize * 1.32);
  const titleMaxUnits = (WIDTH - 168) / titleSize;
  const titleLines = wrapText(title, titleMaxUnits, 3);

  const descSize = 24;
  const descLineHeight = 38;
  const descMaxUnits = (WIDTH - 168) / descSize;
  const descLines = wrapText(description, descMaxUnits, 2);

  const eyebrowY = 178;
  const titleStartY = 248 + (titleLines.length === 1 ? 18 : 0);
  const titleBottomY = titleStartY + (titleLines.length - 1) * titleLineHeight;
  const descStartY = Math.min(titleBottomY + 56, 444);

  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="84" y="${titleStartY + idx * titleLineHeight}" font-family="${fontStack}" font-size="${titleSize}" font-weight="700" fill="#191d25" letter-spacing="-1.2">${escapeXml(line)}</text>`,
    )
    .join('\n  ');

  const descSvg = descLines
    .map(
      (line, idx) =>
        `<text x="84" y="${descStartY + idx * descLineHeight}" font-family="${fontStack}" font-size="${descSize}" font-weight="400" fill="#5d6572">${escapeXml(line)}</text>`,
    )
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>
  <rect x="0" y="0" width="${WIDTH}" height="8" fill="#245ad4"/>
  <rect x="36" y="36" width="${WIDTH - 72}" height="${HEIGHT - 72}" rx="12" fill="none" stroke="#e8ecf2" stroke-width="1.5"/>

  <!-- Header Brand -->
  <g transform="translate(84, 78)">
    <svg viewBox="0 0 34 26" width="38" height="29" fill="none" stroke="#245ad4" stroke-width="3.5" stroke-linejoin="round">
      <path d="M0 16h6l5-12 6 18 6-18 4 12h7"/>
    </svg>
    <text x="50" y="23" font-family="${fontStack}" font-size="26" font-weight="700" fill="#191d25" letter-spacing="-0.6">smilu97</text>
  </g>
  <text x="${WIDTH - 84}" y="101" text-anchor="end" font-family="${fontStack}" font-size="20" font-weight="500" fill="#5d6572">smilu97.github.io</text>

  <!-- Topic Eyebrow -->
  <text x="84" y="${eyebrowY}" font-family="${fontStack}" font-size="22" font-weight="600" fill="#245ad4">${escapeXml(topic)}</text>

  <!-- Title -->
  ${titleSvg}

  <!-- Description -->
  ${descSvg}

  <!-- Footer Divider & Metadata -->
  <line x1="84" y1="518" x2="${WIDTH - 84}" y2="518" stroke="#e3e6eb" stroke-width="1.5"/>
  <text x="84" y="558" font-family="${fontStack}" font-size="21" font-weight="600" fill="#191d25">김영진 · Youngjin Kim</text>
  <text x="${WIDTH - 84}" y="558" text-anchor="end" font-family="${fontStack}" font-size="20" font-weight="500" fill="#5d6572">${escapeXml(footerRight)}</text>
</svg>`;
}

async function writePng(svg, outPath) {
  await sharp(Buffer.from(svg))
    .png({ palette: true, quality: 92, compressionLevel: 9 })
    .toFile(outPath);
  return statSync(outPath).size;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const sizes = [];

  const defaultSvg = renderCardSvg({
    topic: 'APM · 관측성 · 백엔드 엔지니어링',
    title: '김영진 기술 블로그',
    description: 'NAVER Pinpoint APM과 오프라인 매장 서비스 팩트립을 개발·운영하며 기록한 실전 엔지니어링 노트입니다.',
    footerRight: 'github.com/smilu97',
    isDefault: true,
  });
  const defaultOut = join(OUT_DIR, 'default.png');
  const defaultSize = await writePng(defaultSvg, defaultOut);
  sizes.push({ file: defaultOut, bytes: defaultSize });

  const files = readdirSync(POSTS_DIR)
    .filter((name) => name.endsWith('.md'))
    .sort();

  for (const file of files) {
    const slug = file.slice(0, -3);
    const raw = readFileSync(join(POSTS_DIR, file), 'utf8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) throw new Error(`Missing frontmatter in ${file}`);
    const fm = YAML.parse(match[1]);

    const svg = renderCardSvg({
      topic: fm.topic,
      title: fm.title,
      description: fm.description,
      footerRight: formatKoreanDate(fm.date),
    });
    const outPath = join(OUT_DIR, `${slug}.png`);
    const bytes = await writePng(svg, outPath);
    sizes.push({ file: outPath, bytes });
  }

  const min = Math.min(...sizes.map((s) => s.bytes));
  const max = Math.max(...sizes.map((s) => s.bytes));
  console.log(
    `Generated ${sizes.length} OG PNGs (${(min / 1024).toFixed(1)}KB - ${(max / 1024).toFixed(1)}KB)`,
  );
  for (const s of sizes) {
    if (s.bytes > 50 * 1024) {
      console.warn(`WARNING: ${s.file} exceeds 50KB (${(s.bytes / 1024).toFixed(1)}KB)`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
