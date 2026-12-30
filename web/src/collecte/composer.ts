// Write/edit form for a memory: Text, Photo, Audio.
// The same form is used for creating and editing (prefilled, media
// optionally replaceable).

import { confirmDialog, el, uid } from '../shared/dom';
import { icon } from '../shared/icons';
import {
  KIND_LABELS,
  detectTimezone,
  formatBytes,
  formatDurationMs,
  normalizeKind,
} from '../shared/format';
import type { Draft, Kind, TimelineEntry } from '../shared/types';
import {
  MAX_AUDIO_BYTES,
  MAX_AUDIO_MS,
  MIN_AUDIO_MS,
  MediaPreparationError,
  audioExtension,
  baseAudioMime,
  canRecordAudio,
  microphoneErrorMessage,
  pickAudioMime,
  preparePhoto,
} from './media';

export const MAX_TEXT = 5000;
export const MAX_CAPTION = 1000;

/** Discreet parchment placeholder shown instead of an <img> that cannot be decoded. */
function previewUnavailable(testId: string): HTMLElement {
  return el(
    'div',
    { class: 'media-unavailable', 'data-testid': testId },
    el('span', { class: 'icon-wrap', 'aria-hidden': 'true', html: icon('photo') }),
    el('span', null, 'Preview unavailable'),
  );
}

export interface ComposerResult {
  ok: boolean;
  message?: string;
}

export interface ComposerCallbacks {
  /** Saves a new memory as a local draft then attempts to send it. */
  onSaveDraft: (draft: Draft) => Promise<ComposerResult>;
  /** Sends the edit to an existing memory. */
  onUpdateEntry: (id: string, form: FormData) => Promise<ComposerResult>;
  /** URL (blob or API) of an entry's current media, for the preview when editing. */
  getExistingMediaUrl: (entry: TimelineEntry) => string | null;
  /** Called when the form closes (to refresh the locked state). */
  onClosed?: () => void;
}

interface PhotoDraft {
  blob: Blob;
  url: string;
  width: number;
  height: number;
  fileName: string;
  mime: string;
  compressed: boolean;
}

interface AudioDraft {
  blob: Blob;
  url: string;
  mime: string;
  durationMs: number;
}

interface RecordingSession {
  recorder: MediaRecorder;
  stream: MediaStream;
  startedAt: number;
  timer: number;
  chunks: Blob[];
  stopping: boolean;
  discard: boolean;
}

export class Composer {
  private readonly cb: ComposerCallbacks;
  private readonly token: string;
  readonly root: HTMLElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly lockNote: HTMLElement;
  private readonly body: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly tabsWrap: HTMLElement;
  private readonly tabs: Map<Kind, HTMLButtonElement> = new Map();
  private readonly editKindBadge: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly errorBox: HTMLElement;
  private readonly cancelBtn: HTMLButtonElement;
  private readonly submitBtn: HTMLButtonElement;
  private readonly form: HTMLFormElement;

  private locked = false;
  private openFlag = false;
  private mode: 'create' | 'edit' = 'create';
  private kind: Kind = 'text';
  private editing: TimelineEntry | null = null;
  private textValue = '';
  private captionValue = '';
  private photo: PhotoDraft | null = null;
  private photoBusy = false;
  private audio: AudioDraft | null = null;
  private recording: RecordingSession | null = null;
  private busy = false;
  private error: string | null = null;

  constructor(token: string, callbacks: ComposerCallbacks) {
    this.token = token;
    this.cb = callbacks;

    this.toggleBtn = el(
      'button',
      {
        type: 'button',
        class: 'composer__toggle',
        'aria-expanded': 'false',
        'aria-controls': 'composer-body',
        'data-testid': 'composer-toggle',
      },
      el('span', { class: 'composer__toggle-icon', html: icon('edit') }),
      el(
        'span',
        { class: 'composer__toggle-text' },
        el('span', { class: 'composer__toggle-title' }, 'Write a memory'),
        el('span', { class: 'composer__toggle-hint' }, 'A text, a photo, a voice…'),
      ),
      el('span', { class: 'composer__toggle-plus', 'aria-hidden': 'true' }, '+'),
    );
    this.toggleBtn.addEventListener('click', () => {
      if (this.openFlag) void this.requestClose();
      else this.openCreate();
    });

    this.lockNote = el('p', {
      class: 'composer__lock-note',
      hidden: true,
      'data-testid': 'composer-lock-note',
    });

    this.heading = el('h2', { class: 'composer__heading' }, 'New memory');

    this.editKindBadge = el('span', { class: 'composer__edit-kind', hidden: true });

    this.tabsWrap = el('div', {
      class: 'tabs',
      role: 'tablist',
      'aria-label': 'Memory type',
      'data-testid': 'composer-tabs',
    });
    (['text', 'photo', 'audio'] as Kind[]).forEach((kind) => {
      const iconName = kind === 'text' ? 'text' : kind === 'photo' ? 'photo' : 'audio';
      const tab = el(
        'button',
        {
          type: 'button',
          class: 'tab',
          role: 'tab',
          id: `composer-tab-${kind}`,
          'aria-controls': 'composer-panel',
          'aria-selected': kind === 'text' ? 'true' : 'false',
          tabindex: kind === 'text' ? '0' : '-1',
          'data-kind': kind,
          'data-testid': `tab-${kind}`,
        },
        el('span', { class: 'tab__icon', html: icon(iconName) }),
        el('span', null, KIND_LABELS[kind]),
      );
      tab.addEventListener('click', () => this.switchKind(kind));
      tab.addEventListener('keydown', (ev) => this.onTabKey(ev, kind));
      this.tabs.set(kind, tab);
      this.tabsWrap.appendChild(tab);
    });

    this.panel = el('div', {
      class: 'composer__panel',
      id: 'composer-panel',
      role: 'tabpanel',
      'aria-labelledby': 'composer-tab-text',
    });
    // Event delegation for panel actions (photo / audio),
    // whose buttons are recreated on each render.
    this.panel.addEventListener('click', (ev) => {
      const target = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-action]');
      if (!target || target.disabled || !this.panel.contains(target)) return;
      const action = target.dataset.action;
      if (action === 'start-record') {
        void this.startRecording();
      } else if (action === 'restart-record') {
        if (this.busy) return;
        this.clearAudio();
        this.error = null;
        void this.startRecording();
      } else if (action === 'stop-record') {
        this.stopRecording(false);
      } else if (action === 'remove-audio') {
        if (this.busy) return;
        this.clearAudio();
        this.error = null;
        this.renderPanel();
      } else if (action === 'remove-photo') {
        if (this.busy) return;
        this.clearPhoto();
        this.error = null;
        this.renderPanel();
      }
    });

    this.errorBox = el('div', {
      class: 'notice notice--error',
      role: 'alert',
      'aria-live': 'assertive',
      'data-testid': 'composer-error',
      hidden: true,
    });

    this.cancelBtn = el(
      'button',
      { type: 'button', class: 'btn btn--ghost', 'data-action': 'cancel' },
      'Cancel',
    );
    this.cancelBtn.addEventListener('click', () => void this.requestClose());

    this.submitBtn = el(
      'button',
      { type: 'submit', class: 'btn btn--ink', 'data-action': 'submit', 'data-testid': 'composer-submit' },
      'Add memory',
    );

    this.form = el(
      'form',
      { class: 'composer__form', novalidate: true, 'data-testid': 'composer-form' },
      this.panel,
      this.errorBox,
      el('div', { class: 'composer__actions' }, this.cancelBtn, this.submitBtn),
    );
    this.form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.onSubmit();
    });

    this.body = el(
      'div',
      { class: 'composer__body', id: 'composer-body', hidden: true },
      el(
        'div',
        { class: 'composer__head' },
        this.heading,
        el(
          'button',
          {
            type: 'button',
            class: 'icon-btn composer__close',
            'aria-label': 'Close the form',
            'data-action': 'close',
          },
          el('span', { html: icon('close') }),
        ),
      ),
      this.tabsWrap,
      this.editKindBadge,
      this.form,
    );
    const closeBtn = this.body.querySelector<HTMLButtonElement>('.composer__close');
    closeBtn?.addEventListener('click', () => void this.requestClose());

    this.root = el(
      'section',
      { class: 'composer parchment', id: 'composer', 'data-testid': 'composer', 'aria-label': 'Write a memory' },
      this.toggleBtn,
      this.lockNote,
      this.body,
    );
  }

  // ------------------------------------------------------------------ API

  get isOpen(): boolean {
    return this.openFlag;
  }

  setLocked(locked: boolean, reason = ''): void {
    this.locked = locked;
    if (locked && this.openFlag) this.close(true);
    this.toggleBtn.disabled = locked;
    this.toggleBtn.setAttribute('aria-disabled', locked ? 'true' : 'false');
    this.lockNote.hidden = !locked;
    this.lockNote.textContent = locked ? reason : '';
  }

  openCreate(): void {
    if (this.locked || this.openFlag) return;
    this.teardownMedia();
    this.resetFields();
    this.mode = 'create';
    this.kind = 'text';
    this.editing = null;
    this.show();
  }

  openEdit(entry: TimelineEntry): void {
    if (this.locked || this.busy) return;
    if (this.openFlag) this.close(true);
    this.resetFields();
    this.mode = 'edit';
    this.editing = entry;
    this.kind = normalizeKind(entry.kind);
    if (this.kind === 'text') this.textValue = entry.text ?? '';
    else this.captionValue = entry.text ?? '';
    this.show();
  }

  /** Closes the form without confirmation (after sending, locking…). */
  close(force = false): void {
    if (this.busy && !force) return;
    this.teardownMedia();
    this.resetFields();
    this.openFlag = false;
    this.body.hidden = true;
    this.root.classList.remove('is-open');
    this.toggleBtn.hidden = false;
    this.toggleBtn.setAttribute('aria-expanded', 'false');
    this.cb.onClosed?.();
  }

  private async requestClose(): Promise<void> {
    if (this.busy) return;
    if (this.isDirty()) {
      const ok = await confirmDialog({
        title: this.mode === 'edit' ? 'Discard changes?' : 'Discard this memory?',
        message: 'What you entered will not be kept.',
        confirmLabel: 'Discard',
        cancelLabel: 'Continue',
        danger: true,
      });
      if (!ok) return;
    }
    this.close(true);
  }

  private show(): void {
    this.openFlag = true;
    this.body.hidden = false;
    this.root.classList.add('is-open');
    this.toggleBtn.hidden = true;
    this.toggleBtn.setAttribute('aria-expanded', 'true');
    this.error = null;
    this.renderAll();
    try {
      this.root.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch {
      this.root.scrollIntoView();
    }
    const field = this.panel.querySelector<HTMLElement>('textarea');
    if (field) {
      try {
        field.focus({ preventScroll: true });
      } catch {
        field.focus();
      }
    }
  }

  private isDirty(): boolean {
    if (this.recording) return true;
    if (this.mode === 'edit') {
      if (this.photo || this.audio) return true;
      if (this.kind === 'text') return this.textValue !== (this.editing?.text ?? '');
      return this.captionValue !== (this.editing?.text ?? '');
    }
    return (
      this.textValue.trim().length > 0 ||
      this.captionValue.trim().length > 0 ||
      this.photo !== null ||
      this.audio !== null
    );
  }

  // ---------------------------------------------------------- rendering

  private renderAll(): void {
    this.updateChrome();
    this.updateTabs();
    this.renderPanel();
  }

  private updateChrome(): void {
    const editing = this.mode === 'edit';
    this.root.classList.toggle('composer--edit', editing);
    this.root.classList.toggle('composer--busy', this.busy);
    if (!editing) this.heading.textContent = 'New memory';
    else this.heading.textContent = 'Edit memory';

    const editKind = editing && this.editing ? KIND_LABELS[normalizeKind(this.editing.kind)] : '';
    this.editKindBadge.hidden = !editing;
    this.editKindBadge.textContent = editKind ? `Type: ${editKind}` : '';
    this.tabsWrap.hidden = editing;

    const panel = this.panel;
    if (editing) panel.setAttribute('aria-label', 'Editing memory');
    else {
      panel.setAttribute('aria-labelledby', `composer-tab-${this.kind}`);
      panel.removeAttribute('aria-label');
    }

    let submitLabel = this.mode === 'edit' ? 'Save changes' : 'Add memory';
    if (this.kind === 'text' && this.mode === 'create') submitLabel = 'Add memory';
    this.submitBtn.disabled = this.busy;
    this.cancelBtn.disabled = this.busy;
    if (this.busy) {
      this.submitBtn.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${
        this.mode === 'edit' ? 'Saving…' : 'Sending…'
      }</span>`;
    } else {
      this.submitBtn.textContent = submitLabel;
    }
    this.root.setAttribute('aria-busy', this.busy ? 'true' : 'false');
  }

  private updateTabs(): void {
    const editing = this.mode === 'edit';
    for (const [kind, tab] of this.tabs) {
      const selected = kind === this.kind;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      tab.disabled = editing;
      tab.classList.toggle('is-selected', selected);
    }
  }

  private switchKind(kind: Kind): void {
    if (this.mode === 'edit' || this.busy || kind === this.kind) return;
    if (this.recording) this.stopRecording(true);
    this.kind = kind;
    this.error = null;
    this.updateTabs();
    this.updateChrome();
    this.renderPanel();
  }

  private onTabKey(ev: KeyboardEvent, current: Kind): void {
    if (this.mode === 'edit') return;
    const order: Kind[] = ['text', 'photo', 'audio'];
    let next: Kind | null = null;
    const idx = order.indexOf(current);
    if (ev.key === 'ArrowRight') next = order[(idx + 1) % order.length];
    else if (ev.key === 'ArrowLeft') next = order[(idx + order.length - 1) % order.length];
    else if (ev.key === 'Home') next = order[0];
    else if (ev.key === 'End') next = order[order.length - 1];
    if (!next) return;
    ev.preventDefault();
    this.switchKind(next);
    this.tabs.get(next)?.focus();
  }

  private renderPanel(): void {
    const active = document.activeElement as HTMLElement | null;
    const keepFocusId = active && this.panel.contains(active) ? active.id : '';
    const selStart = active instanceof HTMLTextAreaElement ? active.selectionStart : null;
    const selEnd = active instanceof HTMLTextAreaElement ? active.selectionEnd : null;

    while (this.panel.firstChild) this.panel.removeChild(this.panel.firstChild);
    if (this.kind === 'text') this.panel.appendChild(this.buildTextPanel());
    else if (this.kind === 'photo') this.panel.appendChild(this.buildPhotoPanel());
    else this.panel.appendChild(this.buildAudioPanel());

    this.errorBox.hidden = !this.error;
    this.errorBox.textContent = this.error ?? '';

    if (keepFocusId) {
      const again = this.panel.querySelector<HTMLElement>(`#${CSS.escape(keepFocusId)}`);
      if (again) {
        again.focus({ preventScroll: true });
        if (again instanceof HTMLTextAreaElement && selStart !== null && selEnd !== null) {
          try {
            again.setSelectionRange(selStart, selEnd);
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (this.recording) this.updateRecordUi();
  }

  private counterHtml(length: number, max: number): string {
    return `<span data-counter class="${length > max * 0.9 ? 'is-near-limit' : ''}">${length} / ${max}</span>`;
  }

  private buildTextPanel(): HTMLElement {
    const editing = this.mode === 'edit';
    const label = el('label', { class: 'field__label', for: 'composer-text' }, editing ? 'Your memory' : 'Your text');
    const ta = el('textarea', {
      class: 'textarea',
      id: 'composer-text',
      name: 'text',
      rows: '7',
      maxlength: String(MAX_TEXT),
      placeholder: 'A memory, a thought, a moment…',
      'aria-describedby': 'composer-text-foot',
      'data-testid': 'composer-textarea',
      disabled: this.busy,
    });
    ta.value = this.textValue;
    ta.addEventListener('input', () => {
      this.textValue = ta.value;
      const counter = this.panel.querySelector<HTMLElement>('[data-counter]');
      if (counter) {
        counter.textContent = `${ta.value.length} / ${MAX_TEXT}`;
        counter.classList.toggle('is-near-limit', ta.value.length > MAX_TEXT * 0.9);
      }
    });
    const foot = el('div', { class: 'field__foot', id: 'composer-text-foot' });
    foot.innerHTML = `<span>Up to ${MAX_TEXT} characters.</span>${this.counterHtml(this.textValue.length, MAX_TEXT)}`;
    return el('div', { class: 'field' }, label, ta, foot);
  }

  private updateCaption(next: string): void {
    this.captionValue = next;
  }

  private buildCaptionField(labelText: string): HTMLElement {
    const label = el('label', { class: 'field__label', for: 'composer-caption' }, labelText);
    const ta = el('textarea', {
      class: 'textarea textarea--caption',
      id: 'composer-caption',
      name: 'caption',
      rows: '3',
      maxlength: String(MAX_CAPTION),
      placeholder: 'A few words to accompany this memory (optional)…',
      'aria-describedby': 'composer-caption-foot',
      'data-testid': 'composer-caption',
      disabled: this.busy,
    });
    ta.value = this.captionValue;
    ta.addEventListener('input', () => {
      this.updateCaption(ta.value);
      const counter = this.panel.querySelector<HTMLElement>('[data-caption-counter]');
      if (counter) {
        counter.textContent = `${ta.value.length} / ${MAX_CAPTION}`;
        counter.classList.toggle('is-near-limit', ta.value.length > MAX_CAPTION * 0.9);
      }
    });
    const foot = el('div', { class: 'field__foot', id: 'composer-caption-foot' });
    foot.innerHTML = `<span>Optional caption.</span><span data-caption-counter class="${
      this.captionValue.length > MAX_CAPTION * 0.9 ? 'is-near-limit' : ''
    }">${this.captionValue.length} / ${MAX_CAPTION}</span>`;
    return el('div', { class: 'field' }, label, ta, foot);
  }

  private buildPhotoPanel(): HTMLElement {
    const wrap = el('div', { class: 'field-stack' });
    const media = el('div', { class: 'media-block' });

    if (this.photoBusy) {
      media.appendChild(
        el(
          'div',
          { class: 'notice notice--info', 'data-testid': 'photo-busy' },
          el('span', { class: 'spinner', 'aria-hidden': 'true' }),
          el('span', null, 'Compressing the photo on your device…'),
        ),
      );
    }

    if (this.photo) {
      const isHeic =
        !this.photo.compressed || this.photo.mime === 'image/heic' || this.photo.mime === 'image/heif';
      let preview: HTMLElement;
      if (isHeic) {
        // Browsers cannot decode HEIC/HEIF: no <img> (no broken image, no alt text),
        // a dedicated parchment card announcing the server-side conversion instead.
        preview = el(
          'figure',
          {
            class: 'media-preview media-preview--heic',
            'data-testid': 'photo-preview',
            'data-format': this.photo.mime === 'image/heif' ? 'heif' : 'heic',
          },
          el(
            'div',
            { class: 'heic-preview', 'data-testid': 'photo-preview-heic' },
            el('span', { class: 'heic-preview__icon', 'aria-hidden': 'true', html: icon('photo') }),
            el(
              'div',
              { class: 'heic-preview__text' },
              el('p', { class: 'heic-preview__title' }, 'HEIC photo'),
              el('p', { class: 'heic-preview__sub' }, 'Will be converted to JPEG when saved'),
            ),
          ),
        );
      } else {
        const figure = el('figure', { class: 'media-preview' });
        const img = el('img', {
          class: 'media-preview__img',
          alt: 'Preview of the photo to add',
          'data-testid': 'photo-preview',
        });
        img.addEventListener(
          'error',
          () => {
            figure.classList.add('media-preview--unavailable');
            img.replaceWith(previewUnavailable('photo-preview-unavailable'));
          },
          { once: true },
        );
        img.src = this.photo.url;
        figure.appendChild(img);
        preview = figure;
      }
      const meta = this.photo.compressed
        ? `${this.photo.width} × ${this.photo.height} px · ${formatBytes(this.photo.blob.size)} · Compressed JPEG`
        : `Original HEIC photo · ${formatBytes(this.photo.blob.size)} · converted to JPEG when saved`;
      media.appendChild(preview);
      media.appendChild(
        el(
          'div',
          { class: 'media-meta' },
          el('span', { class: 'media-meta__text', 'data-testid': 'photo-meta' }, meta),
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn--ghost btn--small',
              'data-action': 'remove-photo',
              disabled: this.busy,
            },
            'Remove photo',
          ),
        ),
      );
    } else if (this.mode === 'edit' && this.editing) {
      const existingUrl = this.cb.getExistingMediaUrl(this.editing);
      if (existingUrl) {
        const figure = el('figure', { class: 'media-preview media-preview--existing' });
        const img = el('img', {
          class: 'media-preview__img',
          alt: 'Current photo',
          'data-testid': 'photo-existing',
        });
        img.addEventListener(
          'error',
          () => {
            figure.classList.add('media-preview--unavailable');
            img.replaceWith(previewUnavailable('photo-existing-unavailable'));
          },
          { once: true },
        );
        img.src = existingUrl;
        figure.appendChild(img);
        media.appendChild(figure);
      }
      media.appendChild(
        el(
          'p',
          { class: 'field__hint' },
          'Current photo. Choose a new photo below to replace it (optional).',
        ),
      );
    }

    if (!this.photo && !this.photoBusy) {
      const input = el('input', {
        type: 'file',
        accept: 'image/*',
        class: 'input input--file',
        id: 'composer-photo-input',
        'data-testid': 'photo-input',
        'aria-label': this.mode === 'edit' ? 'Replace photo' : 'Choose a photo',
        disabled: this.busy,
      });
      input.addEventListener('change', () => void this.onPhotoSelected(input));
      media.appendChild(el('div', { class: 'field' }, input));
      media.appendChild(
        el(
          'p',
          { class: 'field__hint' },
          'The photo is compressed on your device (max 2048 px, JPEG) before sending. HEIC/HEIF photos are converted to JPEG by the server. Accepted formats: JPEG, PNG, WebP, HEIC, HEIF.',
        ),
      );
    }

    wrap.appendChild(media);
    wrap.appendChild(this.buildCaptionField('Photo caption (optional)'));
    return wrap;
  }

  private buildAudioPanel(): HTMLElement {
    const wrap = el('div', { class: 'field-stack' });
    const media = el('div', { class: 'media-block media-block--audio' });
    const supported = canRecordAudio();

    if (this.recording) {
      const rec = el(
        'div',
        { class: 'recorder is-recording', 'data-testid': 'recorder', role: 'group', 'aria-label': 'Audio recording in progress' },
        el(
          'div',
          { class: 'recorder__status' },
          el('span', { class: 'recorder__dot', 'aria-hidden': 'true' }),
          el('span', { class: 'recorder__label' }, 'Recording in progress…'),
        ),
        el(
          'div',
          { class: 'recorder__time' },
          el('span', { class: 'recorder__chrono', 'data-rec-chrono': '', 'data-testid': 'rec-chrono' }, '0:00'),
          el('span', { class: 'recorder__max' }, ' / 5:00'),
        ),
        el(
          'div',
          { class: 'recorder__track', 'aria-hidden': 'true' },
          el('div', { class: 'recorder__bar', 'data-rec-bar': '' }),
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn--wax btn--block',
            'data-action': 'stop-record',
            'data-testid': 'stop-record',
          },
          el('span', { class: 'icon-wrap', html: icon('stop') }),
          el('span', null, 'Stop recording'),
        ),
        el(
          'p',
          { class: 'field__hint' },
          'Recording stops automatically at 5 minutes. You can listen to it before adding it.',
        ),
      );
      media.appendChild(rec);
    } else if (this.audio) {
      media.appendChild(
        el(
          'div',
          { class: 'audio-preview' },
          el('audio', {
            controls: true,
            preload: 'metadata',
            src: this.audio.url,
            class: 'audio-player',
            'data-testid': 'audio-preview',
          }),
          el(
            'div',
            { class: 'media-meta' },
            el(
              'span',
              { class: 'media-meta__text', 'data-testid': 'audio-meta' },
              `Duration ${formatDurationMs(this.audio.durationMs)} · ${formatBytes(this.audio.blob.size)} · ${
                this.audio.mime === 'audio/mp4' ? 'M4A' : this.audio.mime.replace('audio/', '').toUpperCase()
              }`,
            ),
          ),
          el(
            'div',
            { class: 'media-meta__actions' },
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn--ghost btn--small',
                'data-action': 'restart-record',
                disabled: this.busy,
              },
              'Record again',
            ),
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn--ghost btn--small',
                'data-action': 'remove-audio',
                disabled: this.busy,
              },
              'Delete',
            ),
          ),
        ),
      );
    } else if (this.mode === 'edit' && this.editing) {
      const existingUrl = this.cb.getExistingMediaUrl(this.editing);
      if (existingUrl) {
        media.appendChild(
          el(
            'div',
            { class: 'audio-preview' },
            el('audio', {
              controls: true,
              preload: 'metadata',
              src: existingUrl,
              class: 'audio-player',
              'data-testid': 'audio-existing',
            }),
            el(
              'p',
              { class: 'media-meta__text' },
              `Current audio${
                typeof this.editing.durationMs === 'number'
                  ? ` · ${formatDurationMs(this.editing.durationMs)}`
                  : ''
              }. Record a new audio to replace it (optional).`,
            ),
          ),
        );
      }
      if (supported) {
        media.appendChild(
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn--ghost btn--block',
              'data-action': 'start-record',
              'data-testid': 'start-record',
              disabled: this.busy,
            },
            el('span', { class: 'icon-wrap', html: icon('mic') }),
            el('span', null, this.audio ? 'Replace audio' : 'Record new audio'),
          ),
        );
      } else {
        media.appendChild(this.audioUnsupportedNotice());
      }
    } else {
      if (supported) {
        media.appendChild(
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn--ink btn--block',
              'data-action': 'start-record',
              'data-testid': 'start-record',
              disabled: this.busy,
            },
            el('span', { class: 'icon-wrap', html: icon('mic') }),
            el('span', null, 'Record an audio message'),
          ),
        );
        media.appendChild(
          el(
            'p',
            { class: 'field__hint' },
            '5 minutes maximum. Your browser will ask for microphone access; the audio stays on your device until you send it.',
          ),
        );
      } else {
        media.appendChild(this.audioUnsupportedNotice());
      }
    }

    wrap.appendChild(media);
    wrap.appendChild(this.buildCaptionField('Audio caption (optional)'));
    return wrap;
  }

  private audioUnsupportedNotice(): HTMLElement {
    return el(
      'div',
      { class: 'notice notice--warn' },
      el('span', { class: 'icon-wrap', html: icon('warning') }),
      el(
        'span',
        null,
        'Audio recording is not available in this browser. Use an up-to-date Safari or Chrome over HTTPS.',
      ),
    );
  }

  // -------------------------------------------------------------- photo

  private async onPhotoSelected(input: HTMLInputElement): Promise<void> {
    const file = input.files && input.files[0];
    if (!file || this.photoBusy) return;
    try {
      input.value = '';
    } catch {
      /* ignore */
    }
    this.error = null;
    this.photoBusy = true;
    this.renderPanel();
    try {
      const prepared = await preparePhoto(file);
      if (!this.openFlag) return;
      this.clearPhoto();
      this.photo = {
        blob: prepared.blob,
        url: URL.createObjectURL(prepared.blob),
        width: prepared.width,
        height: prepared.height,
        fileName: prepared.fileName,
        mime: prepared.mime,
        compressed: prepared.compressed,
      };
    } catch (err) {
      this.error =
        err instanceof MediaPreparationError
          ? err.message
          : 'This photo could not be prepared. Try again with another image.';
    } finally {
      this.photoBusy = false;
      if (this.openFlag) this.renderPanel();
    }
  }

  private clearPhoto(): void {
    if (this.photo) {
      URL.revokeObjectURL(this.photo.url);
      this.photo = null;
    }
  }

  // -------------------------------------------------------------- audio

  private async startRecording(): Promise<void> {
    if (this.recording || this.busy) return;
    this.error = null;
    if (!canRecordAudio()) {
      this.error = 'Audio recording is not available in this browser.';
      this.renderPanel();
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      this.error = microphoneErrorMessage(err);
      if (this.openFlag) this.renderPanel();
      return;
    }
    if (!this.openFlag) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const preferred = pickAudioMime();
    let recorder: MediaRecorder;
    try {
      recorder = preferred
        ? new MediaRecorder(stream, { mimeType: preferred, audioBitsPerSecond: 128000 })
        : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        stream.getTracks().forEach((t) => t.stop());
        this.error = 'Audio recording could not start in this browser.';
        this.renderPanel();
        return;
      }
    }

    const session: RecordingSession = {
      recorder,
      stream,
      startedAt: performance.now(),
      timer: 0,
      chunks: [],
      stopping: false,
      discard: false,
    };
    recorder.addEventListener('dataavailable', (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) session.chunks.push(ev.data);
    });
    recorder.addEventListener('error', () => {
      session.discard = false;
      this.error = 'Audio recording was interrupted. Please try again.';
      this.stopRecording(true);
    });
    recorder.addEventListener('stop', () => this.finishRecording(session));

    this.recording = session;
    try {
      recorder.start(250);
    } catch {
      this.recording = null;
      stream.getTracks().forEach((t) => t.stop());
      this.error = 'Audio recording could not start in this browser.';
      this.renderPanel();
      return;
    }
    session.timer = window.setInterval(() => this.onRecordTick(), 200);
    this.renderPanel();
    this.updateRecordUi();
  }

  private onRecordTick(): void {
    const rec = this.recording;
    if (!rec) return;
    const elapsed = performance.now() - rec.startedAt;
    if (elapsed >= MAX_AUDIO_MS) {
      this.stopRecording(false);
      return;
    }
    this.updateRecordUi();
  }

  private updateRecordUi(): void {
    const rec = this.recording;
    if (!rec) return;
    const elapsed = Math.min(MAX_AUDIO_MS, performance.now() - rec.startedAt);
    const chrono = this.panel.querySelector<HTMLElement>('[data-rec-chrono]');
    if (chrono) chrono.textContent = formatDurationMs(elapsed);
    const bar = this.panel.querySelector<HTMLElement>('[data-rec-bar]');
    if (bar) bar.style.width = `${Math.min(100, (elapsed / MAX_AUDIO_MS) * 100)}%`;
  }

  private stopRecording(discard: boolean): void {
    const rec = this.recording;
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    rec.discard = discard;
    window.clearInterval(rec.timer);
    rec.timer = 0;
    try {
      if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    } catch {
      /* ignore */
    }
    // Fallback: if the stop event does not arrive, we finalize it ourselves.
    window.setTimeout(() => {
      if (this.recording === rec) this.finishRecording(rec);
    }, 1200);
  }

  private finishRecording(rec: RecordingSession): void {
    if (this.recording !== rec) return;
    if (rec.timer) window.clearInterval(rec.timer);
    rec.timer = 0;
    rec.stream.getTracks().forEach((t) => t.stop());
    const elapsed = Math.min(MAX_AUDIO_MS, performance.now() - rec.startedAt);
    this.recording = null;

    if (rec.discard || !this.openFlag) {
      if (this.openFlag) this.renderPanel();
      return;
    }

    const rawMime = rec.recorder.mimeType || rec.chunks[0]?.type || pickAudioMime() || 'audio/webm';
    const mime = baseAudioMime(rawMime);
    const blob = new Blob(rec.chunks, { type: mime });

    if (elapsed < MIN_AUDIO_MS || blob.size === 0) {
      this.error = 'The recording is too short. Speak for at least one second, then stop.';
      this.renderPanel();
      return;
    }
    if (blob.size > MAX_AUDIO_BYTES) {
      this.error = 'The recording exceeds 30 MB. Try again with a shorter message.';
      this.renderPanel();
      return;
    }
    this.clearAudio();
    this.audio = {
      blob,
      url: URL.createObjectURL(blob),
      mime,
      durationMs: Math.max(1, Math.round(elapsed)),
    };
    this.error = null;
    this.renderPanel();
  }

  private clearAudio(): void {
    if (this.audio) {
      URL.revokeObjectURL(this.audio.url);
      this.audio = null;
    }
  }

  // ------------------------------------------------------------ cleanup

  /** Stops any recording and releases object URLs (without touching the fields). */
  private teardownMedia(): void {
    if (this.recording) this.stopRecording(true);
    this.clearPhoto();
    this.clearAudio();
    this.photoBusy = false;
  }

  private resetFields(): void {
    this.textValue = '';
    this.captionValue = '';
    this.photo = null;
    this.audio = null;
    this.editing = null;
    this.error = null;
    this.busy = false;
  }

  private setError(message: string): void {
    this.error = message;
    this.errorBox.textContent = message;
    this.errorBox.hidden = false;
  }

  // --------------------------------------------------------- submission

  private async onSubmit(): Promise<void> {
    if (this.busy) return;
    if (this.recording) {
      this.setError('Stop the audio recording first, then add your memory.');
      return;
    }
    if (this.photoBusy) return;
    this.error = null;
    this.errorBox.hidden = true;

    if (this.mode === 'edit') await this.submitEdit();
    else await this.submitCreate();
  }

  private validateTextBody(): string | null {
    const text = this.textValue.trim();
    if (!text) return 'Write a few words before adding your memory.';
    if (text.length > MAX_TEXT) return `The text exceeds ${MAX_TEXT} characters.`;
    return null;
  }

  private validateCaption(): string | null {
    // Optional caption for both photo and audio (CONTRACT.md §1, §3.4, §6):
    // only the maximum length is checked.
    if (this.captionValue.trim().length > MAX_CAPTION) {
      return `The caption exceeds ${MAX_CAPTION} characters.`;
    }
    return null;
  }

  private async submitEdit(): Promise<void> {
    const entry = this.editing;
    if (!entry) return;
    const form = new FormData();
    if (this.kind === 'text') {
      const problem = this.validateTextBody();
      if (problem) {
        this.setError(problem);
        return;
      }
      form.set('text', this.textValue.trim());
    } else {
      if (this.kind === 'photo') {
        if (!this.photo && !entry.mediaUrl) {
          this.setError('Choose a photo before saving.');
          return;
        }
      } else if (!this.audio && !entry.mediaUrl) {
        this.setError('Record an audio message before saving.');
        return;
      }
      // Optional caption (both creation and editing): only the maximum length is checked.
      const problem = this.validateCaption();
      if (problem) {
        this.setError(problem);
        return;
      }
      form.set('text', this.captionValue.trim());
      if (this.kind === 'photo') {
        if (this.photo) form.set('media', this.photo.blob, this.photo.fileName);
      } else if (this.audio) {
        form.set(
          'media',
          this.audio.blob,
          `audio-${Date.now()}.${audioExtension(this.audio.mime)}`,
        );
        form.set('durationMs', String(this.audio.durationMs));
      } else if (typeof entry.durationMs === 'number') {
        form.set('durationMs', String(entry.durationMs));
      }
    }
    form.set('timezone', detectTimezone());

    this.busy = true;
    this.error = null;
    this.renderAll();
    let result: ComposerResult;
    try {
      result = await this.cb.onUpdateEntry(entry.id, form);
    } catch {
      result = { ok: false, message: 'The changes could not be saved. Please try again.' };
    }
    this.busy = false;
    if (result.ok) {
      this.close(true);
    } else {
      this.setError(result.message ?? 'The changes could not be saved. Please try again.');
      this.renderAll();
    }
  }

  private async submitCreate(): Promise<void> {
    let bodyText = '';
    let blob: Blob | undefined;
    let mediaMime: string | undefined;
    let fileName: string | undefined;
    let durationMs: number | undefined;

    if (this.kind === 'text') {
      const problem = this.validateTextBody();
      if (problem) {
        this.setError(problem);
        return;
      }
      bodyText = this.textValue.trim();
    } else if (this.kind === 'photo') {
      if (!this.photo) {
        this.setError('Choose a photo before adding your memory.');
        return;
      }
      // Optional caption: a photo without a caption is accepted (text="").
      const problem = this.validateCaption();
      if (problem) {
        this.setError(problem);
        return;
      }
      bodyText = this.captionValue.trim();
      blob = this.photo.blob;
      mediaMime = this.photo.mime;
      fileName = this.photo.fileName;
    } else {
      if (!this.audio) {
        this.setError('Record an audio message before adding your memory.');
        return;
      }
      // Optional caption for audio: only the maximum length is checked.
      const problem = this.validateCaption();
      if (problem) {
        this.setError(problem);
        return;
      }
      bodyText = this.captionValue.trim();
      blob = this.audio.blob;
      mediaMime = this.audio.mime;
      fileName = `audio-${Date.now()}.${audioExtension(this.audio.mime)}`;
      durationMs = this.audio.durationMs;
    }

    const draft: Draft = {
      id: uid('draft'),
      capsuleToken: this.token,
      kind: this.kind,
      text: bodyText,
      createdAt: new Date().toISOString(),
      timezone: detectTimezone(),
    };
    if (blob) {
      draft.blob = blob;
      draft.mediaMime = mediaMime ?? blob.type;
      draft.fileName = fileName ?? `media-${Date.now()}`;
    }
    if (typeof durationMs === 'number') draft.durationMs = durationMs;

    this.busy = true;
    this.error = null;
    this.renderAll();
    let result: ComposerResult;
    try {
      result = await this.cb.onSaveDraft(draft);
    } catch {
      result = {
        ok: false,
        message: 'The memory could not be saved on this device. Please try again.',
      };
    }
    this.busy = false;
    if (result.ok) {
      this.close(true);
    } else {
      this.setError(result.message ?? 'The memory could not be saved. Please try again.');
      this.renderAll();
    }
  }
}
