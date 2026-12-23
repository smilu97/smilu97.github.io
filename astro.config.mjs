import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import { satteri } from '@astrojs/markdown-satteri';
import sitemap from '@astrojs/sitemap';
import YAML from 'yaml';
import { mermaidPlugin } from './src/markdown/mermaid.mjs';
import { themedImagePlugin } from './src/markdown/themed-image.mjs';

const SITE = 'https://smilu97.github.io';
const TECH_PAGE_SIZE = 8;
const LEGACY_WORK_BY_POST_ID = {
  'classpath-index': 'naver',
  'java9-service-loader': 'naver',
  'pinpoint-setup': 'naver',
};

function buildLastmodMap() {
  const map = new Map();
  let latestAll = 0;
  let latestTech = 0;
  let latestDaily = 0;
  const latestByWork = new Map();
  const techPosts = [];

  for (const file of readdirSync('./src/content/posts').filter((f) => f.endsWith('.md'))) {
    const raw = readFileSync(`./src/content/posts/${file}`, 'utf8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) continue;
    const fm = YAML.parse(match[1]);
    const date = new Date(fm.date);
    if (Number.isNaN(date.getTime())) continue;
    const ts = date.getTime();
    const iso = date.toISOString();
    const slug = file.slice(0, -3);
    map.set(`${SITE}/posts/${slug}/`, iso);
    if (ts > latestAll) latestAll = ts;
    if (fm.category === '일상') {
      if (ts > latestDaily) latestDaily = ts;
    } else {
      if (ts > latestTech) latestTech = ts;
      techPosts.push({ ts, order: fm.order ?? 0 });
    }
    const work = fm.work ?? LEGACY_WORK_BY_POST_ID[slug];
    if (work && ts > (latestByWork.get(work) ?? 0)) {
      latestByWork.set(work, ts);
    }
  }

  techPosts.sort((a, b) => b.ts - a.ts || a.order - b.order);
  const totalTechPages = Math.max(1, Math.ceil(techPosts.length / TECH_PAGE_SIZE));
  for (let page = 2; page <= totalTechPages; page += 1) {
    const firstOnPage = techPosts[(page - 1) * TECH_PAGE_SIZE];
    if (firstOnPage) {
      map.set(`${SITE}/page/${page}/`, new Date(firstOnPage.ts).toISOString());
    }
  }

  if (latestAll) {
    const allIso = new Date(latestAll).toISOString();
    map.set(`${SITE}/`, allIso);
    map.set(`${SITE}/posts/`, allIso);
  }
  if (latestTech) map.set(`${SITE}/posts/tech/`, new Date(latestTech).toISOString());
  if (latestDaily) map.set(`${SITE}/posts/daily/`, new Date(latestDaily).toISOString());
  for (const [work, ts] of latestByWork) {
    map.set(`${SITE}/work/${work}/`, new Date(ts).toISOString());
  }

  return map;
}

const lastmodByUrl = buildLastmodMap();

export default defineConfig({
  site: SITE,
  trailingSlash: 'always',
  integrations: [
    sitemap({
      serialize(item) {
        const lastmod = lastmodByUrl.get(item.url);
        if (lastmod) {
          item.lastmod = lastmod;
        }
        return item;
      },
    }),
  ],
  markdown: {
    processor: satteri({ mdastPlugins: [mermaidPlugin(), themedImagePlugin()] }),
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark-default' },
      defaultColor: false,
    },
  },
});
