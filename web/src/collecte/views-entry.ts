// Entry screens: loading, fatal error, full capsule.

import { el } from '../shared/dom';
import { detectTimezone } from '../shared/format';
import { iconSpan, notice, openingNotes, ornament } from './ui';

export function buildLoadingView(): HTMLElement {
  return el(
    'section',
    { class: 'screen screen--center', 'data-testid': 'screen-loading', 'aria-busy': 'true' },
    el(
      'div',
      { class: 'loading-card parchment parchment--soft' },
      el('span', { class: 'spinner loading-card__spinner', 'aria-hidden': 'true' }),
      el('p', null, 'Opening the capsule…'),
    ),
  );
}

export interface FatalViewOptions {
  message: string;
  detail?: string;
  onRetry?: () => void;
}

export function buildFatalView(opts: FatalViewOptions): HTMLElement {
  const card = el(
    'div',
    { class: 'parchment card entry-card', 'data-testid': 'screen-fatal' },
    el('p', { class: 'kicker kicker--ink' }, 'Capsule link'),
    el('h2', { class: 'card__title hand' }, 'Unable to open the capsule'),
    notice('error', opts.message, 'warning', { role: 'alert' }),
  );
  if (opts.detail) card.appendChild(el('p', { class: 'card__text card__text--muted' }, opts.detail));
  if (opts.onRetry) {
    const retry = el(
      'button',
      { type: 'button', class: 'btn btn--ink btn--block', 'data-testid': 'fatal-retry' },
      iconSpan('retry'),
      el('span', null, 'Retry'),
    );
    retry.addEventListener('click', opts.onRetry);
    card.appendChild(retry);
  }
  card.appendChild(ornament());
  return el('section', { class: 'screen', 'data-testid': 'screen-fatal-wrap' }, card);
}

export interface FullViewOptions {
  sealed: boolean;
  openAt?: string;
  profileCount: number;
}

/** "Capsule full" screen: two profiles exist and this browser has no session. */
export function buildFullView(opts: FullViewOptions): HTMLElement {
  const localTz = detectTimezone();
  const card = el(
    'div',
    { class: 'parchment card entry-card', 'data-testid': 'screen-full' },
    el('p', { class: 'kicker kicker--ink' }, opts.sealed ? 'Capsule sealed' : 'Capsule full'),
    el(
      'h2',
      { class: 'card__title hand' },
      opts.sealed ? 'This capsule has already been sealed.' : 'Both places are already taken.',
    ),
    el(
      'p',
      { class: 'card__text' },
      opts.sealed
        ? 'The memories have been gathered, sealed and entrusted to the archive. It is no longer possible to add any.'
        : 'This capsule brings together two people, and both have already started adding their memories to it.',
    ),
    el(
      'div',
      { class: 'full-help' },
      el('h3', { class: 'full-help__title' }, 'Are you part of the adventure?'),
      el(
        'p',
        { class: 'card__text' },
        'Reopen your personal recovery link: it is the link you were shown when you registered. It immediately reconnects you to your space.',
      ),
      el(
        'ul',
        { class: 'full-help__list' },
        el(
          'li',
          null,
          iconSpan('key'),
          el(
            'span',
            null,
            'Open this link in this browser: your session is restored automatically, without a password.',
          ),
        ),
        el(
          'li',
          null,
          iconSpan('lock'),
          el(
            'span',
            null,
            opts.sealed
              ? 'It remains valid after sealing: it gives access to the sealed page, the archive download and the opening link.'
              : 'Keep it safe: it remains valid even after the capsule is sealed.',
          ),
        ),
        el(
          'li',
          null,
          iconSpan('warning'),
          el(
            'span',
            null,
            'Without this personal link, it is not possible to identify you again: we store neither a password nor an email address.',
          ),
        ),
      ),
    ),
  );
  if (opts.openAt) card.appendChild(openingNotes(opts.openAt, localTz));
  card.appendChild(ornament());
  return el('section', { class: 'screen', 'data-testid': 'screen-full-wrap' }, card);
}
