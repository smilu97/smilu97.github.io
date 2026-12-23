import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { imageMetadata } from 'astro/assets/utils';

const escapeAttribute = (value) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Returns a light/dark <img> pair when `foo.dark.webp` sits next to `foo.webp`, otherwise undefined.
 * CSS shows one of them, so both the OS setting and the header toggle work; <picture> media
 * queries would ignore the toggle. Lazy loading keeps the hidden one from being downloaded.
 */
export async function renderThemedImage({ url, alt, title }, publicDir = 'public') {
  if (!/^\/(?!\/)[^?#]+\.\w+$/.test(url)) return undefined;
  const darkUrl = url.replace(/(\.\w+)$/, '.dark$1');
  const pathOf = (path) => join(publicDir, decodeURI(path));
  if (!existsSync(pathOf(darkUrl))) return undefined;

  const img = async (src, theme) => {
    // Without a size, a lazy image has no height until it loads and shifts the text below it.
    const { width, height } = await imageMetadata(await readFile(pathOf(src)), src);
    const titleAttribute = title ? ` title="${escapeAttribute(title)}"` : '';
    return `<img class="only-${theme}" src="${escapeAttribute(src)}" alt="${escapeAttribute(alt ?? '')}"${titleAttribute} width="${width}" height="${height}" loading="lazy">`;
  };
  return (await img(url, 'light')) + (await img(darkUrl, 'dark'));
}

/** Sätteri mdast plugin: pairs Markdown images with their dark variants. */
export function themedImagePlugin() {
  return {
    name: 'themed-image',
    async image(node) {
      const value = await renderThemedImage(node);
      return value ? { type: 'html', value } : undefined;
    },
  };
}
