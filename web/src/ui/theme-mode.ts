/**
 * Manual Light / Dark / Auto theme preference. Stored in localStorage and
 * applied via `<html data-theme="light|dark">` (omitted for `auto`) without
 * inline scripts so Helios keeps strict `script-src 'self'` CSP.
 */
export type ThemeMode = 'auto' | 'light' | 'dark';

const STORE = 'helios.theme';
const ORDER: ThemeMode[] = ['auto', 'light', 'dark'];
const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

export function getThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(STORE);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function isDarkTheme(): boolean {
  const mode = getThemeMode();
  return mode === 'dark' || (mode === 'auto' && darkMedia.matches);
}

function updateMetaThemeColor(mode: ThemeMode): void {
  const dark = mode === 'dark' || (mode === 'auto' && darkMedia.matches);
  const color = document.body.classList.contains('login') ? (dark ? '#0f2136' : '#a9d7f0') : dark ? '#212327' : '#f5f2ec';
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  if (!metas.length) return;
  if (mode === 'auto') {
    for (const m of metas) {
      const wantDark = m.dataset.origMedia?.includes('dark') ?? m.media.includes('dark');
      if (m.dataset.origMedia) m.media = m.dataset.origMedia;
      m.content = document.body.classList.contains('login') ? (wantDark ? '#0f2136' : '#a9d7f0') : wantDark ? '#212327' : '#f5f2ec';
    }
    return;
  }
  for (const m of metas) {
    if (!m.dataset.origMedia && m.media) m.dataset.origMedia = m.media;
    m.removeAttribute('media');
    m.content = color;
  }
}

export function applyThemeMode(mode: ThemeMode): void {
  if (mode === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  updateMetaThemeColor(mode);
  for (const fn of listeners) fn();
}

export function applySavedTheme(): ThemeMode {
  const mode = getThemeMode();
  applyThemeMode(mode);
  return mode;
}

export function cycleThemeMode(): ThemeMode {
  const cur = getThemeMode();
  const next = ORDER[(ORDER.indexOf(cur) + 1) % ORDER.length];
  try {
    localStorage.setItem(STORE, next);
  } catch {
    /* private mode */
  }
  applyThemeMode(next);
  return next;
}

export function onThemeChange(cb: () => void): () => void {
  listeners.add(cb);
  const mqHandler = () => {
    if (getThemeMode() === 'auto') {
      updateMetaThemeColor('auto');
      cb();
    }
  };
  darkMedia.addEventListener('change', mqHandler);
  return () => {
    listeners.delete(cb);
    darkMedia.removeEventListener('change', mqHandler);
  };
}

export const THEME_LABELS: Record<ThemeMode, string> = {
  auto: 'Theme: Auto (match device)',
  light: 'Theme: Light',
  dark: 'Theme: Dark',
};

export const THEME_PATHS: Record<ThemeMode, string> = {
  auto: 'M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9ZM12 3v18',
  light: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2.5V5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3 7 7M17 17l1.7 1.7M18.7 5.3 17 7M7 17l-1.7 1.7',
  dark: 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10Z',
};
