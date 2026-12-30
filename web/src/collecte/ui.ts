// Small UI components shared by the collection screens.

import { copyText, el, toast, type Attrs } from '../shared/dom';
import { formatLongDate } from '../shared/format';
import { icon } from '../shared/icons';

export function iconSpan(name: string, className = 'icon-wrap'): HTMLSpanElement {
  return el('span', { class: className, 'aria-hidden': 'true', html: icon(name) });
}

export function notice(
  kind: 'info' | 'ok' | 'warn' | 'error',
  text: string,
  iconName?: string,
  attrs?: Attrs,
): HTMLElement {
  const ic = iconName ?? (kind === 'error' || kind === 'warn' ? 'warning' : kind === 'ok' ? 'check' : 'sparkle');
  const node = el('div', { class: `notice notice--${kind}`, ...attrs });
  node.appendChild(iconSpan(ic));
  node.appendChild(el('span', null, text));
  return node;
}

export function absoluteUrl(url: string): string {
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return url;
  }
}

export interface CopyButtonOptions {
  label: string;
  copiedLabel?: string;
  getText: () => string;
  toastMessage?: string;
  testId?: string;
  className?: string;
  selectTarget?: () => HTMLElement | null;
  disabled?: boolean;
}

/** "Copy" button with visual feedback (label + toast) and manual fallback. */
export function makeCopyButton(opts: CopyButtonOptions): HTMLButtonElement {
  const labelSpan = el('span', { 'data-label-text': '' }, opts.label);
  const btn = el(
    'button',
    {
      type: 'button',
      class: opts.className ?? 'btn btn--ghost btn--small',
      'data-testid': opts.testId,
      disabled: opts.disabled,
    },
    iconSpan('copy'),
    labelSpan,
  );
  let resetTimer: number | undefined;
  btn.addEventListener('click', async () => {
    const ok = await copyText(opts.getText());
    const iconWrap = btn.querySelector<HTMLElement>('.icon-wrap');
    if (ok) {
      labelSpan.textContent = opts.copiedLabel ?? 'Copied ✓';
      if (iconWrap) iconWrap.innerHTML = icon('check');
      btn.classList.add('is-copied');
      toast(opts.toastMessage ?? 'Copied to clipboard.', 'success');
    } else {
      toast('Copy failed. Select the text and copy it manually.', 'error');
      const target = opts.selectTarget?.();
      if (target) {
        try {
          const range = document.createRange();
          range.selectNodeContents(target);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        } catch {
          /* ignore */
        }
      }
    }
    if (resetTimer) window.clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => {
      labelSpan.textContent = opts.label;
      if (iconWrap) iconWrap.innerHTML = icon('copy');
      btn.classList.remove('is-copied');
    }, 2400);
  });
  return btn;
}

export function ornament(extraClass = ''): HTMLElement {
  return el('div', { class: `ornament ${extraClass}`.trim(), 'aria-hidden': 'true' }, '✦');
}

/** "The capsule will open on … (local time)" line + variant if the time has passed. */
export function openingNotes(openAt: string, localTz: string): HTMLElement {
  const wrap = el('div', { class: 'opening-notes' });
  wrap.appendChild(
    el(
      'p',
      { class: 'opening-notes__line', 'data-cd-note': 'before' },
      `Scheduled to open on ${formatLongDate(openAt, localTz)} (local time).`,
    ),
  );
  wrap.appendChild(
    el(
      'p',
      { class: 'opening-notes__line opening-notes__line--now', 'data-cd-note': 'opened', hidden: true },
      'The opening date has been reached: it is time to open the capsule.',
    ),
  );
  return wrap;
}
