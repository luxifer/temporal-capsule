// Timeline rendering (parchment cards), drafts and the two-person
// confirmation panel. No user content is injected as HTML.

import { el } from '../shared/dom';
import {
  KIND_LABELS,
  detectTimezone,
  formatDurationMs,
  formatEntryDate,
  initials,
  normalizeKind,
  timezoneLabel,
  timezoneTitle,
} from '../shared/format';
import { icon } from '../shared/icons';
import { buildRedactedBody } from '../shared/redacted';
import type { Draft, DraftRuntime, Kind, Partner, TimelineEntry } from '../shared/types';
import { iconSpan } from './ui';

export interface MediaLookup {
  url: string;
  error?: boolean;
  loading?: boolean;
}

export interface EntryCardDeps {
  profileName: string | null;
  profileTimezone: string | null;
  locked: boolean;
  getMedia: (entry: TimelineEntry) => MediaLookup | null;
  onEdit: (entry: TimelineEntry) => void;
  onDelete: (entry: TimelineEntry) => void;
}

function kindBadge(kind: Kind): HTMLElement {
  const iconName = kind === 'text' ? 'text' : kind === 'photo' ? 'photo' : 'audio';
  return el(
    'span',
    { class: `kind-badge kind-badge--${kind}` },
    el('span', { class: 'icon-wrap', 'aria-hidden': 'true', html: icon(iconName) }),
    el('span', null, KIND_LABELS[kind]),
  );
}

function dateLine(createdAt: string, timezone: string): HTMLElement {
  return el(
    'p',
    { class: 'entry__date' },
    el('time', { datetime: createdAt }, formatEntryDate(createdAt, timezone)),
    el('span', { class: 'entry__tz', title: timezoneTitle(timezone) }, ` · ${timezoneLabel(timezone)}`),
  );
}

/** Timeline memory card (full personal memory or redacted). */
export function buildEntryCard(entry: TimelineEntry, deps: EntryCardDeps): HTMLElement {
  const kind = normalizeKind(entry.kind);
  const mine = !entry.redacted;
  const tz = entry.timezone || deps.profileTimezone || detectTimezone();
  const authorName = entry.author?.name || (mine ? deps.profileName ?? 'You' : 'The other person');
  const card = el('article', {
    class: `entry parchment ${mine ? 'entry--mine' : 'entry--sealed'}`,
    'data-testid': 'entry-card',
    'data-entry-id': entry.id,
    'data-redacted': mine ? 'false' : 'true',
    'data-kind': kind,
  });

  const avatar = el(
    'span',
    { class: `avatar ${mine ? 'avatar--me' : 'avatar--other'}`, 'aria-hidden': 'true' },
    initials(authorName || '?'),
  );
  card.appendChild(
    el(
      'header',
      { class: 'entry__head' },
      avatar,
      el(
        'div',
        { class: 'entry__byline' },
        el(
          'p',
          { class: 'entry__author' },
          el('span', { class: 'entry__author-name' }, mine ? 'You' : authorName),
        ),
        dateLine(entry.createdAt, tz),
      ),
      kindBadge(kind),
    ),
  );

  if (!mine) {
    // The other person's entry: strictly no content, no media, no URL.
    // Decorative variant per kind (crossed-out text, sealed photo, barred audio).
    card.appendChild(
      buildRedactedBody(kind, {
        testId: 'redacted-content',
        note: 'Content sealed until the capsule opens.',
      }),
    );
    return card;
  }

  const body = el('div', { class: 'entry__body' });
  const caption = (entry.text ?? '').trim();

  if (kind === 'text') {
    body.appendChild(el('p', { class: 'entry__text', 'data-testid': 'entry-text' }, entry.text ?? ''));
  } else if (kind === 'photo') {
    const figure = el('figure', { class: 'entry__figure' });
    const media = deps.getMedia(entry);
    if (!entry.mediaUrl) {
      figure.appendChild(mediaMissing('photo', 'The photo is not available.'));
    } else if (media?.url) {
      // A photo the browser cannot decode (legacy HEIC, corrupted media...) is
      // replaced by a clean parchment placeholder instead of showing the alt text.
      const img = el('img', {
        class: 'entry__img',
        alt: caption ? `Photo: ${caption}` : 'Photo deposited in the capsule',
        loading: 'lazy',
        decoding: 'async',
        'data-testid': 'entry-photo',
      });
      img.addEventListener('error', () => img.replaceWith(photoUnavailable()), { once: true });
      img.src = media.url;
      figure.appendChild(img);
    } else if (media?.error) {
      figure.appendChild(mediaMissing('photo', 'The photo could not be loaded.'));
    } else {
      figure.appendChild(mediaLoading('Loading the photo...'));
    }
    if (caption) figure.appendChild(el('figcaption', { class: 'entry__caption' }, caption));
    body.appendChild(figure);
  } else {
    const media = deps.getMedia(entry);
    const audioWrap = el('div', { class: 'entry__audio' });
    if (entry.mediaUrl && media?.url) {
      audioWrap.appendChild(
        el('audio', {
          controls: true,
          preload: 'metadata',
          src: media.url,
          class: 'audio-player',
          'data-testid': 'entry-audio',
        }),
      );
    } else if (entry.mediaUrl && media?.error) {
      audioWrap.appendChild(mediaMissing('audio', 'The audio could not be loaded.'));
    } else if (entry.mediaUrl) {
      audioWrap.appendChild(mediaLoading('Loading the audio...'));
    } else {
      audioWrap.appendChild(mediaMissing('audio', 'The audio is not available.'));
    }
    if (typeof entry.durationMs === 'number') {
      audioWrap.appendChild(
        el('p', { class: 'entry__meta' }, `Duration: ${formatDurationMs(entry.durationMs)}`),
      );
    }
    body.appendChild(audioWrap);
    if (caption) body.appendChild(el('p', { class: 'entry__caption' }, caption));
  }
  card.appendChild(body);

  if (!deps.locked) {
    const editBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn--ghost btn--small',
        'data-action': 'edit',
        'data-testid': 'entry-edit',
        'aria-label': `Edit memory (${KIND_LABELS[kind]})`,
      },
      iconSpan('edit'),
      el('span', null, 'Edit'),
    );
    editBtn.addEventListener('click', () => deps.onEdit(entry));
    const deleteBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn--ghost btn--small entry__delete',
        'data-action': 'delete',
        'data-testid': 'entry-delete',
        'aria-label': `Delete memory (${KIND_LABELS[kind]})`,
      },
      iconSpan('trash'),
      el('span', null, 'Delete'),
    );
    deleteBtn.addEventListener('click', () => deps.onDelete(entry));
    card.appendChild(el('div', { class: 'entry__actions' }, editBtn, deleteBtn));
  }
  return card;
}

function mediaMissing(iconName: string, text: string): HTMLElement {
  return el(
    'div',
    { class: 'media-missing media-missing--error' },
    iconSpan(iconName),
    el('span', null, text),
  );
}

/** Parchment placeholder replacing a photo <img> that failed to decode. */
function photoUnavailable(): HTMLElement {
  return el(
    'div',
    { class: 'media-missing media-missing--photo', 'data-testid': 'photo-unavailable' },
    iconSpan('photo'),
    el('span', null, 'Photo unavailable'),
  );
}

function mediaLoading(text: string): HTMLElement {
  return el(
    'div',
    { class: 'media-missing' },
    el('span', { class: 'spinner', 'aria-hidden': 'true' }),
    el('span', null, text),
  );
}

// ------------------------------------------------------------------ drafts

export interface DraftCardDeps {
  runtime: DraftRuntime;
  mediaUrl: string | null;
  onDelete: (draft: Draft) => void;
  onRetry: (draft: Draft) => void;
}

/** "Waiting to sync" card for a local draft. */
export function buildDraftCard(draft: Draft, deps: DraftCardDeps): HTMLElement {
  const kind = normalizeKind(draft.kind);
  const status = deps.runtime.state;
  const card = el('article', {
    class: `entry entry--mine entry--draft parchment parchment--soft draft--${status}`,
    'data-testid': 'draft-card',
    'data-draft-id': draft.id,
    'data-draft-state': status,
  });

  card.appendChild(
    el(
      'header',
      { class: 'entry__head' },
      el('span', { class: 'avatar avatar--me avatar--draft', 'aria-hidden': 'true' }, initials('You')),
      el(
        'div',
        { class: 'entry__byline' },
        el(
          'p',
          { class: 'entry__author' },
          el('span', { class: 'entry__author-name' }, 'You'),
          el('span', { class: 'draft-tag' }, 'Draft'),
        ),
        dateLine(draft.createdAt, draft.timezone || detectTimezone()),
      ),
      kindBadge(kind),
    ),
  );

  const statusRow = el('div', { class: 'draft-status', 'data-testid': 'draft-status', role: 'status' });
  if (status === 'sending') {
    statusRow.classList.add('draft-status--sending');
    statusRow.appendChild(el('span', { class: 'spinner', 'aria-hidden': 'true' }));
    statusRow.appendChild(el('span', null, 'Sending…'));
  } else if (status === 'error') {
    statusRow.classList.add('draft-status--error');
    statusRow.appendChild(iconSpan('warning'));
    statusRow.appendChild(
      el(
        'span',
        null,
        `Sending failed: ${deps.runtime.error ?? 'the server refused this memory.'}`,
      ),
    );
  } else {
    statusRow.classList.add('draft-status--pending');
    statusRow.appendChild(iconSpan('cloud'));
    statusRow.appendChild(el('span', null, 'Waiting to sync'));
    statusRow.appendChild(
      el(
        'span',
        { class: 'draft-status__hint' },
        'Kept on this device. It will be sent automatically as soon as possible.',
      ),
    );
  }
  card.appendChild(statusRow);

  const body = el('div', { class: 'entry__body' });
  const caption = (draft.text ?? '').trim();
  if (kind === 'text') {
    body.appendChild(el('p', { class: 'entry__text' }, draft.text ?? ''));
  } else if (kind === 'photo') {
    const figure = el('figure', { class: 'entry__figure' });
    if (deps.mediaUrl) {
      const img = el('img', {
        class: 'entry__img',
        alt: caption ? `Photo waiting to be sent: ${caption}` : 'Photo waiting to be sent',
        decoding: 'async',
        'data-testid': 'draft-photo',
      });
      img.addEventListener('error', () => img.replaceWith(photoUnavailable()), { once: true });
      img.src = deps.mediaUrl;
      figure.appendChild(img);
    }
    if (caption) figure.appendChild(el('figcaption', { class: 'entry__caption' }, caption));
    body.appendChild(figure);
  } else {
    const audioWrap = el('div', { class: 'entry__audio' });
    if (deps.mediaUrl) {
      audioWrap.appendChild(
        el('audio', {
          controls: true,
          preload: 'metadata',
          src: deps.mediaUrl,
          class: 'audio-player',
          'data-testid': 'draft-audio',
        }),
      );
    }
    if (typeof draft.durationMs === 'number') {
      audioWrap.appendChild(
        el('p', { class: 'entry__meta' }, `Duration: ${formatDurationMs(draft.durationMs)}`),
      );
    }
    body.appendChild(audioWrap);
    if (caption) body.appendChild(el('p', { class: 'entry__caption' }, caption));
  }
  card.appendChild(body);

  const actions = el('div', { class: 'entry__actions' });
  if (status === 'error') {
    const retry = el(
      'button',
      {
        type: 'button',
        class: 'btn btn--ink btn--small',
        'data-action': 'retry-draft',
        'data-testid': 'draft-retry',
      },
      iconSpan('retry'),
      el('span', null, 'Retry'),
    );
    retry.addEventListener('click', () => deps.onRetry(draft));
    actions.appendChild(retry);
  }
  const del = el(
    'button',
    {
      type: 'button',
      class: 'btn btn--ghost btn--small entry__delete',
      'data-action': 'delete-draft',
      'data-testid': 'draft-delete',
      disabled: status === 'sending',
    },
    iconSpan('trash'),
    el('span', null, 'Delete draft'),
  );
  del.addEventListener('click', () => deps.onDelete(draft));
  actions.appendChild(del);
  card.appendChild(actions);

  return card;
}

// ------------------------------------------------------------------ ready panel

export interface ReadyPanelDeps {
  me: boolean;
  partner: Partner | null;
  /** Is the partner ready (ready.partner returned by the API)? */
  partnerReady: boolean;
  both: boolean;
  draftsCount: number;
  readyBusy: boolean;
  sealBusy: boolean;
  onToggleReady: () => void;
  onSeal: () => void;
}

/** Two-person confirmation panel + final "Seal the capsule" button. */
export function buildReadyPanel(deps: ReadyPanelDeps): HTMLElement {
  const { me, partner, partnerReady, both, draftsCount } = deps;
  const panel = el('section', {
    class: 'parchment card ready-panel',
    'data-testid': 'ready-panel',
    'aria-labelledby': 'ready-title',
  });

  panel.appendChild(el('p', { class: 'kicker kicker--ink' }, 'Two-person confirmation'));
  panel.appendChild(el('h2', { class: 'ready-panel__title', id: 'ready-title' }, 'Ready to seal?'));
  panel.appendChild(
    el(
      'p',
      { class: 'card__text' },
      'When your memories are finished, declare yourself ready. Once you are both ready, the "Seal the capsule" button appears.',
    ),
  );

  const chip = (name: string, state: 'ready' | 'waiting' | 'absent', isMe: boolean): HTMLElement =>
    el(
      'div',
      {
        class: `ready-chip ready-chip--${state} ${isMe ? 'ready-chip--me' : ''}`.trim(),
        'data-testid': isMe ? 'ready-chip-me' : 'ready-chip-partner',
        'data-state': state,
      },
      el('span', { class: 'ready-chip__mark', 'aria-hidden': 'true', html: icon(state === 'ready' ? 'check' : 'hourglass') }),
      el(
        'div',
        { class: 'ready-chip__text' },
        el('span', { class: 'ready-chip__name' }, name),
        el(
          'span',
          { class: 'ready-chip__state' },
          state === 'ready' ? 'Ready' : state === 'waiting' ? 'Getting ready' : 'Not registered yet',
        ),
      ),
    );

  panel.appendChild(
    el(
      'div',
      { class: 'ready-pairs', 'aria-live': 'polite' },
      chip('You', me ? 'ready' : 'waiting', true),
      chip(partner ? partner.name : 'The other person', partner ? (partnerReady ? 'ready' : 'waiting') : 'absent', false),
    ),
  );

  let message: string;
  let messageTone: 'info' | 'wait' | 'ready' = 'info';
  if (draftsCount > 0) {
    messageTone = 'wait';
  } else if (both) {
    messageTone = 'ready';
  } else if (!partner) {
    messageTone = 'wait';
  } else if (partnerReady && !me) {
    messageTone = 'wait';
  } else if (me) {
    messageTone = 'wait';
  }

  if (draftsCount > 0) {
    message = `${draftsCount} ${draftsCount > 1 ? 'drafts are waiting to sync' : 'draft is waiting to sync'}. The "Ready to seal" button will be available once ${
      draftsCount > 1 ? 'your drafts have been sent' : 'your draft has been sent'
    } (or deleted).`;
  } else if (!partner) {
    message = me
      ? 'You are ready. Waiting for the second person: the capsule needs two voices before it can be sealed.'
      : 'Waiting for the second person: the capsule needs two voices before it can be sealed. Share the link to this page with the other person.';
  } else if (both) {
    message = 'You are both ready. You can seal the capsule.';
  } else if (partnerReady && !me) {
    message = `${partner.name} is ready. It is your turn to confirm once your memories are finished.`;
  } else if (me) {
    message = `Waiting for ${partner.name}… You can still withdraw your agreement as long as the capsule is not sealed.`;
  } else {
    message = `Waiting for ${partner.name}. You can add, edit or delete your memories freely.`;
  }

  const messageEl = el(
    'p',
    {
      class: `ready-panel__message ready-panel__message--${messageTone}`,
      'data-testid': 'ready-message',
    },
    draftsCount > 0
      ? iconSpan('cloud')
      : messageTone === 'ready'
        ? iconSpan('check')
        : iconSpan('hourglass'),
    el('span', null, message),
  );
  if (draftsCount > 0) messageEl.setAttribute('data-testid', 'ready-blocked-note');
  panel.appendChild(messageEl);

  const toggle = el(
    'button',
    {
      type: 'button',
      class: `btn btn--block ${me ? 'btn--ghost' : 'btn--ink'}`,
      'aria-pressed': me ? 'true' : 'false',
      'data-testid': 'ready-toggle',
      disabled: draftsCount > 0 || deps.readyBusy,
    },
    deps.readyBusy
      ? el('span', { class: 'spinner', 'aria-hidden': 'true' })
      : iconSpan(me ? 'edit' : 'check'),
    el(
      'span',
      null,
      deps.readyBusy
        ? 'Saving…'
        : me
          ? 'Withdraw my agreement (edit my memories)'
          : 'I am ready to seal',
    ),
  );
  toggle.addEventListener('click', deps.onToggleReady);
  panel.appendChild(toggle);

  if (both && draftsCount === 0) {
    const sealBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn--wax btn--block btn--seal',
        'data-testid': 'seal-button',
        disabled: deps.sealBusy,
      },
      deps.sealBusy
        ? el('span', { class: 'spinner', 'aria-hidden': 'true' })
        : el('span', { class: 'btn--seal__star', 'aria-hidden': 'true' }, '✦'),
      el('span', null, deps.sealBusy ? 'Sealing…' : 'Seal the capsule'),
    );
    sealBtn.addEventListener('click', deps.onSeal);
    panel.appendChild(
      el(
        'div',
        { class: 'ready-panel__seal' },
        el('div', { class: 'ornament', 'aria-hidden': 'true' }, '✦'),
        sealBtn,
        el(
          'p',
          { class: 'ready-panel__seal-note' },
          'This is final: the archive will be generated immediately and no memory can be changed afterwards.',
        ),
      ),
    );
  }

  return panel;
}

/** Empty state of the timeline. */
export function buildEmptyTimeline(): HTMLElement {
  return el(
    'li',
    { class: 'timeline__empty parchment parchment--soft', 'data-testid': 'timeline-empty' },
    el('span', { class: 'timeline__empty-icon', 'aria-hidden': 'true', html: icon('sparkle') }),
    el('p', { class: 'timeline__empty-title hand' }, 'The timeline is still blank'),
    el(
      'p',
      { class: 'timeline__empty-text' },
      'Add the first memory: a few words, a photo, a voice message. They will appear here, in the order of time.',
    ),
  );
}
