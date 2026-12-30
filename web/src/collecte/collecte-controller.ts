// Collection screen controller: timeline, protected media, offline drafts
// (IndexedDB), automatic synchronisation, double validation and sealing
// trigger.

import { createCountdownEl } from '../shared/countdown-ui';
import { parseInstant } from '../shared/countdown';
import { clear, confirmDialog, el, toast } from '../shared/dom';
import { detectTimezone, initials } from '../shared/format';
import type {
  CapsuleState,
  Draft,
  DraftRuntime,
  TimelineEntry,
} from '../shared/types';
import * as api from './api';
import { toApiError, type SealResponse } from './api';
import { Composer, type ComposerResult } from './composer';
import { deleteDraft, isDraftStoreAvailable, listDrafts, putDraft } from './db';
import {
  buildDraftCard,
  buildEmptyTimeline,
  buildEntryCard,
  buildReadyPanel,
  type MediaLookup,
} from './timeline-view';
import { iconSpan, notice, openingNotes } from './ui';

const SYNC_MS = 8000;
const RECORDING_LOCK_NOTE =
  'You are ready: to add, edit or delete a memory, first withdraw your agreement below.';

export interface CollecteDeps {
  /** Current state managed by the app (never null in the collection view). */
  getState: () => CapsuleState;
  /** Called after a successful (or detected) POST /seal. */
  onSealed: (payload: SealResponse) => void;
  /** Asks the app to refresh the state (sealed, session…). */
  pollNow: () => Promise<void>;
}

interface MediaCacheItem {
  url: string;
  loading?: boolean;
  error?: boolean;
}

function mediaKey(entry: TimelineEntry): string {
  return `${entry.id}:${entry.updatedAt ?? entry.createdAt ?? ''}`;
}

function sortEntries(entries: TimelineEntry[]): TimelineEntry[] {
  return [...entries].sort((a, b) => {
    const ta = parseInstant(a.createdAt);
    const tb = parseInstant(b.createdAt);
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (va !== vb) return va - vb;
    return String(a.id).localeCompare(String(b.id));
  });
}

export class CollecteController {
  private readonly token: string;
  private readonly deps: CollecteDeps;
  private state: CapsuleState;
  readonly root: HTMLElement;

  private readonly heroPartnerEl: HTMLElement;
  private readonly connBanner: HTMLElement;
  private readonly composerSlot: HTMLElement;
  private readonly readySlot: HTMLElement;
  private readonly timelineList: HTMLOListElement;
  private readonly timelineCount: HTMLElement;
  private readonly composer: Composer;

  private entries: TimelineEntry[] = [];
  private drafts: Draft[] = [];
  private readonly draftRuntime = new Map<string, DraftRuntime>();
  private readonly draftUrls = new Map<string, string>();
  private readonly mediaCache = new Map<string, MediaCacheItem>();

  private entriesSig = '';
  private timelineRenderSig = '';
  private readySig = '';
  private timelineLoaded = false;
  private timelineLoading = false;
  private loadError: string | null = null;
  private online = true;
  private syncTimer = 0;
  private syncInFlight = false;
  private readyBusy = false;
  private sealBusy = false;
  private destroyed = false;

  private readonly onOnline = (): void => {
    this.setOnline(true);
    this.onForeground();
  };
  private readonly onOffline = (): void => this.setOnline(false);

  constructor(token: string, state: CapsuleState, deps: CollecteDeps) {
    this.token = token;
    this.state = state;
    this.deps = deps;
    this.online = typeof navigator === 'undefined' || navigator.onLine !== false;
    const localTz = detectTimezone();

    this.heroPartnerEl = el('p', { class: 'hero-partner', 'data-testid': 'hero-partner' });

    const hero = el(
      'div',
      { class: 'collecte-hero parchment parchment--soft' },
      el(
        'div',
        { class: 'collecte-hero__top' },
        el(
          'div',
          { class: 'collecte-hero__hello' },
          el('p', { class: 'kicker kicker--ink' }, 'Capsule in preparation'),
          el(
            'h2',
            { class: 'collecte-hero__title' },
            'Hello, ',
            el('span', { class: 'hand' }, state.profile?.name ?? ''),
          ),
        ),
        this.heroPartnerEl,
      ),
      el(
        'div',
        { class: 'collecte-hero__countdown' },
        el('p', { class: 'countdown-label' }, 'Opening in'),
        createCountdownEl('countdown--compact', 'collecte-countdown'),
      ),
      openingNotes(state.openAt, localTz),
    );

    this.connBanner = el(
      'div',
      { class: 'conn-banner', 'data-testid': 'conn-banner', role: 'status', hidden: true },
      iconSpan('cloud'),
      el(
        'span',
        null,
        'You are offline. Your drafts stay on this device and will be sent when the connection returns.',
      ),
    );

    this.composerSlot = el('div', { class: 'composer-slot' });
    this.composer = new Composer(token, {
      onSaveDraft: (draft) => this.saveDraft(draft),
      onUpdateEntry: (id, form) => this.updateExisting(id, form),
      getExistingMediaUrl: (entry) => this.getExistingMediaUrl(entry),
    });
    this.composerSlot.appendChild(this.composer.root);

    this.timelineCount = el('p', {
      class: 'section-sub',
      id: 'timeline-count',
      'data-testid': 'timeline-count',
    });
    this.timelineList = el('ol', {
      class: 'timeline__list',
      id: 'timeline-list',
      'data-testid': 'timeline',
      'aria-labelledby': 'timeline-title',
    });
    const timelineSection = el(
      'section',
      { class: 'timeline', 'aria-labelledby': 'timeline-title' },
      el(
        'div',
        { class: 'section-head' },
        el('h2', { class: 'section-title', id: 'timeline-title' }, 'Timeline'),
        this.timelineCount,
      ),
      this.timelineList,
    );

    this.readySlot = el('div', { class: 'ready-slot' });

    this.root = el(
      'section',
      { class: 'screen screen--collecte', 'data-testid': 'screen-collecte' },
      hero,
      this.connBanner,
      this.composerSlot,
      timelineSection,
      this.readySlot,
    );

    this.updateHeroPartner();
    this.applyComposerLock();
    this.setOnline(this.online);
  }

  // ------------------------------------------------------------- lifecycle

  mount(container: HTMLElement): void {
    container.appendChild(this.root);
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    this.syncTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.syncDrafts();
    }, SYNC_MS);
    void this.initialLoad();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.syncTimer) window.clearInterval(this.syncTimer);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    try {
      this.composer.close(true);
    } catch {
      /* ignore */
    }
    for (const item of this.mediaCache.values()) {
      if (item.url) URL.revokeObjectURL(item.url);
    }
    this.mediaCache.clear();
    for (const url of this.draftUrls.values()) URL.revokeObjectURL(url);
    this.draftUrls.clear();
    this.root.remove();
  }

  private async initialLoad(): Promise<void> {
    try {
      const drafts = await listDrafts(this.token);
      if (this.destroyed) return;
      this.drafts = drafts;
      for (const d of drafts) this.draftRuntime.set(d.id, { state: 'pending' });
    } catch (err) {
      console.warn('[capsule] offline drafts unavailable', err);
    }
    if (this.destroyed) return;
    this.renderTimeline();
    this.renderReadyPanel();
    await this.refreshTimeline(true);
    if (this.destroyed) return;
    void this.syncDrafts();
  }

  // ------------------------------------------------------------- state / header

  applyState(state: CapsuleState): void {
    if (this.destroyed) return;
    this.state = state;
    this.updateHeroPartner();
    this.applyComposerLock();
    this.renderTimeline();
    this.renderReadyPanel();
  }

  setOnline(online: boolean): void {
    this.online = online;
    if (this.connBanner) {
      this.connBanner.hidden = online;
      this.root.classList.toggle('is-offline', !online);
    }
  }

  onForeground(): void {
    if (this.destroyed) return;
    void this.syncDrafts();
  }

  private updateHeroPartner(): void {
    clear(this.heroPartnerEl);
    const partner = this.state.partner;
    if (partner) {
      this.heroPartnerEl.appendChild(
        el('span', { class: 'hero-partner__avatar', 'aria-hidden': 'true' }, initials(partner.name)),
      );
      this.heroPartnerEl.appendChild(
        el('span', { class: 'hero-partner__name' }, `With ${partner.name}`),
      );
    } else {
      this.heroPartnerEl.appendChild(iconSpan('hourglass'));
      this.heroPartnerEl.appendChild(
        el('span', { class: 'hero-partner__name' }, 'Waiting for the second person'),
      );
    }
  }

  private applyComposerLock(): void {
    const me = !!this.state.ready?.me;
    this.composer.setLocked(me, RECORDING_LOCK_NOTE);
  }

  // ------------------------------------------------------------- timeline

  async refreshTimeline(force = false): Promise<void> {
    if (this.destroyed) return;
    this.timelineLoading = true;
    try {
      const res = await api.getTimeline(this.token);
      if (this.destroyed) return;
      this.setOnline(true);
      this.timelineLoaded = true;
      this.timelineLoading = false;
      this.loadError = null;
      await this.preloadMedia(res.entries);
      if (this.destroyed) return;
      const sig = JSON.stringify(res.entries);
      if (force || sig !== this.entriesSig) {
        this.entriesSig = sig;
        this.entries = res.entries;
        this.pruneMediaCache(res.entries);
      }
      this.renderTimeline();
    } catch (err) {
      this.timelineLoading = false;
      if (this.destroyed) return;
      const ae = toApiError(err);
      if (ae.status === 0) this.setOnline(false);
      if (ae.code === 'sealed') {
        await this.deps.pollNow();
        return;
      }
      if (ae.status === 401 || ae.status === 404) {
        await this.deps.pollNow();
        return;
      }
      if (!this.timelineLoaded) {
        this.loadError = ae.message;
        this.renderTimeline();
      }
    }
  }

  private async preloadMedia(entries: TimelineEntry[]): Promise<void> {
    const need: TimelineEntry[] = [];
    for (const entry of entries) {
      if (entry.redacted || !entry.mediaUrl) continue;
      const key = mediaKey(entry);
      if (!this.mediaCache.has(key)) {
        this.mediaCache.set(key, { url: '', loading: true });
        need.push(entry);
      }
    }
    if (need.length === 0) return;
    await Promise.all(
      need.map(async (entry) => {
        const key = mediaKey(entry);
        try {
          const blob = await api.fetchMedia(entry.mediaUrl as string);
          if (this.destroyed) return;
          this.mediaCache.set(key, { url: URL.createObjectURL(blob) });
        } catch {
          if (!this.destroyed) this.mediaCache.set(key, { url: '', error: true });
        }
      }),
    );
  }

  private pruneMediaCache(entries: TimelineEntry[]): void {
    const valid = new Set<string>();
    for (const entry of entries) {
      if (!entry.redacted && entry.mediaUrl) valid.add(mediaKey(entry));
    }
    for (const [key, item] of [...this.mediaCache.entries()]) {
      if (!valid.has(key)) {
        if (item.url) URL.revokeObjectURL(item.url);
        this.mediaCache.delete(key);
      }
    }
  }

  private getMedia(entry: TimelineEntry): MediaLookup | null {
    if (!entry.mediaUrl) return null;
    const found = this.mediaCache.get(mediaKey(entry));
    if (found) return found;
    return { url: '', loading: true };
  }

  private getExistingMediaUrl(entry: TimelineEntry): string | null {
    const found = this.mediaCache.get(mediaKey(entry));
    if (found?.url) return found.url;
    return entry.mediaUrl ?? null;
  }

  private runtime(id: string): DraftRuntime {
    let rt = this.draftRuntime.get(id);
    if (!rt) {
      rt = { state: 'pending' };
      this.draftRuntime.set(id, rt);
    }
    return rt;
  }

  private draftUrl(draft: Draft): string | null {
    if (!draft.blob) return null;
    let url = this.draftUrls.get(draft.id);
    if (!url) {
      url = URL.createObjectURL(draft.blob);
      this.draftUrls.set(draft.id, url);
    }
    return url;
  }

  private removeDraftLocal(id: string): void {
    this.drafts = this.drafts.filter((d) => d.id !== id);
    this.draftRuntime.delete(id);
    const url = this.draftUrls.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      this.draftUrls.delete(id);
    }
  }

  private afterDraftsChanged(): void {
    this.renderTimeline();
    this.renderReadyPanel();
  }

  private renderTimeline(): void {
    if (this.destroyed) return;

    type Item = { type: 'entry'; entry: TimelineEntry } | { type: 'draft'; draft: Draft };
    const items: Item[] = [
      ...this.entries.map((entry): Item => ({ type: 'entry', entry })),
      ...this.drafts.map((draft): Item => ({ type: 'draft', draft })),
    ];
    const timeOf = (item: Item): number => {
      const iso = item.type === 'entry' ? item.entry.createdAt : item.draft.createdAt;
      const t = parseInstant(iso);
      return Number.isFinite(t) ? t : 0;
    };
    const idOf = (item: Item): string =>
      item.type === 'entry' ? String(item.entry.id) : item.draft.id;
    items.sort((a, b) => {
      const diff = timeOf(a) - timeOf(b);
      return diff !== 0 ? diff : idOf(a).localeCompare(idOf(b));
    });

    const locked = !!this.state.ready?.me;
    const sig = JSON.stringify({
      locked,
      loaded: this.timelineLoaded,
      loading: this.timelineLoading,
      error: this.loadError,
      items: items.map((item) =>
        item.type === 'entry'
          ? [
              'e',
              item.entry,
              // The media state (loading / ready / error) is part of the
              // signature: without it, the photo/audio card would stay stuck on
              // "Loading…" when the blob arrives after the first render.
              item.entry.mediaUrl
                ? this.mediaCache.get(mediaKey(item.entry))?.url
                  ? 'media:ok'
                  : this.mediaCache.get(mediaKey(item.entry))?.error
                    ? 'media:error'
                    : 'media:loading'
                : '',
            ]
          : [
              'd',
              item.draft.id,
              item.draft.kind,
              item.draft.text,
              item.draft.createdAt,
              item.draft.timezone,
              item.draft.durationMs ?? null,
              Boolean(item.draft.blob),
              this.runtime(item.draft.id).state,
              this.runtime(item.draft.id).error ?? '',
            ],
      ),
    });
    if (sig === this.timelineRenderSig) return;
    this.timelineRenderSig = sig;

    clear(this.timelineList);

    if (!this.timelineLoaded && this.loadError) {
      const retry = el(
        'button',
        { type: 'button', class: 'btn btn--ink btn--small', 'data-testid': 'timeline-retry' },
        iconSpan('retry'),
        el('span', null, 'Try again'),
      );
      retry.addEventListener('click', () => {
        this.loadError = null;
        this.timelineRenderSig = '';
        void this.refreshTimeline(true);
      });
      this.timelineList.appendChild(
        el(
          'li',
          { class: 'timeline__empty parchment' },
          notice('error', this.loadError, 'warning', { role: 'alert' }),
          retry,
        ),
      );
      this.timelineCount.textContent = 'Timeline unavailable';
      return;
    }

    if (!this.timelineLoaded && items.length === 0) {
      this.timelineList.appendChild(
        el(
          'li',
          { class: 'timeline__empty parchment parchment--soft' },
          el('span', { class: 'spinner', 'aria-hidden': 'true' }),
          el('p', { class: 'timeline__empty-text' }, 'Loading timeline…'),
        ),
      );
      this.timelineCount.textContent = '';
      return;
    }

    if (items.length === 0) {
      this.timelineList.appendChild(buildEmptyTimeline());
    }

    for (const item of items) {
      const li = el('li', { class: 'timeline__item' });
      if (item.type === 'entry') {
        li.appendChild(
          buildEntryCard(item.entry, {
            profileName: this.state.profile?.name ?? null,
            profileTimezone: this.state.profile?.timezone ?? null,
            locked,
            getMedia: (entry) => this.getMedia(entry),
            onEdit: (entry) => this.composer.openEdit(entry),
            onDelete: (entry) => void this.deleteExisting(entry),
          }),
        );
      } else {
        const draft = item.draft;
        li.appendChild(
          buildDraftCard(draft, {
            runtime: this.runtime(draft.id),
            mediaUrl: this.draftUrl(draft),
            onDelete: (d) => void this.deleteDraftFlow(d),
            onRetry: (d) => this.retryDraft(d),
          }),
        );
      }
      this.timelineList.appendChild(li);
    }

    const count = this.entries.length;
    const pending = this.drafts.length;
    if (count === 0 && pending === 0) {
      this.timelineCount.textContent = 'No memories yet';
    } else {
      const parts: string[] = [];
      if (count > 0) parts.push(`${count} ${count > 1 ? 'memories' : 'memory'}`);
      if (pending > 0) parts.push(`${pending} pending draft${pending > 1 ? 's' : ''}`);
      this.timelineCount.textContent = parts.join(' · ');
    }
  }

  private renderReadyPanel(): void {
    if (this.destroyed) return;
    const ready = this.state.ready ?? { me: false, partner: false, both: false };
    const partner = this.state.partner ?? null;
    const sig = JSON.stringify({
      me: ready.me,
      partnerReady: ready.partner,
      both: ready.both,
      partnerName: partner?.name ?? null,
      drafts: this.drafts.map((d) => [d.id, this.runtime(d.id).state]),
      readyBusy: this.readyBusy,
      sealBusy: this.sealBusy,
    });
    if (sig === this.readySig) return;
    this.readySig = sig;
    clear(this.readySlot);
    this.readySlot.appendChild(
      buildReadyPanel({
        me: ready.me,
        partner,
        partnerReady: ready.partner,
        both: ready.both,
        draftsCount: this.drafts.length,
        readyBusy: this.readyBusy,
        sealBusy: this.sealBusy,
        onToggleReady: () => void this.toggleReady(),
        onSeal: () => void this.sealCapsule(),
      }),
    );
  }

  // ------------------------------------------------------------- creation

  private draftToForm(draft: Draft): FormData {
    const form = new FormData();
    form.set('kind', draft.kind);
    form.set('text', draft.text ?? '');
    form.set('timezone', draft.timezone || detectTimezone());
    form.set('createdAt', draft.createdAt);
    if (draft.kind !== 'text' && draft.blob) {
      form.set('media', draft.blob, draft.fileName || `media-${Date.now()}`);
      if (draft.kind === 'audio' && typeof draft.durationMs === 'number') {
        form.set('durationMs', String(Math.round(draft.durationMs)));
      }
    }
    return form;
  }

  private async saveDraft(draft: Draft): Promise<ComposerResult> {
    if (!isDraftStoreAvailable()) return this.directUpload(draft);
    try {
      await putDraft(draft);
    } catch (err) {
      console.warn('[capsule] local storage unavailable, attempting direct upload', err);
      return this.directUpload(draft);
    }
    if (this.destroyed) return { ok: false, message: 'The capsule screen has changed. Try again.' };
    this.drafts = [...this.drafts, draft];
    this.draftRuntime.set(draft.id, { state: 'pending' });
    this.afterDraftsChanged();
    void this.syncDrafts();
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (offline || !this.online) {
      toast(
        'Offline: memory kept on this device. It will be sent when the connection returns.',
        'success',
      );
    } else {
      toast('Memory saved. Sending…', 'info');
    }
    return { ok: true };
  }

  /** Fallback when IndexedDB is unavailable: direct upload without a draft. */
  private async directUpload(draft: Draft): Promise<ComposerResult> {
    try {
      const entry = await api.createEntry(this.token, this.draftToForm(draft));
      if (this.destroyed) return { ok: true };
      this.entries = sortEntries([...this.entries.filter((e) => e.id !== entry.id), entry]);
      this.entriesSig = '';
      await this.preloadMedia(this.entries);
      this.renderTimeline();
      await this.refreshTimeline(true);
      toast('Memory added to the capsule.', 'success');
      return { ok: true };
    } catch (err) {
      const ae = toApiError(err);
      if (ae.code === 'sealed') void this.deps.pollNow();
      if (ae.status === 0) this.setOnline(false);
      return { ok: false, message: ae.message };
    }
  }

  // ------------------------------------------------------------- synchronisation

  private async syncDrafts(): Promise<void> {
    if (this.destroyed || this.syncInFlight || this.state.sealed) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!this.online && typeof navigator !== 'undefined' && navigator.onLine !== true) return;
    if (!this.drafts.some((d) => this.runtime(d.id).state === 'pending')) return;
    this.syncInFlight = true;
    try {
      const queue = [...this.drafts];
      for (const draft of queue) {
        if (this.destroyed || this.state.sealed) break;
        if (!this.drafts.some((d) => d.id === draft.id)) continue;
        const rt = this.runtime(draft.id);
        if (rt.state !== 'pending') continue;
        rt.state = 'sending';
        rt.error = undefined;
        this.renderTimeline();
        this.renderReadyPanel();
        try {
          const entry = await api.createEntry(this.token, this.draftToForm(draft));
          if (this.destroyed) return;
          this.setOnline(true);
          try {
            await deleteDraft(draft.id);
          } catch (err) {
            console.warn('[capsule] draft sent but not deleted locally', err);
          }
          this.removeDraftLocal(draft.id);
          this.entries = sortEntries([...this.entries.filter((e) => e.id !== entry.id), entry]);
          this.entriesSig = '';
          this.afterDraftsChanged();
          await this.refreshTimeline(true);
          toast('Memory sent to the capsule.', 'success');
        } catch (err) {
          if (this.destroyed) return;
          const ae = toApiError(err);
          if (ae.status === 0 || ae.status >= 500) {
            // Network or server unavailable: the draft stays pending and
            // will be retried automatically (online / focus / interval).
            rt.state = 'pending';
            rt.error = ae.message;
            if (ae.status === 0) this.setOnline(false);
          } else if (ae.code === 'sealed') {
            rt.state = 'pending';
            this.afterDraftsChanged();
            await this.deps.pollNow();
            break;
          } else if (ae.status === 401 || ae.status === 404) {
            rt.state = 'pending';
            await this.deps.pollNow();
            break;
          } else {
            // Permanent rejection (validation, size…): keep the draft
            // with a clear message; the user can delete it or try again.
            rt.state = 'error';
            rt.error = ae.message;
          }
          this.afterDraftsChanged();
        }
      }
    } finally {
      this.syncInFlight = false;
      if (!this.destroyed) {
        this.renderTimeline();
        this.renderReadyPanel();
      }
    }
  }

  private retryDraft(draft: Draft): void {
    const rt = this.runtime(draft.id);
    rt.state = 'pending';
    rt.error = undefined;
    this.afterDraftsChanged();
    void this.syncDrafts();
  }

  private async deleteDraftFlow(draft: Draft): Promise<void> {
    if (this.runtime(draft.id).state === 'sending') return;
    const ok = await confirmDialog({
      title: 'Delete this draft?',
      message:
        'This memory has not yet been sent to the capsule. It will be permanently lost.',
      confirmLabel: 'Delete draft',
      cancelLabel: 'Keep',
      danger: true,
    });
    if (!ok || this.destroyed) return;
    try {
      await deleteDraft(draft.id);
    } catch (err) {
      console.warn('[capsule] deleting local draft', err);
    }
    this.removeDraftLocal(draft.id);
    this.afterDraftsChanged();
    toast('Draft deleted.', 'success');
  }

  // ------------------------------------------------------------- editing / deletion

  private async updateExisting(id: string, form: FormData): Promise<ComposerResult> {
    try {
      const updated = await api.updateEntry(this.token, id, form);
      if (this.destroyed) return { ok: true };
      this.setOnline(true);
      this.entries = sortEntries(this.entries.map((e) => (e.id === id ? updated : e)));
      this.entriesSig = '';
      await this.preloadMedia(this.entries);
      this.pruneMediaCache(this.entries);
      this.renderTimeline();
      await this.refreshTimeline(true);
      toast('Memory updated.', 'success');
      return { ok: true };
    } catch (err) {
      const ae = toApiError(err);
      if (ae.code === 'sealed') void this.deps.pollNow();
      if (ae.status === 0) this.setOnline(false);
      if (ae.status === 401 || ae.status === 404) void this.deps.pollNow();
      return { ok: false, message: ae.message };
    }
  }

  private async deleteExisting(entry: TimelineEntry): Promise<void> {
    const ok = await confirmDialog({
      title: 'Delete this memory?',
      message:
        'This memory will be permanently removed from the capsule, along with its media. This action cannot be undone.',
      confirmLabel: 'Delete',
      cancelLabel: 'Keep',
      danger: true,
    });
    if (!ok || this.destroyed) return;
    try {
      await api.deleteEntry(this.token, entry.id);
      if (this.destroyed) return;
      this.entries = this.entries.filter((e) => e.id !== entry.id);
      this.entriesSig = '';
      this.pruneMediaCache(this.entries);
      this.renderTimeline();
      toast('Memory deleted.', 'success');
      void this.refreshTimeline(true);
    } catch (err) {
      const ae = toApiError(err);
      if (ae.status === 0) this.setOnline(false);
      toast(ae.message, 'error');
      if (ae.code === 'sealed' || ae.status === 401 || ae.status === 404) {
        void this.deps.pollNow();
      }
    }
  }

  // ------------------------------------------------------------- double validation

  private async toggleReady(): Promise<void> {
    if (this.readyBusy || this.destroyed) return;
    if (this.drafts.length > 0) return;
    const target = !(this.state.ready?.me ?? false);
    this.readyBusy = true;
    this.renderReadyPanel();
    try {
      const flags = await api.setReady(this.token, target);
      if (this.destroyed) return;
      this.state = { ...this.state, ready: flags };
      this.setOnline(true);
      if (target) this.composer.close(true);
      this.applyComposerLock();
      this.renderTimeline();
      toast(
        target
          ? 'You are ready. Waiting for the other person…'
          : 'You are no longer ready: you can edit your memories again.',
        'success',
      );
    } catch (err) {
      const ae = toApiError(err);
      if (ae.status === 0) this.setOnline(false);
      if (ae.code === 'sealed' || ae.status === 401 || ae.status === 404) {
        await this.deps.pollNow();
      } else {
        toast(ae.message, 'error');
      }
    } finally {
      this.readyBusy = false;
      if (!this.destroyed) this.renderReadyPanel();
    }
  }

  private async sealCapsule(): Promise<void> {
    if (this.sealBusy || this.destroyed) return;
    const partnerName = this.state.partner?.name;
    const ok = await confirmDialog({
      title: 'Seal the capsule?',
      message: `Once sealed, no memory can be added, edited or deleted any more${
        partnerName ? `, neither by you nor by ${partnerName}` : ''
      }. The archive will be generated immediately: make sure everything is as you want it.`,
      confirmLabel: 'Seal permanently',
      cancelLabel: 'Not yet',
      danger: true,
    });
    if (!ok || this.destroyed) return;
    this.sealBusy = true;
    this.renderReadyPanel();
    try {
      const res = await api.sealCapsule(this.token);
      if (this.destroyed) return;
      this.setOnline(true);
      this.deps.onSealed(res);
    } catch (err) {
      const ae = toApiError(err);
      if (this.destroyed) return;
      if (ae.code === 'sealed') {
        await this.deps.pollNow();
        return;
      }
      if (ae.status === 0) {
        // Uncertain outcome: sealing may have gone through on the server.
        try {
          const st = await api.getState(this.token);
          if (st.sealed) {
            this.deps.onSealed({
              sealed: true,
              sealedAt: st.sealedAt,
              download: st.download,
              opening: st.opening,
            });
            return;
          }
        } catch {
          this.setOnline(false);
        }
        toast(
          'The capsule could not be sealed: the connection was interrupted. Your memories are safe, try again.',
          'error',
        );
      } else {
        toast(ae.message, 'error');
        if (ae.code === 'not_ready' || ae.status === 409 || ae.status === 401) {
          void this.deps.pollNow();
        }
      }
    } finally {
      this.sealBusy = false;
      if (!this.destroyed) this.renderReadyPanel();
    }
  }
}
