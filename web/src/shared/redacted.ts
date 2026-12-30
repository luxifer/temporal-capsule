// Decorative redaction variants for the other person's memories and for the
// sealed archive before opening: crossed-out text, sealed photo under a wax
// stamp, barred audio wave. 100% DOM/CSS: no external image, no content, no
// URL, no media. Shared by the collection timeline and the archive viewer.

import { el } from './dom';
import { icon } from './icons';
import type { Kind } from './types';

export interface RedactedBodyOptions {
  /** data-testid of the container (collection timeline: "redacted-content"). */
  testId?: string;
  /** Note shown under the variant (wording varies with the screen). */
  note: string;
}

/**
 * Word widths (% of the line width) for the fake lines of writing: 4-5 short
 * words per line, each line ending before ~80 % of the width so that the
 * crossed-out strokes stay inside each word (ragged right edge like writing).
 */
const TEXT_LINES: number[][] = [
  [18, 12, 22, 14, 9],
  [10, 24, 13, 19, 11],
  [22, 11, 16, 9, 15],
  [15, 21, 12, 18],
  [12, 17, 22, 13, 8],
];

/** Bar heights (% of the wave height) of the fake waveform: purely decorative. */
const WAVE_HEIGHTS: number[] = [24, 46, 68, 38, 82, 56, 92, 44, 74, 100, 62, 86, 40, 70, 52, 88, 34, 64, 28];

function textVariant(): HTMLElement {
  const lines = el('div', { class: 'redacted-text__lines' });
  TEXT_LINES.forEach((words) => {
    const line = el('span', { class: 'redacted-text__line' });
    words.forEach((width) => {
      line.appendChild(el('span', { class: 'redacted-text__word', style: `width: ${width}%` }));
    });
    lines.appendChild(line);
  });
  return el(
    'div',
    { class: 'redacted redacted--text', 'aria-hidden': 'true' },
    lines,
    el('span', { class: 'redacted-text__label' }, 'Sealed text'),
  );
}

function photoVariant(): HTMLElement {
  const frame = el(
    'div',
    { class: 'redacted-photo__frame' },
    el('span', { class: 'redacted-photo__tape' }),
    el(
      'div',
      { class: 'redacted-photo__image' },
      el('span', { class: 'redacted-photo__seal', html: icon('lock') }),
    ),
    el('span', { class: 'redacted-photo__label' }, 'Sealed photo'),
  );
  return el('div', { class: 'redacted redacted--photo', 'aria-hidden': 'true' }, frame);
}

function audioVariant(): HTMLElement {
  const wave = el('div', { class: 'redacted-audio__wave' });
  WAVE_HEIGHTS.forEach((height) => {
    wave.appendChild(el('span', { class: 'redacted-audio__bar', style: `height: ${height}%` }));
  });
  wave.appendChild(el('span', { class: 'redacted-audio__strike' }));
  return el(
    'div',
    { class: 'redacted redacted--audio', 'aria-hidden': 'true' },
    el('span', { class: 'redacted-audio__badge', html: icon('mic') }),
    wave,
    el('span', { class: 'redacted-audio__label' }, 'Sealed audio'),
  );
}

/** Builds the redacted body of a memory (variant chosen from the kind). */
export function buildRedactedBody(kind: Kind, options: RedactedBodyOptions): HTMLElement {
  const variant = kind === 'photo' ? photoVariant() : kind === 'audio' ? audioVariant() : textVariant();
  return el(
    'div',
    { class: 'entry__redacted', 'data-testid': options.testId },
    variant,
    el(
      'p',
      { class: 'redacted-note' },
      el('span', { class: 'icon-wrap', 'aria-hidden': 'true', html: icon('lock') }),
      el('span', null, options.note),
    ),
  );
}
