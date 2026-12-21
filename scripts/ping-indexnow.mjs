import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOST = 'smilu97.github.io';
const SITE = `https://${HOST}`;
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

export function findIndexNowKey(publicDir = 'public') {
  const candidates = readdirSync(publicDir)
    .filter((name) => /^[a-f0-9]{32}\.txt$/i.test(name))
    .sort();
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly 1 IndexNow key file in ${publicDir}, found ${candidates.length}`);
  }
  const filename = candidates[0];
  const expectedKey = filename.slice(0, -4);
  const content = readFileSync(`${publicDir}/${filename}`, 'utf8').trim();
  if (content !== expectedKey) {
    throw new Error(`IndexNow key file content mismatch for ${filename}`);
  }
  return expectedKey;
}

export function buildIndexNowPayload({ publicDir = 'public', postsDir = 'src/content/posts' } = {}) {
  const key = findIndexNowKey(publicDir);
  const slugs = readdirSync(postsDir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.slice(0, -3))
    .sort();

  const urlList = [
    `${SITE}/`,
    `${SITE}/posts/`,
    `${SITE}/posts/tech/`,
    `${SITE}/posts/daily/`,
    `${SITE}/work/bluefrog/`,
    `${SITE}/work/naver/`,
    ...slugs.map((slug) => `${SITE}/posts/${slug}/`),
  ];

  return {
    host: HOST,
    key,
    keyLocation: `${SITE}/${key}.txt`,
    urlList,
  };
}

export async function pingIndexNow(fetchImpl = fetch) {
  const payload = buildIndexNowPayload();
  const response = await fetchImpl(INDEXNOW_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();
  console.log(
    `IndexNow ping submitted ${payload.urlList.length} URLs -> HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
  );
  if (response.status !== 200 && response.status !== 202) {
    throw new Error(`IndexNow returned HTTP ${response.status}`);
  }
  return response.status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  pingIndexNow().catch((err) => {
    console.error(`IndexNow ping warning: ${err.message}`);
    process.exitCode = 1;
  });
}
