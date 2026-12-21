let counter = 0;

/** The Helios mark: a sun rising over the basin, on a rounded square. */
export function logoSvg(size = 40): string {
  const id = `helios${++counter}`;
  return `
<svg class="logo" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
  <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb52e"/><stop offset="1" stop-color="#f57200"/></linearGradient></defs>
  <rect width="64" height="64" rx="15" fill="url(#${id})"/>
  <path d="M32 11v5M15.7 17.7l3.5 3.5M48.3 17.7l-3.5 3.5M9.5 34h4.5M50 34h4.5M12 46.5q20-9 40 0" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
  <path d="M20.5 38.5a12 12 0 1 1 23 0q-11.5-2.5-23 0Z" fill="#fff"/>
</svg>`;
}
