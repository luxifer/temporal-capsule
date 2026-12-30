// "Recovery link" screen shown only once after registration.
// The user must copy / keep the link and tick the box before entering.

import { el } from '../shared/dom';
import { iconSpan, makeCopyButton, notice, ornament } from './ui';

export interface RecoveryViewOptions {
  url: string;
  onContinue: () => void;
}

export function buildRecoveryView(opts: RecoveryViewOptions): HTMLElement {
  const urlCode = el(
    'code',
    { class: 'recovery-url', 'data-testid': 'recovery-url', tabindex: '0', 'aria-label': 'Personal recovery link' },
    opts.url,
  );

  const copyBtn = makeCopyButton({
    label: 'Copy recovery link',
    copiedLabel: 'Link copied ✓',
    getText: () => opts.url,
    toastMessage: 'Recovery link copied. Paste it into your notes or your password manager.',
    testId: 'recovery-copy',
    className: 'btn btn--ink btn--block',
    selectTarget: () => urlCode,
  });

  const checkbox = el('input', {
    type: 'checkbox',
    id: 'recovery-ack',
    'data-testid': 'recovery-check',
  });
  const continueBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn--wax btn--block',
      'data-testid': 'recovery-continue',
      disabled: true,
    },
    el('span', null, 'Enter the capsule'),
    iconSpan('arrowRight'),
  );
  checkbox.addEventListener('change', () => {
    continueBtn.disabled = !checkbox.checked;
  });
  continueBtn.addEventListener('click', () => {
    if (!checkbox.checked) return;
    opts.onContinue();
  });

  const card = el(
    'div',
    { class: 'parchment card form-card recovery-card', 'data-testid': 'screen-recovery' },
    el(
      'div',
      { class: 'emblem', 'aria-hidden': 'true' },
      iconSpan('key', 'emblem__icon'),
    ),
    el('p', { class: 'kicker kicker--ink' }, 'Keep this safe'),
    el('h2', { class: 'card__title hand' }, 'Your recovery link'),
    el(
      'p',
      { class: 'card__text' },
      'This personal link is the only way to get back to your space if you change phone, clear your cookies or lose your session. It will not be shown again after this screen.',
    ),
    el('div', { class: 'recovery-box' }, urlCode),
    copyBtn,
    el(
      'label',
      { class: 'check', for: 'recovery-ack' },
      checkbox,
      el('span', { class: 'check__text' }, 'I have kept my recovery link somewhere safe (notes, password manager…).'),
    ),
    notice(
      'info',
      'This link remains valid even after sealing: it gives access to the sealed page and to the archive download.',
      'lock',
    ),
    continueBtn,
    ornament(),
  );

  return el('section', { class: 'screen', 'data-testid': 'screen-recovery-wrap' }, card);
}
