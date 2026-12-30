// Seal animation (~3.8 s): the letter folds, slides into the envelope,
// the flap closes, the wax seal is stamped. CSS @keyframes + 3D transforms;
// JS orchestrates the assembly, the optional skip and the exit fade.

import { el, prefersReducedMotion } from '../shared/dom';
import { waxSealHtml } from '../shared/wax';

/** Instant (ms) when the exit fade starts, and duration of that fade. */
const LEAVE_AT_MS = 3350;
const LEAVE_MS = 480;

function stageMarkup(): string {
  return `
    <div class="seal-stage__glow" aria-hidden="true"></div>
    <div class="seal-stage__inner">
      <p class="seal-stage__kicker kicker">The capsule is sealing</p>
      <div class="seal-scene" aria-hidden="true">
        <div class="seal-envelope">
          <div class="seal-envelope__back"></div>
          <div class="seal-envelope__letter">
            <div class="seal-letter">
              <div class="seal-letter__fold seal-letter__fold--top"></div>
              <div class="seal-letter__fold seal-letter__fold--mid">
                <span class="seal-letter__to hand">To open in December 2027</span>
                <span class="seal-letter__line"></span>
                <span class="seal-letter__line seal-letter__line--short"></span>
                <span class="seal-letter__line"></span>
                <span class="seal-letter__spark">&#10022;</span>
              </div>
              <div class="seal-letter__fold seal-letter__fold--bottom"></div>
            </div>
          </div>
          <div class="seal-envelope__pocket"></div>
          <div class="seal-envelope__flap"></div>
          <div class="seal-envelope__ring"></div>
          <div class="seal-envelope__seal">
            ${waxSealHtml({ size: 'calc(var(--env-w) * 0.37)', pathId: 'seal-anim-path', label: 'Wax seal: to open in december 2027' })}
          </div>
          <span class="seal-spark seal-spark--1">&#10022;</span>
          <span class="seal-spark seal-spark--2">&#10022;</span>
          <span class="seal-spark seal-spark--3">&#10022;</span>
          <span class="seal-spark seal-spark--4">&#10022;</span>
          <span class="seal-spark seal-spark--5">&#10022;</span>
        </div>
      </div>
      <p class="seal-stage__sub hand">to open in december 2027</p>
    </div>
    <button type="button" class="seal-stage__skip" data-action="skip">Skip animation</button>
  `;
}

/**
 * Plays the animation once and resolves when the overlay has disappeared.
 * In "reduced motion" mode, no animation is played: the promise
 * resolves immediately (the sealed page is already displayed behind).
 */
export function playSealAnimation(): Promise<void> {
  if (prefersReducedMotion()) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const stage = el('div', {
      class: 'seal-stage',
      'data-testid': 'seal-stage',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Sealing the capsule in progress',
      html: stageMarkup(),
    });
    const skip = stage.querySelector<HTMLButtonElement>('[data-action="skip"]');
    let finished = false;
    let leaveTimer: number | undefined;
    let removeTimer: number | undefined;

    const cleanup = () => {
      if (leaveTimer) window.clearTimeout(leaveTimer);
      if (removeTimer) window.clearTimeout(removeTimer);
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('has-stage');
      stage.remove();
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (leaveTimer) window.clearTimeout(leaveTimer);
      stage.classList.add('is-leaving');
      removeTimer = window.setTimeout(() => {
        cleanup();
        resolve();
      }, LEAVE_MS);
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        finish();
      } else if (ev.key === 'Tab') {
        // Only one focusable element in the overlay: keep focus on it.
        ev.preventDefault();
        skip?.focus({ preventScroll: true });
      }
    };

    skip?.addEventListener('click', finish);
    document.addEventListener('keydown', onKey);
    document.body.classList.add('has-stage');
    document.body.appendChild(stage);
    skip?.focus({ preventScroll: true });

    // Let the browser paint the initial state, then trigger the keyframes.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => stage.classList.add('is-playing'));
    });

    leaveTimer = window.setTimeout(finish, LEAVE_AT_MS);
    // Safety net if the tab was put in the background (throttled timers).
    window.setTimeout(() => {
      if (!finished) finish();
      else if (stage.isConnected) {
        cleanup();
        resolve();
      }
    }, LEAVE_AT_MS + LEAVE_MS + 2500);
  });
}
