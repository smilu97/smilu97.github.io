type Theme = 'light' | 'dark';

const root = document.documentElement;
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const systemTheme = (): Theme => (systemDark.matches ? 'dark' : 'light');
const currentTheme = (): Theme => (root.dataset.theme as Theme | undefined) ?? systemTheme();

const GISCUS_ORIGIN = 'https://giscus.app';

function syncGiscus(): void {
  document
    .querySelector<HTMLIFrameElement>('iframe.giscus-frame')
    ?.contentWindow?.postMessage(
      { giscus: { setConfig: { theme: root.dataset.theme ?? 'preferred_color_scheme' } } },
      GISCUS_ORIGIN,
    );
}

/** Pins a theme, or returns to following the OS when the choice matches it. */
function setTheme(theme: Theme): void {
  const pinned = theme === systemTheme() ? undefined : theme;
  if (pinned) root.dataset.theme = pinned;
  else delete root.dataset.theme;
  try {
    if (pinned) localStorage.setItem('theme', pinned);
    else localStorage.removeItem('theme');
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
  syncGiscus();
}

export function initThemeToggle(): void {
  const button = document.querySelector<HTMLButtonElement>('.theme-toggle');
  if (!button) return;
  const sync = (): void => button.setAttribute('aria-pressed', String(currentTheme() === 'dark'));
  button.addEventListener('click', () => {
    setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    sync();
  });
  systemDark.addEventListener('change', sync);
  // The comment frame loads lazily, so a theme picked earlier is sent once it first reports in.
  const onGiscusReady = (event: MessageEvent): void => {
    if (event.origin !== GISCUS_ORIGIN) return;
    removeEventListener('message', onGiscusReady);
    syncGiscus();
  };
  addEventListener('message', onGiscusReady);
  sync();
  button.hidden = false;
}
