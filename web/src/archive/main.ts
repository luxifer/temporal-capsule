// Sealed archive viewer (web/dist/archive.html).
// Reads window.__CAPSULE_ARCHIVE__ (data.js) and makes NO network calls.
// Before openingAt: everything is redacted (name, date/time + time zone, kind) and
// no media is loaded. From openingAt onward (device clock),
// memories are revealed without reloading.

import '../styles/base.css';
import '../styles/cards.css';
import '../styles/archive.css';
import '../styles/redacted.css';

import { computeCountdown, parseInstant } from '../shared/countdown';
import { createCountdownEl, updateCountdownNodes } from '../shared/countdown-ui';
import { clear, el } from '../shared/dom';
import {
  detectTimezone,
  formatDurationMs,
  formatEntryDate,
  formatLongDate,
  initials,
  kindLabel,
  normalizeKind,
  timezoneLabel,
  timezoneTitle,
} from '../shared/format';
import { icon } from '../shared/icons';
import type { ArchiveData, Kind } from '../shared/types';
import { buildRedactedBody } from '../shared/redacted';
import { waxSealHtml } from '../shared/wax';

interface NormEntry {
  id: string;
  kind: Kind;
  body: string;
  caption: string;
  createdAt: string;
  timezone: string;
  author: string;
  media: string | null;
  mediaMime: string;
  durationMs: number | null;
}

type Mode = 'error' | 'sealed' | 'opened';

const appRoot = document.getElementById('archive-app');

function iconSpan(name: string): HTMLSpanElement {
  return el('span', { class: 'icon-wrap', 'aria-hidden': 'true', html: icon(name) });
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseDurationMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** Strictly relative media path (no scheme, no parent directory traversal). */
function mediaSrc(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return null;
  const cleaned = trimmed.replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.split('/').some((seg) => seg === '..')) return null;
  return `./${cleaned}`;
}

function readArchive(): ArchiveData | null {
  const raw = window.__CAPSULE_ARCHIVE__;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw;
}

function normalizeEntries(data: ArchiveData): NormEntry[] {
  const list = Array.isArray(data.entries) ? data.entries : [];
  const entries: NormEntry[] = [];
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    const kind = normalizeKind(raw.kind);
    const authorObj = raw.author as { name?: unknown } | string | null | undefined;
    let author = 'Unknown author';
    if (typeof authorObj === 'string' && authorObj.trim()) author = authorObj.trim();
    else if (authorObj && typeof authorObj === 'object' && typeof authorObj.name === 'string' && authorObj.name.trim()) {
      author = authorObj.name.trim();
    }
    const text = textOf(raw.text);
    const captionRaw = textOf(raw.caption).trim();
    entries.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : `entry-${index}`,
      kind,
      body: kind === 'text' ? text : '',
      caption: kind === 'text' ? '' : captionRaw || text.trim(),
      createdAt: textOf(raw.createdAt),
      timezone: textOf(raw.timezone),
      author,
      media: mediaSrc(raw.media),
      mediaMime: textOf(raw.mediaMime),
      durationMs: kind === 'audio' ? parseDurationMs(raw.durationMs) : null,
    });
  });
  entries.sort((a, b) => {
    const ta = parseInstant(a.createdAt);
    const tb = parseInstant(b.createdAt);
    const va = Number.isFinite(ta) ? ta : Number.POSITIVE_INFINITY;
    const vb = Number.isFinite(tb) ? tb : Number.POSITIVE_INFINITY;
    if (va !== vb) return va - vb;
    return a.id.localeCompare(b.id);
  });
  return entries;
}

// ---------------------------------------------------------------- shared elements

function kindBadge(kind: Kind): HTMLElement {
  const iconName = kind === 'text' ? 'text' : kind === 'photo' ? 'photo' : 'audio';
  return el(
    'span',
    { class: `kind-badge kind-badge--${kind}` },
    iconSpan(iconName),
    el('span', null, kindLabel(kind)),
  );
}

function headBlock(entry: NormEntry): HTMLElement {
  const tz = entry.timezone;
  return el(
    'header',
    { class: 'entry__head' },
    el('span', { class: 'avatar avatar--archive', 'aria-hidden': 'true' }, initials(entry.author)),
    el(
      'div',
      { class: 'entry__byline' },
      el('p', { class: 'entry__author' }, el('span', { class: 'entry__author-name' }, entry.author)),
      el(
        'p',
        { class: 'entry__date' },
        el('time', { datetime: entry.createdAt || undefined }, formatEntryDate(entry.createdAt, tz)),
        el('span', { class: 'entry__tz', title: timezoneTitle(tz) }, ` · ${timezoneLabel(tz)}`),
      ),
    ),
    kindBadge(entry.kind),
  );
}

function redactedCard(entry: NormEntry): HTMLElement {
  // Before opening: never any text, caption or media in the DOM.
  return el(
    'article',
    {
      class: 'entry entry--sealed parchment',
      'data-testid': 'archive-redacted-card',
      'data-kind': entry.kind,
    },
    headBlock(entry),
    buildRedactedBody(entry.kind, { note: 'Content sealed until opening day.' }),
  );
}

function mediaMissing(iconName: string, text: string): HTMLElement {
  return el(
    'div',
    { class: 'media-missing media-missing--error' },
    iconSpan(iconName),
    el('span', null, text),
  );
}

function photoBlock(entry: NormEntry): HTMLElement {
  const figure = el('figure', { class: 'entry__figure' });
  if (!entry.media) {
    figure.appendChild(mediaMissing('photo', 'The photo is not available in this archive.'));
  } else {
    const img = el('img', {
      class: 'entry__img',
      src: entry.media,
      alt: entry.caption ? `Photo by ${entry.author}: ${entry.caption}` : `Photo by ${entry.author}`,
      loading: 'lazy',
      decoding: 'async',
      'data-testid': 'archive-photo',
    });
    img.addEventListener('error', () => {
      img.remove();
      figure.prepend(mediaMissing('photo', 'The photo could not be loaded from the archive.'));
    });
    figure.appendChild(img);
  }
  if (entry.caption) figure.appendChild(el('figcaption', { class: 'entry__caption' }, entry.caption));
  return figure;
}

function audioBlock(entry: NormEntry): HTMLElement {
  const wrap = el('div', { class: 'entry__audio' });
  if (!entry.media) {
    wrap.appendChild(mediaMissing('audio', 'The audio is not available in this archive.'));
  } else {
    const audio = el('audio', {
      controls: true,
      preload: 'metadata',
      src: entry.media,
      class: 'audio-player',
      'data-testid': 'archive-audio',
    });
    audio.addEventListener('error', () => {
      audio.remove();
      wrap.prepend(mediaMissing('audio', 'The audio could not be loaded from the archive.'));
    });
    wrap.appendChild(audio);
    if (entry.durationMs) {
      wrap.appendChild(el('p', { class: 'entry__meta' }, `Duration: ${formatDurationMs(entry.durationMs)}`));
    }
  }
  if (entry.caption) wrap.appendChild(el('p', { class: 'entry__caption' }, entry.caption));
  return wrap;
}

function openedCard(entry: NormEntry, index: number, animate: boolean): HTMLElement {
  const card = el('article', {
    class: `entry entry--opened entry--${entry.kind} parchment${animate ? ' entry--reveal' : ''}`,
    'data-testid': 'archive-entry-card',
    'data-kind': entry.kind,
  });
  if (animate) {
    (card as HTMLElement).style.setProperty('--reveal-index', String(Math.min(index, 12)));
  }
  card.appendChild(headBlock(entry));
  const body = el('div', { class: 'entry__body' });
  if (entry.kind === 'text') {
    body.appendChild(
      el(
        'p',
        { class: 'entry__text', 'data-testid': 'archive-text' },
        entry.body.trim() ? entry.body : 'This memory is empty.',
      ),
    );
  } else if (entry.kind === 'photo') {
    body.appendChild(photoBlock(entry));
  } else {
    body.appendChild(audioBlock(entry));
  }
  card.appendChild(body);
  return card;
}

// ---------------------------------------------------------------- application

class ArchiveApp {
  private readonly root: HTMLElement;
  private readonly data: ArchiveData | null;
  private readonly entries: NormEntry[];
  private readonly openingMs: number;
  private readonly localTz: string;
  private contentEl!: HTMLElement;
  private announcer!: HTMLElement;
  private mode: Mode = 'error';
  private openedAtMs = 0;

  constructor(root: HTMLElement) {
    this.root = root;
    this.localTz = detectTimezone();
    this.data = readArchive();
    this.entries = this.data ? normalizeEntries(this.data) : [];
    this.openingMs = this.data ? parseInstant(this.data.openingAt) : NaN;
    this.openedAtMs = 0;
  }

  start(): void {
    clear(this.root);
    this.root.classList.add('archive');
    this.root.dataset.state = 'sealed';

    const head = this.buildHeader();
    this.contentEl = el('div', { class: 'archive__content', id: 'archive-content' });
    this.announcer = el('div', {
      class: 'visually-hidden',
      role: 'status',
      'aria-live': 'polite',
      'data-testid': 'archive-announcer',
    });
    const foot = el(
      'footer',
      { class: 'archive__foot' },
      el('div', { class: 'ornament', 'aria-hidden': 'true' }, '✦'),
      el(
        'p',
        null,
        'This archive is self-contained: it works without a network, without a password and without a server.',
      ),
    );
    this.root.appendChild(el('div', { class: 'archive__bg', 'aria-hidden': 'true' }));
    this.root.appendChild(el('main', { class: 'archive__main' }, head, this.contentEl, foot, this.announcer));

    if (!this.data || !Number.isFinite(this.openingMs)) {
      this.mode = 'error';
      this.root.dataset.state = 'error';
      this.renderError();
      return;
    }

    const cd = computeCountdown(this.openingMs, Date.now());
    if (cd.opened) {
      this.mode = 'opened';
      this.openedAtMs = this.openingMs;
      this.renderOpened(false);
    } else {
      this.mode = 'sealed';
      this.renderSealed();
    }

    window.setInterval(() => this.tick(), 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.tick();
    });
    window.addEventListener('focus', () => this.tick());
  }

  private buildHeader(): HTMLElement {
    const data = this.data;
    const title = data && typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '';
    let titleEl: HTMLElement;
    if (title) {
      titleEl = el('h1', { class: 'archive__title' }, title);
    } else {
      titleEl = el(
        'h1',
        { class: 'archive__title' },
        'The ',
        el('span', { class: 'hand archive__title-accent' }, 'December 2027'),
        ' capsule',
      );
    }
    const metaParts: string[] = [];
    if (data && typeof data.sealedAt === 'string' && Number.isFinite(parseInstant(data.sealedAt))) {
      metaParts.push(`Sealed on ${formatLongDate(data.sealedAt, this.localTz)}`);
    }
    const count = this.entries.length;
    metaParts.push(`${count} ${count > 1 ? 'memories' : 'memory'}`);
    return el(
      'header',
      { class: 'archive__head' },
      el(
        'p',
        { class: 'kicker archive__kicker' },
        el('span', { 'aria-hidden': 'true' }, '✦'),
        ' Temporal Capsule ',
        el('span', { 'aria-hidden': 'true' }, '✦'),
      ),
      titleEl,
      el('p', { class: 'archive__meta' }, metaParts.join(' · ')),
    );
  }

  private renderError(): void {
    clear(this.contentEl);
    this.contentEl.appendChild(
      el(
        'section',
        { class: 'parchment card archive-error', 'data-testid': 'archive-error', role: 'alert' },
        el('p', { class: 'kicker kicker--ink' }, 'Unreadable archive'),
        el('h2', { class: 'card__title hand' }, 'The archive data is missing or invalid'),
        el(
          'p',
          { class: 'card__text' },
          'The data.js file could not be read, or the opening date is invalid. As a precaution, no memories are displayed. Check that the archive was copied in full (folder, assets, data.js and media).',
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- before opening

  private renderSealed(): void {
    clear(this.contentEl);
    this.root.dataset.state = 'sealed';
    const count = this.entries.length;

    const scroll = el(
      'div',
      { class: 'parchment torn archive-scroll' },
      el('p', { class: 'kicker kicker--ink archive-scroll__kicker' }, 'Sealed archive'),
      el('h2', { class: 'archive-scroll__title hand' }, 'To be opened in December 2027'),
      el(
        'p',
        { class: 'archive-scroll__lead' },
        'Two voices, memories kept safe under the same seal. The letter will only open on the appointed day.',
      ),
      el('div', {
        class: 'archive-scroll__seal',
        html: waxSealHtml({
          size: 152,
          className: 'wax-seal--hero',
          pathId: 'archive-sealed-seal',
          label: 'Wax seal — to open in december 2027',
        }),
      }),
      el(
        'div',
        { class: 'archive-countdown' },
        el('p', { class: 'countdown-label' }, 'Opening in'),
        createCountdownEl('countdown--hero', 'archive-countdown'),
        el(
          'p',
          { class: 'archive-countdown__note', 'data-cd-note': 'before' },
          `The capsule will open on ${formatLongDate(
            this.data?.openingAt as string,
            this.localTz,
          )} (${timezoneLabel(this.localTz)}).`,
        ),
        el(
          'p',
          { class: 'archive-countdown__note archive-countdown__note--now', 'data-cd-note': 'opened', hidden: true },
          'The time has come: the capsule is about to open.',
        ),
      ),
    );

    const section = el(
      'section',
      { class: 'archive-list-section', 'aria-labelledby': 'sealed-list-title' },
      el(
        'div',
        { class: 'section-head' },
        el('h2', { class: 'section-title', id: 'sealed-list-title' }, 'Memories in waiting'),
        el('p', { class: 'section-sub' }, `${count} ${count > 1 ? 'sealed memories' : 'sealed memory'}`),
      ),
      el(
        'p',
        { class: 'archive-redacted-explain' },
        'Before the opening, only the first name, the date and the kind of each memory are visible. The content, photos and audio remain sealed.',
      ),
    );

    const list = el('ol', {
      class: 'timeline__list archive-list',
      'data-testid': 'sealed-list',
      'aria-labelledby': 'sealed-list-title',
    });
    if (count === 0) {
      list.appendChild(
        el(
          'li',
          { class: 'timeline__empty parchment parchment--soft' },
          el('p', { class: 'timeline__empty-title hand' }, 'No memories in this capsule'),
          el('p', { class: 'timeline__empty-text' }, 'The capsule was sealed with no content.'),
        ),
      );
    } else {
      for (const entry of this.entries) {
        list.appendChild(el('li', { class: 'timeline__item' }, redactedCard(entry)));
      }
    }
    section.appendChild(list);
    this.contentEl.appendChild(el('div', { class: 'torn-wrap archive-scroll-wrap' }, scroll));
    this.contentEl.appendChild(section);
    this.tick();
  }

  // ---------------------------------------------------------------- after opening

  private reveal(): void {
    this.mode = 'opened';
    this.openedAtMs = Date.now();
    this.renderOpened(true);
    this.announcer.textContent =
      'The capsule is open. All memories are now revealed.';
  }

  private renderOpened(animate: boolean): void {
    clear(this.contentEl);
    this.root.dataset.state = 'opened';
    const nowTxt = formatLongDate(new Date(this.openedAtMs || Date.now()).toISOString(), this.localTz);
    const count = this.entries.length;

    const banner = el(
      'section',
      { class: 'archive-opened-banner parchment parchment--soft' },
      el('div', {
        class: 'archive-opened-banner__seal',
        html: waxSealHtml({
          size: 86,
          pathId: 'archive-opened-seal',
          label: 'Wax seal — to open in december 2027',
        }),
      }),
      el(
        'div',
        { class: 'archive-opened-banner__text' },
        el('p', { class: 'kicker kicker--ink' }, 'The capsule is open'),
        el('h2', { class: 'archive-opened-banner__title hand' }, 'Your memories, just as they were entrusted.'),
        el(
          'p',
          { class: 'archive-opened-banner__meta' },
          `Opened on ${nowTxt} (${timezoneLabel(this.localTz)}) · ${count} ${count > 1 ? 'memories' : 'memory'}`,
        ),
      ),
    );

    const list = el('ol', {
      class: 'timeline__list archive-list archive-list--opened',
      'data-testid': 'archive-list',
      'aria-label': 'Capsule memories, in chronological order',
    });

    if (count === 0) {
      list.appendChild(
        el(
          'li',
          { class: 'timeline__empty parchment parchment--soft' },
          el('p', { class: 'timeline__empty-title hand' }, 'No memories in this capsule'),
          el('p', { class: 'timeline__empty-text' }, 'The capsule was sealed with no content.'),
        ),
      );
    } else {
      this.entries.forEach((entry, index) => {
        list.appendChild(el('li', { class: 'timeline__item' }, openedCard(entry, index, animate)));
      });
    }

    const wrap = el('section', { class: 'archive-opened', 'data-testid': 'archive-opened' }, banner, list);
    this.contentEl.appendChild(wrap);
    if (animate) {
      this.root.classList.remove('is-revealing');
      // Replay the reveal animations only once.
      void this.root.offsetWidth;
      this.root.classList.add('is-revealing');
    }
    this.tick();
  }

  // ---------------------------------------------------------------- clock

  private tick(): void {
    if (this.mode === 'error') return;
    const now = Date.now();
    const cd = computeCountdown(this.openingMs, now);
    updateCountdownNodes(this.contentEl, cd);
    const opened = cd.valid && cd.opened;
    this.contentEl.querySelectorAll<HTMLElement>('[data-cd-note="before"]').forEach((n) => {
      if (this.mode === 'sealed') n.hidden = opened;
    });
    this.contentEl.querySelectorAll<HTMLElement>('[data-cd-note="opened"]').forEach((n) => {
      if (this.mode === 'sealed') n.hidden = !opened;
    });
    if (opened && this.mode === 'sealed') {
      this.reveal();
    }
  }
}

if (appRoot) {
  const app = new ArchiveApp(appRoot);
  app.start();
}
