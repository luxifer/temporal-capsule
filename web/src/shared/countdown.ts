// Countdown shared between the collection (header, sealed page) and the archive.

export interface Countdown {
  /** Remaining milliseconds (>= 0), or NaN if the target is invalid. */
  totalMs: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  /** True when the opening instant is reached (device clock). */
  opened: boolean;
  /** True if the target date is usable. */
  valid: boolean;
}

const EMPTY: Countdown = {
  totalMs: 0,
  days: 0,
  hours: 0,
  minutes: 0,
  seconds: 0,
  opened: false,
  valid: false,
};

export function parseInstant(iso: unknown): number {
  if (typeof iso !== 'string' && typeof iso !== 'number') return NaN;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

export function computeCountdown(targetMs: number, nowMs: number = Date.now()): Countdown {
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return { ...EMPTY };
  const rest = targetMs - nowMs;
  if (rest <= 0) {
    return { totalMs: 0, days: 0, hours: 0, minutes: 0, seconds: 0, opened: true, valid: true };
  }
  const totalSeconds = Math.floor(rest / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return { totalMs: rest, days, hours, minutes, seconds, opened: false, valid: true };
}

export function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}
