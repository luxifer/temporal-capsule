// Inline SVG icons (trusted constants). No external images.

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';

const PATHS: Record<string, string> = {
  text: '<path d="M5 6h14M5 11h14M5 16h9" ' + STROKE + '/>',
  photo:
    '<rect x="3.5" y="5" width="17" height="14" rx="2.5" ' +
    STROKE +
    '/><circle cx="9" cy="10" r="1.6" ' +
    STROKE +
    '/><path d="M4.5 17l4.6-4.2 3.2 2.8 2.6-2.3 4.6 4" ' +
    STROKE +
    '/>',
  audio:
    '<rect x="9" y="3.5" width="6" height="11" rx="3" ' +
    STROKE +
    '/><path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v3M8.5 21h7" ' +
    STROKE +
    '/>',
  lock:
    '<rect x="5" y="10.5" width="14" height="10" rx="2.2" ' +
    STROKE +
    '/><path d="M8 10.5V8a4 4 0 018 0v2.5M12 14.5v2.5" ' +
    STROKE +
    '/>',
  edit: '<path d="M4 20l4.2-1 10-10a2.1 2.1 0 00-3-3l-10 10L4 20zM13.8 7.2l3 3" ' + STROKE + '/>',
  trash:
    '<path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2h9.2L17.5 7M10 10.8v5M14 10.8v5" ' +
    STROKE +
    '/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2" ' + STROKE + '/><path d="M15.5 8.5v-2a2 2 0 00-2-2h-7a2 2 0 00-2 2v7a2 2 0 002 2h2" ' + STROKE + '/>',
  check: '<path d="M5 12.5l4.6 4.6L19 6.8" ' + STROKE + '/>',
  download: '<path d="M12 4v11M7.5 11l4.5 4.5L16.5 11M5 19.5h14" ' + STROKE + '/>',
  clock: '<circle cx="12" cy="12" r="8.2" ' + STROKE + '/><path d="M12 7.5V12l3 2" ' + STROKE + '/>',
  link: '<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1.2 1.2M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1.2-1.2" ' + STROKE + '/>',
  retry: '<path d="M19.5 12a7.5 7.5 0 11-2.2-5.3M19.5 4.5v4h-4" ' + STROKE + '/>',
  warning: '<path d="M12 4.2l8.6 15H3.4L12 4.2zM12 10v4.2M12 17h.01" ' + STROKE + '/>',
  key: '<circle cx="8.5" cy="15.5" r="3.6" ' + STROKE + '/><path d="M11.2 13L19 5.2M15.2 9l2.4 2.4M17.4 6.8l2.3 2.3" ' + STROKE + '/>',
  cloud: '<path d="M7.5 18.5h9.8a3.7 3.7 0 00.5-7.4 5.5 5.5 0 00-10.6-1.5A4.4 4.4 0 007.5 18.5z" ' + STROKE + '/>',
  hourglass: '<path d="M7 4h10M7 20h10M8 4c0 4 1.5 5.6 4 8-2.5 2.4-4 4-4 8M16 4c0 4-1.5 5.6-4 8 2.5 2.4 4 4 4 8" ' + STROKE + '/>',
  arrowRight: '<path d="M5 12h14M13.5 6.5L19 12l-5.5 5.5" ' + STROKE + '/>',
  arrowLeft: '<path d="M19 12H5M10.5 6.5L5 12l5.5 5.5" ' + STROKE + '/>',
  close: '<path d="M6 6l12 12M18 6L6 18" ' + STROKE + '/>',
  mic: '<rect x="9" y="3.5" width="6" height="11" rx="3" ' + STROKE + '/><path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v3M8.5 21h7" ' + STROKE + '/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" ' + STROKE + '/>',
  play: '<path d="M8 5.5l10 6.5-10 6.5v-13z" ' + STROKE + '/>',
  drive: '<path d="M4 15l2.6-8.5h10.8L20 15v4H4v-4zM4 15h16M7.5 17h.01M11 17h.01" ' + STROKE + '/>',
  sparkle: '<path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9L12 3.5zM18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" ' + STROKE + '/>',
};

export type IconName = keyof typeof PATHS;

/** Returns the SVG markup (trusted string) of an icon. */
export function icon(name: string, className = 'icon'): string {
  const body = PATHS[name] ?? PATHS.sparkle;
  return `<svg class="${className}" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Creates a decorative span element containing the icon (trusted content). */
export function iconEl(name: string, className = 'icon'): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'icon-wrap';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = icon(name, className);
  return span;
}
