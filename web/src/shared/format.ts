// English formatting of dates, time zones, durations and sizes (en-GB).
// Instants stay UTC instants; only the display is localised in the entry
// author's time zone (Intl.DateTimeFormat + timeZone).

import type { Kind } from './types';

const LOCALE = 'en-GB';

const TZ_LABELS: Record<string, string> = {
  'Europe/Paris': 'France',
  'America/Mexico_City': 'Mexico',
  'Europe/Brussels': 'Belgium',
  'Europe/Zurich': 'Switzerland',
  'Europe/London': 'United Kingdom',
  'Europe/Madrid': 'Spain',
  'Europe/Lisbon': 'Portugal',
  'Europe/Berlin': 'Germany',
  'Europe/Rome': 'Italy',
  'Europe/Amsterdam': 'Netherlands',
  'Europe/Luxembourg': 'Luxembourg',
  'America/Montreal': 'Quebec',
  'America/Toronto': 'Toronto',
  'America/New_York': 'New York',
  'America/Los_Angeles': 'Los Angeles',
  'America/Chicago': 'Chicago',
  'America/Vancouver': 'Vancouver',
  'Africa/Casablanca': 'Morocco',
  'Africa/Algiers': 'Algeria',
  'Africa/Tunis': 'Tunisia',
  'Africa/Dakar': 'Senegal',
  'Africa/Abidjan': 'Ivory Coast',
  'Indian/Reunion': 'Reunion',
  'Indian/Antananarivo': 'Madagascar',
  'America/Guadeloupe': 'Guadeloupe',
  'America/Martinique': 'Martinique',
  'America/Cayenne': 'French Guiana',
  'Pacific/Tahiti': 'French Polynesia',
  'Pacific/Noumea': 'New Caledonia',
  UTC: 'UTC',
  'Etc/UTC': 'UTC',
  'Etc/GMT': 'UTC',
};

export const KIND_LABELS: Record<Kind, string> = {
  text: 'Text',
  photo: 'Photo',
  audio: 'Audio',
};

export function kindLabel(kind: string | undefined): string {
  if (kind === 'text' || kind === 'photo' || kind === 'audio') return KIND_LABELS[kind];
  return 'Memory';
}

export function normalizeKind(kind: unknown): Kind {
  return kind === 'photo' || kind === 'audio' ? kind : 'text';
}

/** Checks that an IANA time zone can be used by Intl. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat(LOCALE, { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Time zone detected on the device (IANA), falling back to UTC. */
export function detectTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) return tz;
  } catch {
    /* ignore */
  }
  return 'UTC';
}

/** Readable city or time zone for an IANA zone (e.g. Europe/Paris → France). */
export function timezoneLabel(tz: string | undefined | null): string {
  if (!tz) return 'Unknown time zone';
  if (TZ_LABELS[tz]) return TZ_LABELS[tz];
  const cleaned = tz.replace(/^Etc\//, '');
  if (cleaned === 'UTC' || cleaned === 'GMT' || cleaned === 'GMT+0' || cleaned === 'GMT-0') {
    return 'UTC';
  }
  const parts = cleaned.split('/').filter(Boolean);
  const city = (parts[parts.length - 1] ?? cleaned).replace(/_/g, ' ');
  const continent = parts.length > 1 ? parts[0].replace(/_/g, ' ') : '';
  // For three-level zones (America/Argentina/Buenos_Aires) we keep the city;
  // the full IANA zone remains available in the tooltip.
  return continent && city.toLowerCase() === continent.toLowerCase() ? city : city;
}

export function timezoneTitle(tz: string | undefined | null): string {
  return tz ? `Time zone: ${tz}` : 'Unknown time zone';
}

function safeDate(iso: unknown): Date | null {
  if (typeof iso !== 'string' && typeof iso !== 'number') return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function safeZone(tz: string | undefined | null): string | undefined {
  return isValidTimeZone(tz) ? tz : undefined;
}

/** "1 March 2027 at 13:05" in the given time zone (fallback: device zone). */
export function formatEntryDate(iso: string | undefined | null, tz?: string | null): string {
  const d = safeDate(iso);
  if (!d) return 'Unknown date';
  const timeZone = safeZone(tz);
  try {
    const date = new Intl.DateTimeFormat(LOCALE, {
      timeZone,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
    const time = new Intl.DateTimeFormat(LOCALE, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(d);
    return `${date} at ${time}`;
  } catch {
    return d.toLocaleString(LOCALE);
  }
}

/** "Saturday 25 December 2027 at 19:00" for headers. */
export function formatLongDate(iso: string | undefined | null, tz?: string | null): string {
  const d = safeDate(iso);
  if (!d) return 'Unknown date';
  const timeZone = safeZone(tz);
  try {
    const date = new Intl.DateTimeFormat(LOCALE, {
      timeZone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
    const time = new Intl.DateTimeFormat(LOCALE, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(d);
    return `${date} at ${time}`;
  } catch {
    return d.toLocaleString(LOCALE);
  }
}

/** "25 December 2027" */
export function formatDay(iso: string | undefined | null, tz?: string | null): string {
  const d = safeDate(iso);
  if (!d) return 'Unknown date';
  try {
    return new Intl.DateTimeFormat(LOCALE, {
      timeZone: safeZone(tz),
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  } catch {
    return d.toLocaleDateString(LOCALE);
  }
}

/** Short "25 Dec 2027", for card headers. */
export function formatCardDate(iso: string | undefined | null, tz?: string | null): string {
  const d = safeDate(iso);
  if (!d) return 'Unknown date';
  try {
    return new Intl.DateTimeFormat(LOCALE, {
      timeZone: safeZone(tz),
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(d);
  } catch {
    return d.toLocaleDateString(LOCALE);
  }
}

/** Duration in ms → "0:07", "1:42", "5:00". */
export function formatDurationMs(ms: number | undefined | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0:00';
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Size in bytes → "412 KB", "1.3 MB". */
export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toLocaleString(LOCALE, { maximumFractionDigits: digits })} ${units[i]}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toLocaleString(LOCALE, { maximumFractionDigits: 1 })} MB`;
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return count > 1 ? (plural ?? `${singular}s`) : singular;
}

/** "1 day", "3 days"; 0 → "0 days". */
export function countUnit(value: number, unit: 'day' | 'hour' | 'minute' | 'second'): string {
  const plural = `${unit}s`;
  return `${value} ${value === 1 ? unit : plural}`;
}

/** Initials for avatars ("Camille" → "C", "Marie Claire" → "MC"). */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = Array.from(parts[0])[0] ?? '?';
  const last = parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] ?? '') : '';
  return (first + last).toUpperCase();
}

/** Safe RFC3339 date, for sending createdAt. */
export function safeIsoNow(now: Date = new Date()): string {
  return now.toISOString();
}
