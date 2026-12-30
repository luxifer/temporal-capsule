// Wax seal in CSS + circular text in inline SVG (trusted constants).
// The same component is used in the collection, the sealing animation and the archive.

import { uid } from './dom';

export const SEAL_TEXT = 'to open in december 2027';

export interface WaxSealOptions {
  /** Size in pixels (square) or CSS expression (e.g. calc(var(--env-w) * 0.37)). */
  size?: number | string;
  /** Additional class (e.g. wax-seal--on-dark). */
  className?: string;
  /** Circular text; defaults to "to open in december 2027", repeated twice. */
  text?: string;
  /** Unique identifier for the SVG path (generated if absent). */
  pathId?: string;
  /** Accessible alternative text. */
  label?: string;
  /** Shows the year in the centre (default: 2027). Empty string to hide it. */
  year?: string;
}

/** Trusted HTML markup for a wax seal. */
export function waxSealHtml(opts: WaxSealOptions = {}): string {
  const size = opts.size ?? 120;
  const sizeCss = typeof size === 'number' ? `${size}px` : size;
  const id = opts.pathId ?? uid('seal-path');
  const text = opts.text ?? `${SEAL_TEXT} \u2022 ${SEAL_TEXT} \u2022`;
  const label = opts.label ?? `Wax seal — ${SEAL_TEXT}`;
  const year = opts.year ?? '2027';
  const classes = ['wax-seal', opts.className ?? ''].filter(Boolean).join(' ');
  return `
    <span class="${classes}" style="--seal-size:${sizeCss}" role="img" aria-label="${escapeAttr(label)}" data-testid="wax-seal">
      <span class="wax-seal__wax" aria-hidden="true">
        <span class="wax-seal__rim">
          <svg class="wax-seal__ring-text" viewBox="0 0 100 100" focusable="false" aria-hidden="true">
            <defs>
              <path id="${id}" d="M 50,50 m -36.5,0 a 36.5,36.5 0 1,1 73,0 a 36.5,36.5 0 1,1 -73,0" />
            </defs>
            <text textLength="224" lengthAdjust="spacing"><textPath href="#${id}" startOffset="0">${escapeXml(text)}</textPath></text>
          </svg>
          ${
            year
              ? `<span class="wax-seal__core"><span class="wax-seal__star">&#10022;</span><span class="wax-seal__year">${escapeXml(year)}</span></span>`
              : ''
          }
        </span>
      </span>
    </span>`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeXml(s).replace(/"/g, '&quot;');
}
