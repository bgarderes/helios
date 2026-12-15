let counter = 0;

/**
 * Original BASINWATCH mark: range rings, a clockwise sweep with a fading
 * trail, and two contacts. The sweep rotates via CSS (.bw-logo__sweep) and
 * stops under prefers-reduced-motion.
 */
export function logoSvg(size = 40, extraClass = ''): string {
  const id = `bwl${++counter}`;
  return `
<svg class="bw-logo ${extraClass}" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
  <defs>
    <linearGradient id="${id}g" gradientUnits="userSpaceOnUse" x1="14" y1="22" x2="32" y2="8">
      <stop offset="0" stop-color="var(--accent)" stop-opacity="0"/>
      <stop offset="1" stop-color="var(--accent)" stop-opacity=".55"/>
    </linearGradient>
    <clipPath id="${id}c"><circle cx="32" cy="32" r="27"/></clipPath>
  </defs>
  <g fill="none" stroke="var(--accent)">
    <circle cx="32" cy="32" r="27" stroke-width="1.6"/>
    <circle cx="32" cy="32" r="18" stroke-width="1" opacity=".45"/>
    <circle cx="32" cy="32" r="9" stroke-width="1" opacity=".3"/>
    <path d="M32 1.5v5M32 57.5v5M1.5 32h5M57.5 32h5" stroke-width="1.6"/>
    <path d="M32 14v36M14 32h36" stroke-width=".6" opacity=".25"/>
  </g>
  <g clip-path="url(#${id}c)">
    <g class="bw-logo__sweep">
      <path d="M32 32 L12.9 12.9 A27 27 0 0 1 32 5 Z" fill="url(#${id}g)"/>
      <line x1="32" y1="32" x2="32" y2="5" stroke="var(--accent)" stroke-width="1.6"/>
    </g>
  </g>
  <circle class="bw-logo__blip" cx="42.5" cy="20" r="2" fill="var(--accent)"/>
  <circle class="bw-logo__blip bw-logo__blip--b" cx="21" cy="40" r="1.5" fill="var(--accent)"/>
  <circle cx="32" cy="32" r="2" fill="var(--accent)"/>
</svg>`;
}
