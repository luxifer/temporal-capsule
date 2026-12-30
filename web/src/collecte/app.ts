// Collection app: shell, detection of the /c/<token>/ token, state polling
// (~4 s while the tab is visible), registration, recovery link, full
// capsule, sealing (animation + sealed page).

import { computeCountdown, parseInstant } from '../shared/countdown';
import { updateCountdownNodes } from '../shared/countdown-ui';
import { clear, el, prefersReducedMotion, toast } from '../shared/dom';
import type { CapsuleState } from '../shared/types';
import * as api from './api';
import { toApiError, type SealResponse } from './api';
import { CollecteController } from './collecte-controller';
import { playSealAnimation } from './seal-animation';
import { notice } from './ui';
import { buildRecoveryView } from './view-recovery';
import { RegisterView } from './view-register';
import { buildSealedView } from './view-sealed';
import { buildFatalView, buildFullView, buildLoadingView } from './views-entry';

type View = 'loading' | 'fatal' | 'register' | 'full' | 'recovery' | 'collecte' | 'sealed';

const POLL_MS = 4000;
const TOKEN_RE = /^\/c\/([A-Za-z0-9_-]+)\/?/;
const RECOVERY_PREFIX = 'capsule.recovery.';
const SEAL_ANIM_PREFIX = 'capsule.sealAnim.';

function readSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    /* session storage unavailable: the in-memory flag is enough */
  }
}

function removeSession(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export class App {
  private readonly root: HTMLElement;
  private readonly viewEl: HTMLElement;
  private readonly token: string | null;

  private state: CapsuleState | null = null;
  private view: View = 'loading';
  private controller: CollecteController | null = null;
  private registerView: RegisterView | null = null;

  private pendingRecovery: string | null = null;
  private sessionNotice: string | null = null;
  private fatal: { message: string; detail?: string } | null = null;
  private openAtMs = NaN;

  private tickTimer = 0;
  private pollInFlight = false;
  private lastPollEnd = 0;
  private listenersBound = false;
  private animating = false;
  private sealAnimPlayedMem = false;
  private destroyed = false;

  constructor(root: HTMLElement) {
    this.root = root;
    const match = TOKEN_RE.exec(window.location.pathname);
    this.token = match ? match[1] : null;

    const masthead = el(
      'header',
      { class: 'masthead' },
      el(
        'div',
        { class: 'masthead__inner' },
        el(
          'p',
          { class: 'kicker masthead__kicker' },
          el('span', { 'aria-hidden': 'true' }, '✦'),
          ' Temporal Capsule ',
          el('span', { 'aria-hidden': 'true' }, '✦'),
        ),
        el('h1', { class: 'masthead__title hand' }, 'The December 2027 capsule'),
      ),
    );
    this.viewEl = el('main', { class: 'shell', id: 'view', tabindex: '-1' });

    clear(root);
    root.classList.add('app');
    root.dataset.view = 'loading';
    root.appendChild(masthead);
    root.appendChild(this.viewEl);
  }

  // ------------------------------------------------------------- startup

  async boot(): Promise<void> {
    this.startTicker();
    if (!this.token) {
      this.showFatal(
        'This link does not contain a capsule token.',
        'Open the full link that was sent to you: it looks like …/c/<token>/. If you already have a personal recovery link, open it to get back to your space.',
      );
      return;
    }
    this.pendingRecovery = readSession(RECOVERY_PREFIX + this.token);
    this.showLoading();
    await this.loadInitialState();
    this.bindGlobalListeners();
    window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.pollNow();
    }, POLL_MS);
  }

  private async loadInitialState(): Promise<void> {
    if (!this.token) return;
    try {
      const st = await api.getState(this.token);
      this.applyState(st, true);
    } catch (err) {
      const ae = toApiError(err);
      if (ae.status === 404) {
        this.showFatal(
          'This capsule link does not exist or is no longer valid.',
          'Check that you opened the full link that was sent to you. If you already have a personal recovery link, open it to get back to your space.',
        );
      } else {
        this.showFatal(ae.message, 'Check your connection, then try again.');
      }
    }
  }

  private async retryBoot(): Promise<void> {
    this.state = null;
    this.showLoading();
    await this.loadInitialState();
  }

  private bindGlobalListeners(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void this.pollNow();
        this.controller?.onForeground();
      }
    });
    window.addEventListener('focus', () => {
      if (Date.now() - this.lastPollEnd > 1200) void this.pollNow();
      this.controller?.onForeground();
    });
    window.addEventListener('online', () => {
      void this.pollNow();
      this.controller?.onForeground();
    });
    window.addEventListener('offline', () => this.controller?.setOnline(false));
  }

  // ------------------------------------------------------------- screen navigation

  private showLoading(): void {
    this.setView('loading');
  }

  private showFatal(message: string, detail?: string): void {
    this.fatal = { message, detail };
    this.setView('fatal');
  }

  private showRegister(): void {
    this.setView('register');
  }

  private showFull(): void {
    this.setView('full');
  }

  private showRecovery(): void {
    this.setView('recovery');
  }

  private setView(view: View): void {
    this.view = view;
    this.root.dataset.view = view;
    this.renderView();
    try {
      window.scrollTo(0, 0);
    } catch {
      /* ignore */
    }
    this.updateCountdowns();
  }

  private renderView(): void {
    clear(this.viewEl);
    this.registerView = null;
    switch (this.view) {
      case 'loading': {
        this.viewEl.appendChild(buildLoadingView());
        break;
      }
      case 'fatal': {
        this.viewEl.appendChild(
          buildFatalView({
            message: this.fatal?.message ?? 'Something went wrong.',
            detail: this.fatal?.detail,
            onRetry: this.token ? () => void this.retryBoot() : undefined,
          }),
        );
        break;
      }
      case 'register': {
        if (!this.token) break;
        this.registerView = new RegisterView({
          profileCount: this.state?.profileCount ?? 0,
          openAt: this.state?.openAt,
          noticeText: this.sessionNotice,
          submit: (name, timezone) => this.submitRegister(name, timezone),
        });
        this.viewEl.appendChild(this.registerView.root);
        break;
      }
      case 'full': {
        const wrap = buildFullView({
          sealed: !!this.state?.sealed,
          openAt: this.state?.openAt,
          profileCount: this.state?.profileCount ?? 2,
        });
        if (this.sessionNotice) {
          wrap.prepend(notice('info', this.sessionNotice, 'key', { 'data-testid': 'session-notice' }));
        }
        this.viewEl.appendChild(wrap);
        break;
      }
      case 'recovery': {
        if (!this.pendingRecovery) {
          this.enterCapsule();
          return;
        }
        this.viewEl.appendChild(
          buildRecoveryView({
            url: this.pendingRecovery,
            onContinue: () => this.ackRecovery(),
          }),
        );
        break;
      }
      case 'collecte': {
        this.enterCollecte();
        break;
      }
      case 'sealed': {
        if (this.state && !this.animating) this.renderSealedView();
        break;
      }
    }
  }

  // ------------------------------------------------------------- state & polling

  /**
   * Applies a new state. `initial` indicates the first load.
   */
  private applyState(st: CapsuleState, initial = false): void {
    const prev = this.state;
    this.state = st;

    // During the recovery link screen, keep the known profile even if the
    // response (cookie not yet taken into account) does not contain it.
    if (this.view === 'recovery' && !st.profile && prev?.profile) {
      this.state = {
        ...st,
        profile: prev.profile,
        partner: st.partner ?? prev.partner ?? null,
        ready: st.ready ?? prev.ready,
      };
    }

    const openAtMs = parseInstant(this.state.openAt);
    if (Number.isFinite(openAtMs)) this.openAtMs = openAtMs;

    if (this.view === 'recovery') return;

    if (this.state.profile) {
      if (
        this.view === 'register' ||
        this.view === 'full' ||
        this.view === 'fatal' ||
        this.view === 'loading'
      ) {
        if (this.pendingRecovery) this.showRecovery();
        else this.enterCapsule();
        return;
      }
      if (this.view === 'collecte') {
        if (this.state.sealed) {
          this.enterSealed(false);
          return;
        }
        this.controller?.applyState(this.state);
        return;
      }
      if (this.view === 'sealed') {
        if (!this.animating) this.renderSealedView();
        return;
      }
      return;
    }

    // No profile: session missing or expired.
    if (this.view === 'sealed') {
      this.sessionNotice =
        'Your session has expired. Reopen your personal recovery link to get back to the sealed capsule and its archive.';
      this.showFull();
      return;
    }
    if (this.view === 'collecte') {
      this.sessionNotice =
        'Your session has expired. Reopen your personal recovery link to get back to your memories' +
        (this.state.canRegister ? ', or register again.' : '.');
      this.destroyController();
      if (this.state.canRegister) this.showRegister();
      else this.showFull();
      return;
    }
    if (this.view === 'register') {
      if (!this.state.canRegister) this.showFull();
      else if (initial) this.renderView();
      return;
    }
    if (this.view === 'full') {
      if (this.state.canRegister) this.showRegister();
      return;
    }
    if (this.view === 'fatal' || this.view === 'loading') {
      if (this.state.canRegister) this.showRegister();
      else this.showFull();
    }
  }

  private async pollNow(): Promise<void> {
    if (!this.token || this.pollInFlight || this.destroyed) return;
    if (this.view === 'loading' || this.view === 'fatal' || this.view === 'sealed' || this.animating) {
      return;
    }
    this.pollInFlight = true;
    try {
      const st = await api.getState(this.token);
      this.controller?.setOnline(true);
      this.applyState(st, false);
      if (this.view === 'collecte') await this.controller?.refreshTimeline();
    } catch (err) {
      const ae = toApiError(err);
      if (ae.status === 0) this.controller?.setOnline(false);
      if (!this.state) {
        this.showFatal(ae.message, 'Check your connection, then try again.');
      }
    } finally {
      this.pollInFlight = false;
      this.lastPollEnd = Date.now();
    }
  }

  private destroyController(): void {
    if (this.controller) {
      this.controller.destroy();
      this.controller = null;
    }
  }

  private enterCollecte(): void {
    if (!this.token || !this.state?.profile) return;
    this.destroyController();
    this.view = 'collecte';
    this.root.dataset.view = 'collecte';
    this.registerView = null;
    clear(this.viewEl);
    const controller = new CollecteController(this.token, this.state, {
      getState: () => this.state as CapsuleState,
      onSealed: (payload) => this.handleSealSuccess(payload),
      pollNow: () => this.pollNow(),
    });
    this.controller = controller;
    controller.mount(this.viewEl);
    this.updateCountdowns();
  }

  private enterCapsule(): void {
    if (!this.state?.profile) {
      if (this.state?.canRegister) this.showRegister();
      else this.showFull();
      return;
    }
    if (this.state.sealed) this.enterSealed(false);
    else this.enterCollecte();
  }

  // ------------------------------------------------------------- sealing

  private handleSealSuccess(payload: SealResponse): void {
    if (!this.state) return;
    this.state = {
      ...this.state,
      sealed: true,
      sealedAt: payload.sealedAt ?? this.state.sealedAt,
      download: payload.download ?? this.state.download,
      opening: payload.opening ?? this.state.opening,
      ready: undefined,
    };
    this.enterSealed(true);
  }

  private renderSealedView(): void {
    if (!this.state) return;
    clear(this.viewEl);
    this.viewEl.appendChild(buildSealedView(this.state));
    this.updateCountdowns();
  }

  private enterSealed(justSealed: boolean): void {
    if (!this.state) return;
    this.destroyController();
    this.registerView = null;
    this.sessionNotice = null;
    this.view = 'sealed';
    this.root.dataset.view = 'sealed';
    this.renderSealedView();
    try {
      window.scrollTo(0, 0);
    } catch {
      /* ignore */
    }

    const key = SEAL_ANIM_PREFIX + (this.token ?? '');
    const alreadyPlayed = this.sealAnimPlayedMem || readSession(key) === '1';
    if (alreadyPlayed) {
      if (justSealed) toast('The capsule is sealed. The archive is ready to download.', 'success');
      return;
    }
    this.sealAnimPlayedMem = true;
    writeSession(key, '1');

    if (prefersReducedMotion()) {
      if (justSealed) toast('The capsule is sealed. The archive is ready to download.', 'success');
      return;
    }

    this.animating = true;
    this.root.dataset.animating = 'true';
    void playSealAnimation().then(() => {
      this.animating = false;
      delete this.root.dataset.animating;
      if (justSealed) {
        toast('The capsule is sealed. The archive is ready to download.', 'success');
      } else {
        toast('The capsule is sealed.', 'success');
      }
    });
  }

  // ------------------------------------------------------------- registration / recovery

  private async submitRegister(name: string, timezone: string): Promise<string | null> {
    if (!this.token) return 'Invalid capsule link.';
    try {
      const res = await api.register(this.token, name, timezone);
      this.pendingRecovery = res.recoveryUrl;
      writeSession(RECOVERY_PREFIX + this.token, res.recoveryUrl);
      const base: CapsuleState = this.state ?? {
        sealed: false,
        profileCount: 1,
        canRegister: false,
        openAt: '',
      };
      this.sessionNotice = null;
      this.state = {
        ...base,
        sealed: false,
        profile: res.profile,
        partner: null,
        ready: { me: false, partner: false, both: false },
        canRegister: false,
      };
      this.showRecovery();
      return null;
    } catch (err) {
      const ae = toApiError(err);
      if (ae.status === 409) {
        // Capsule full or already sealed: reload the actual state.
        try {
          this.state = await api.getState(this.token);
          const stored = readSession(RECOVERY_PREFIX + this.token);
          if (stored) this.pendingRecovery = stored;
        } catch {
          /* keep the current state */
        }
        if (this.state?.profile) {
          if (this.pendingRecovery) this.showRecovery();
          else this.enterCapsule();
        } else {
          this.showFull();
        }
        return null;
      }
      return ae.message;
    }
  }

  private ackRecovery(): void {
    if (this.token) removeSession(RECOVERY_PREFIX + this.token);
    this.pendingRecovery = null;
    this.enterCapsule();
  }

  // ------------------------------------------------------------- countdown

  private startTicker(): void {
    if (this.tickTimer) return;
    this.tickTimer = window.setInterval(() => this.updateCountdowns(), 1000);
  }

  private updateCountdowns(): void {
    const cd = computeCountdown(this.openAtMs, Date.now());
    updateCountdownNodes(this.viewEl, cd);
    const opened = cd.valid && cd.opened;
    this.viewEl.querySelectorAll<HTMLElement>('[data-cd-note="before"]').forEach((node) => {
      node.hidden = opened;
    });
    this.viewEl.querySelectorAll<HTMLElement>('[data-cd-note="opened"]').forEach((node) => {
      node.hidden = !opened;
    });
  }
}
