// Page shown once the capsule is sealed: ZIP download, SHA-256,
// opening link and token, countdown and reminders (Drive, SHA, teardown).

import { createCountdownEl } from '../shared/countdown-ui';
import { el } from '../shared/dom';
import {
  detectTimezone,
  formatBytes,
  formatLongDate,
  timezoneLabel,
} from '../shared/format';
import type { CapsuleState } from '../shared/types';
import { waxSealHtml } from '../shared/wax';
import { absoluteUrl, iconSpan, makeCopyButton, notice, openingNotes } from './ui';

export function buildSealedView(state: CapsuleState): HTMLElement {
  const localTz = detectTimezone();
  const tzLabel = timezoneLabel(localTz);
  const download = state.download;
  const opening = state.opening;
  const names = [state.profile?.name, state.partner?.name].filter(
    (n): n is string => typeof n === 'string' && n.trim().length > 0,
  );

  const section = el('section', {
    class: 'screen screen--sealed',
    'data-testid': 'screen-sealed',
  });

  // ---------------------------------------------------------------- hero
  const heroInner = el(
    'div',
    { class: 'parchment torn sealed-scroll' },
    el('p', { class: 'kicker kicker--ink sealed-hero__kicker' }, 'Capsule sealed'),
    el('h2', { class: 'sealed-hero__title hand' }, 'To open in December 2027'),
    el(
      'p',
      { class: 'sealed-hero__lead' },
      'The letter is folded, the seal is set. Your memories await their time.',
    ),
    el('div', {
      class: 'sealed-hero__seal',
      html: waxSealHtml({
        size: 138,
        className: 'wax-seal--hero',
        pathId: 'seal-sealed-hero',
        label: 'Wax seal: to open in december 2027',
      }),
    }),
    state.sealedAt
      ? el(
          'p',
          { class: 'sealed-hero__meta' },
          `Sealed on ${formatLongDate(state.sealedAt, localTz)} · ${tzLabel}`,
        )
      : null,
    names.length
      ? el('p', { class: 'sealed-hero__names hand' }, names.join(' & '))
      : null,
    el(
      'div',
      { class: 'sealed-hero__countdown' },
      el('p', { class: 'countdown-label', 'data-testid': 'sealed-countdown-label' }, 'Opening in'),
      createCountdownEl('countdown--sealed', 'sealed-countdown'),
    ),
    openingNotes(state.openAt, localTz),
  );
  section.appendChild(el('div', { class: 'torn-wrap sealed-hero' }, heroInner));

  // ---------------------------------------------------------------- 1. archive
  const dlCard = el(
    'section',
    { class: 'parchment card sealed-card', 'data-testid': 'sealed-download' },
    el('p', { class: 'kicker kicker--ink' }, '1 · The archive'),
    el('h3', { class: 'card__title' }, 'Download the capsule'),
  );

  if (download && download.url) {
    const absUrl = absoluteUrl(download.url);
    // The API provides the file name and URL: nothing is hardcoded on the client.
    // Fallback (should the field ever be missing): last segment of the URL.
    const filename =
      download.filename || decodeURIComponent(new URL(absUrl).pathname.split('/').filter(Boolean).pop() || 'capsule.zip');
    dlCard.appendChild(
      el(
        'p',
        { class: 'card__text' },
        'The ZIP archive contains all the memories, media and the standalone opening page. It downloads without a password: the link is secret, keep it safe.',
      ),
    );
    dlCard.appendChild(
      el(
        'p',
        { class: 'sealed-file' },
        iconSpan('lock'),
        el('span', { class: 'sealed-file__name', 'data-testid': 'download-filename' }, filename),
        typeof download.sizeBytes === 'number'
          ? el('span', { class: 'sealed-file__size', 'data-testid': 'download-size' }, ` · ${formatBytes(download.sizeBytes)}`)
          : null,
      ),
    );
    const link = el(
      'a',
      {
        class: 'btn btn--wax btn--block sealed-download__btn',
        href: absUrl,
        download: filename,
        rel: 'noopener',
        'data-testid': 'download-zip',
      },
      iconSpan('download'),
      el('span', null, 'Download the ZIP'),
    );
    dlCard.appendChild(link);
    dlCard.appendChild(
      makeCopyButton({
        label: 'Copy download link',
        copiedLabel: 'Link copied ✓',
        getText: () => absUrl,
        toastMessage: 'Download link copied. It can be used to retrieve the ZIP without a password.',
        testId: 'copy-download-link',
        className: 'btn btn--ghost btn--block',
      }),
    );

    if (download.sha256) {
      const hashCode = el('code', { class: 'hash', 'data-testid': 'sha256', tabindex: '0' }, download.sha256);
      dlCard.appendChild(
        el(
          'div',
          { class: 'hash-block' },
          el('p', { class: 'field__label hash-block__label' }, 'SHA-256 fingerprint of the archive'),
          hashCode,
          makeCopyButton({
            label: 'Copy SHA-256 fingerprint',
            copiedLabel: 'Fingerprint copied ✓',
            getText: () => download.sha256,
            toastMessage: 'SHA-256 fingerprint copied.',
            testId: 'copy-sha',
            className: 'btn btn--ghost btn--small hash-block__copy',
            selectTarget: () => hashCode,
          }),
        ),
      );
    } else {
      dlCard.appendChild(
        notice('warn', 'The SHA-256 fingerprint is not provided. Verify the archive before storing it.', 'warning'),
      );
    }
  } else {
    dlCard.appendChild(
      notice(
        'warn',
        'The download information is not available yet. Reload the page in a moment; your access remains valid through your recovery link.',
        'warning',
        { 'data-testid': 'download-missing' },
      ),
    );
  }
  section.appendChild(dlCard);

  // ---------------------------------------------------------------- 2. opening
  const openCard = el(
    'section',
    { class: 'parchment card sealed-card', 'data-testid': 'sealed-opening' },
    el('p', { class: 'kicker kicker--ink' }, '2 · Opening'),
    el('h3', { class: 'card__title' }, 'The opening link'),
  );

  if (opening && (opening.url || opening.token)) {
    openCard.appendChild(
      el(
        'p',
        { class: 'card__text' },
        'The opening page is standalone: it works without a connection and without a password. Before the appointed time, it only shows redacted memories.',
      ),
    );
    const rows = el('div', { class: 'open-rows' });

    if (opening.url) {
      const urlText = opening.url;
      const urlValue = /^https?:\/\//i.test(urlText)
        ? el(
            'a',
            {
              class: 'open-link',
              href: urlText,
              target: '_blank',
              rel: 'noopener noreferrer',
              'data-testid': 'opening-url',
            },
            urlText,
          )
        : el('code', { class: 'open-code', 'data-testid': 'opening-url', tabindex: '0' }, urlText);
      rows.appendChild(
        el(
          'div',
          { class: 'open-row' },
          el('span', { class: 'open-row__label' }, 'Opening URL'),
          el(
            'div',
            { class: 'open-row__value' },
            urlValue,
            makeCopyButton({
              label: 'Copy',
              copiedLabel: 'Copied ✓',
              getText: () => urlText,
              toastMessage: 'Opening link copied.',
              testId: 'copy-opening-url',
              className: 'btn btn--ghost btn--small open-row__copy',
            }),
          ),
        ),
      );
    }

    if (opening.token) {
      const tokenText = opening.token;
      const tokenCode = el('code', { class: 'open-code', 'data-testid': 'opening-token', tabindex: '0' }, tokenText);
      rows.appendChild(
        el(
          'div',
          { class: 'open-row' },
          el('span', { class: 'open-row__label' }, 'Opening token'),
          el(
            'div',
            { class: 'open-row__value' },
            tokenCode,
            makeCopyButton({
              label: 'Copy',
              copiedLabel: 'Copied ✓',
              getText: () => tokenText,
              toastMessage: 'Opening token copied.',
              testId: 'copy-opening-token',
              className: 'btn btn--ghost btn--small open-row__copy',
              selectTarget: () => tokenCode,
            }),
          ),
        ),
      );
    }

    openCard.appendChild(rows);
    openCard.appendChild(
      el(
        'p',
        { class: 'field__hint sealed-opening__hint' },
        `Keep this link with the archive: it will give access to the memories from ${formatLongDate(
          state.openAt,
          localTz,
        )} (${tzLabel}).`,
      ),
    );
  } else {
    openCard.appendChild(
      notice(
        'warn',
        'The opening link is not available yet. Reload the page in a moment.',
        'warning',
        { 'data-testid': 'opening-missing' },
      ),
    );
  }
  section.appendChild(openCard);

  // ---------------------------------------------------------------- 3. reminders
  const reminders: Array<{ icon: string; text: string }> = [
    {
      icon: 'drive',
      text: 'Store the ZIP archive on the shared Drive, in the place you agreed on together.',
    },
    {
      icon: 'check',
      text: 'Check that the SHA-256 fingerprint of the uploaded file matches the one shown above exactly.',
    },
    {
      icon: 'key',
      text: 'Keep the opening link and token somewhere safe (along with your recovery link).',
    },
    {
      icon: 'trash',
      text: 'Once the backup has been checked and the opening prepared, tear down the capsule (teardown).',
    },
  ];
  const reminderCard = el(
    'section',
    { class: 'parchment card sealed-card', 'data-testid': 'sealed-reminders' },
    el('p', { class: 'kicker kicker--ink' }, '3 · After sealing'),
    el('h3', { class: 'card__title' }, 'Do not lose the key'),
    el(
      'ol',
      { class: 'reminders' },
      reminders.map((item, idx) =>
        el(
          'li',
          { class: 'reminders__item' },
          el('span', { class: 'reminders__num', 'aria-hidden': 'true' }, String(idx + 1)),
          el('span', { class: 'reminders__icon', 'aria-hidden': 'true' }, iconSpan(item.icon)),
          el('span', { class: 'reminders__text' }, item.text),
        ),
      ),
    ),
  );
  section.appendChild(reminderCard);

  section.appendChild(
    el(
      'p',
      { class: 'sealed-foot' },
      'No memory can be added, edited or deleted any more. The capsule is closed.',
    ),
  );

  return section;
}
