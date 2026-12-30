// HTML rendering of the countdown (trusted static markup) and updating.
// Used by the collection (header, sealed page) and by the archive.

import type { Countdown } from './countdown';

const UNITS: Array<{ key: 'days' | 'hours' | 'minutes' | 'seconds'; label: string; plural: string }> = [
  { key: 'days', label: 'day', plural: 'days' },
  { key: 'hours', label: 'hour', plural: 'hours' },
  { key: 'minutes', label: 'minute', plural: 'minutes' },
  { key: 'seconds', label: 'second', plural: 'seconds' },
];

/** Static markup for a countdown (4 units, data in data-cd). */
export function countdownHtml(variant = '', testId = 'countdown'): string {
  const units = UNITS.map(
    (u) => `
      <div class="countdown__unit">
        <span class="countdown__num" data-cd="${u.key}">00</span>
        <span class="countdown__label" data-cd-label="${u.key}">${u.plural}</span>
      </div>`,
  ).join('<span class="countdown__sep" aria-hidden="true">:</span>');
  return `<div class="countdown ${variant}" data-testid="${testId}" data-countdown-root role="group" aria-label="Time remaining until opening">${units}</div>`;
}

/** Creates the countdown element (no innerHTML of dynamic data). */
export function createCountdownEl(variant = '', testId = 'countdown'): HTMLElement {
  const tpl = document.createElement('template');
  tpl.innerHTML = countdownHtml(variant, testId).trim();
  return tpl.content.firstElementChild as HTMLElement;
}

/** Updates all [data-cd] nodes contained in root. */
export function updateCountdownNodes(root: ParentNode, cd: Countdown): void {
  const valueFor = (key: string): string => {
    switch (key) {
      case 'days':
        return cd.days >= 100 ? String(cd.days).padStart(3, '0') : String(cd.days).padStart(2, '0');
      case 'hours':
        return String(cd.hours).padStart(2, '0');
      case 'minutes':
        return String(cd.minutes).padStart(2, '0');
      default:
        return String(cd.seconds).padStart(2, '0');
    }
  };
  for (const u of UNITS) {
    const value = cd.valid ? cd[u.key] : 0;
    root.querySelectorAll<HTMLElement>(`[data-cd="${u.key}"]`).forEach((node) => {
      const text = cd.valid ? valueFor(u.key) : '--';
      if (node.textContent !== text) node.textContent = text;
    });
    root.querySelectorAll<HTMLElement>(`[data-cd-label="${u.key}"]`).forEach((node) => {
      const label = value === 1 ? u.label : u.plural;
      if (node.textContent !== label) node.textContent = label;
    });
  }
}
