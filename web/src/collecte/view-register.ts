// Registration screen: first name (1-40) + IANA time zone detected via Intl.

import { el } from '../shared/dom';
import {
  detectTimezone,
  formatLongDate,
  isValidTimeZone,
  timezoneLabel,
} from '../shared/format';
import { iconSpan, notice, ornament } from './ui';

const COMMON_TIMEZONES = [
  'Europe/Paris',
  'Europe/Brussels',
  'Europe/Zurich',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Lisbon',
  'Europe/Berlin',
  'Europe/Rome',
  'America/Mexico_City',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Vancouver',
  'Africa/Casablanca',
  'Africa/Algiers',
  'Africa/Tunis',
  'Africa/Dakar',
  'Africa/Abidjan',
  'Indian/Reunion',
  'America/Guadeloupe',
  'America/Martinique',
  'Pacific/Tahiti',
  'UTC',
];

function tzDisplay(tz: string): string {
  const label = timezoneLabel(tz);
  return label.toLowerCase() === tz.toLowerCase() ? tz : `${label} (${tz})`;
}

export interface RegisterViewOptions {
  profileCount: number;
  openAt?: string;
  noticeText?: string | null;
  /** Returns an error message, or null if registration succeeded. */
  submit: (name: string, timezone: string) => Promise<string | null>;
}

export class RegisterView {
  readonly root: HTMLElement;
  private readonly opts: RegisterViewOptions;
  private timezone: string;
  private busy = false;
  private readonly nameInput: HTMLInputElement;
  private readonly errorBox: HTMLElement;
  private readonly submitBtn: HTMLButtonElement;
  private readonly tzLabelEl: HTMLElement;
  private readonly tzSelect: HTMLSelectElement;

  constructor(opts: RegisterViewOptions) {
    this.opts = opts;
    this.timezone = detectTimezone();
    const localTz = detectTimezone();

    this.errorBox = el('div', {
      class: 'notice notice--error',
      role: 'alert',
      'aria-live': 'assertive',
      'data-testid': 'register-error',
      hidden: true,
    });

    this.nameInput = el('input', {
      type: 'text',
      class: 'input',
      id: 'register-name',
      name: 'name',
      maxlength: '40',
      autocomplete: 'given-name',
      autocapitalize: 'words',
      enterkeyhint: 'done',
      spellcheck: 'false',
      placeholder: 'Camille, Mateo…',
      'aria-describedby': 'register-name-hint',
      'data-testid': 'register-name',
      required: true,
    });

    this.submitBtn = el(
      'button',
      { type: 'submit', class: 'btn btn--ink btn--block', 'data-testid': 'register-submit' },
      el('span', null, 'Start the capsule'),
      iconSpan('arrowRight'),
    );

    const placesText =
      opts.profileCount >= 1
        ? 'One person has already started the capsule. One place remains: yours.'
        : 'Two places, two voices: yours and the other person\'s.';

    this.tzLabelEl = el('span', { class: 'tz-row__value', 'data-testid': 'tz-label' }, tzDisplay(this.timezone));

    this.tzSelect = el('select', {
      class: 'input select',
      id: 'register-timezone',
      name: 'timezone',
      'data-testid': 'tz-select',
      'aria-label': 'Choose another time zone',
    });
    const zones = COMMON_TIMEZONES.includes(this.timezone)
      ? COMMON_TIMEZONES
      : [this.timezone, ...COMMON_TIMEZONES];
    for (const zone of zones) {
      if (!isValidTimeZone(zone)) continue;
      this.tzSelect.appendChild(el('option', { value: zone }, tzDisplay(zone)));
    }
    this.tzSelect.value = this.timezone;
    this.tzSelect.addEventListener('change', () => {
      if (isValidTimeZone(this.tzSelect.value)) {
        this.timezone = this.tzSelect.value;
        this.tzLabelEl.textContent = tzDisplay(this.timezone);
      }
    });

    const form = el(
      'form',
      { class: 'form', novalidate: true, 'data-testid': 'register-form' },
      this.errorBox,
      el(
        'div',
        { class: 'field' },
        el('label', { class: 'field__label', for: 'register-name' }, 'Your first name'),
        this.nameInput,
        el(
          'p',
          { class: 'field__hint', id: 'register-name-hint' },
          'It will appear next to your memories. 40 characters maximum.',
        ),
      ),
      el(
        'div',
        { class: 'tz-row' },
        iconSpan('clock'),
        el(
          'div',
          { class: 'tz-row__text' },
          el('span', { class: 'tz-row__label' }, 'Detected time zone'),
          this.tzLabelEl,
        ),
      ),
      el(
        'details',
        { class: 'tz-details' },
        el('summary', null, 'Not your time zone?'),
        el(
          'div',
          { class: 'field' },
          el('label', { class: 'field__label', for: 'register-timezone' }, 'Choose a time zone'),
          this.tzSelect,
        ),
      ),
      el(
        'p',
        { class: 'field__hint' },
        'The dates and times of your memories will be displayed in this time zone.',
      ),
      this.submitBtn,
    );

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.onSubmit();
    });
    this.nameInput.addEventListener('input', () => {
      this.nameInput.setAttribute('aria-invalid', 'false');
      this.hideError();
    });

    const card = el(
      'div',
      { class: 'parchment card form-card', 'data-testid': 'screen-register' },
      el('p', { class: 'kicker kicker--ink' }, 'Temporal Capsule · Registration'),
      el('h2', { class: 'card__title hand' }, 'Who is adding memories?'),
      opts.noticeText ? notice('info', opts.noticeText, 'sparkle') : null,
      el(
        'p',
        { class: 'card__text' },
        'This capsule collects your memories together as a pair. Write, photograph, record: you can edit or delete everything before sealing.',
      ),
      el('p', { class: 'places-line' }, iconSpan('sparkle'), el('span', null, placesText)),
      form,
      el(
        'p',
        { class: 'form-card__foot' },
        opts.openAt
          ? `The capsule will open on ${formatLongDate(opts.openAt, localTz)} (local time).`
          : 'The capsule will open on the agreed date.',
      ),
      ornament(),
    );

    this.root = el('section', { class: 'screen', 'data-testid': 'screen-register-wrap' }, card);
  }

  focusName(): void {
    try {
      this.nameInput.focus({ preventScroll: true });
    } catch {
      this.nameInput.focus();
    }
  }

  private showError(message: string): void {
    this.errorBox.textContent = '';
    this.errorBox.appendChild(iconSpan('warning'));
    this.errorBox.appendChild(el('span', null, message));
    this.errorBox.hidden = false;
  }

  private hideError(): void {
    this.errorBox.hidden = true;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.nameInput.disabled = busy;
    this.tzSelect.disabled = busy;
    this.submitBtn.disabled = busy;
    if (busy) {
      this.submitBtn.innerHTML = '';
      this.submitBtn.appendChild(el('span', { class: 'spinner', 'aria-hidden': 'true' }));
      this.submitBtn.appendChild(el('span', null, 'Registering…'));
    } else {
      this.submitBtn.innerHTML = '';
      this.submitBtn.appendChild(el('span', null, 'Start the capsule'));
      this.submitBtn.appendChild(iconSpan('arrowRight'));
    }
    this.root.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  private async onSubmit(): Promise<void> {
    if (this.busy) return;
    const name = this.nameInput.value.trim();
    if (name.length < 1 || name.length > 40) {
      this.nameInput.setAttribute('aria-invalid', 'true');
      this.showError('Enter your first name: between 1 and 40 characters.');
      this.nameInput.focus();
      return;
    }
    if (!isValidTimeZone(this.timezone)) {
      this.showError('The selected time zone is not recognised.');
      return;
    }
    this.nameInput.setAttribute('aria-invalid', 'false');
    this.hideError();
    this.setBusy(true);
    let error: string | null = null;
    try {
      error = await this.opts.submit(name, this.timezone);
    } catch {
      error = 'Registration could not be completed. Try again in a moment.';
    }
    if (error) {
      this.setBusy(false);
      this.showError(error);
    } else if (this.root.isConnected) {
      // If the screen is still there (rare case), re-enable the form.
      this.setBusy(false);
    }
  }
}
