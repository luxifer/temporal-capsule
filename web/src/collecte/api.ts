// Collection API client (CONTRACT.md §3). Same-origin fetch with cookies.

import type {
  ApiErrorPayload,
  CapsuleState,
  ReadyFlags,
  RegisterResponse,
  TimelineEntry,
  TimelineResponse,
} from '../shared/types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export const NETWORK_MESSAGE =
  'Unable to reach the capsule. Check your connection, then try again.';

const CODE_MESSAGES: Record<string, string> = {
  capsule_full: 'The capsule is full: two people are already registered.',
  sealed: 'The capsule is sealed: memories can no longer be changed.',
  not_ready:
    'Both people must be ready before sealing the capsule. Refresh to see how far the other person has got.',
  seal_failed:
    'The capsule could not be sealed. Your memories are safe: try again in a moment.',
  name_required: 'The first name must be between 1 and 40 characters.',
  invalid_name: 'The first name must be between 1 and 40 characters.',
  invalid_timezone: 'The selected time zone is not recognised.',
  unauthorized: 'Your session has expired. Reopen your recovery link to get back to the capsule.',
  session_expired:
    'Your session has expired. Reopen your recovery link to get back to the capsule.',
  not_found: 'This capsule link does not exist or is no longer valid.',
  too_large: 'This file exceeds the maximum allowed size (photo: 25 MB, audio: 30 MB).',
  payload_too_large:
    'This file exceeds the maximum allowed size (photo: 25 MB, audio: 30 MB).',
  invalid_kind: 'This type of memory is not recognised.',
  media_required: 'A media file is required for this type of memory.',
  unexpected_media: 'A media file is not allowed for a text memory.',
  too_many_media: 'Only one media file is allowed per memory.',
  invalid_field: 'The file must be sent in the "media" field.',
  invalid_media: 'The media file is empty.',
  invalid_media_type: 'This file format is not accepted.',
  invalid_media_content: 'The media content does not match its type.',
  photo_conversion_failed: 'This HEIC/HEIF photo could not be converted to JPEG.',
  invalid_entry: 'This memory could not be saved: it exceeds the allowed limits.',
  validation_failed: 'This memory could not be saved: it exceeds the allowed limits.',
  caption_too_long: 'The caption exceeds 1000 characters.',
  text_required: 'Write a few words before posting your memory.',
  text_too_long: 'The text exceeds 5000 characters.',
  audio_too_long: 'The audio exceeds the maximum length of 5 minutes.',
  duration_too_long: 'The audio exceeds the maximum length of 5 minutes.',
  invalid_duration: 'The audio duration is invalid.',
  invalid_created_at: 'The draft date is invalid.',
  invalid_ready: 'The ready flag is invalid.',
  backup_not_configured: 'Backup is not configured on this server.',
  bad_request: 'The request could not be understood. Reload the page and try again.',
  internal_error:
    'The capsule is having a temporary problem. Your memories are safe: try again in a moment.',
};

function messageFor(status: number, code: string, serverMessage?: string): string {
  if (code && CODE_MESSAGES[code]) return CODE_MESSAGES[code];
  if (status === 401) return CODE_MESSAGES.unauthorized;
  if (status === 404) {
    return 'This item cannot be found: it may already have been deleted.';
  }
  if (status === 413) return CODE_MESSAGES.too_large;
  if (status === 422) return CODE_MESSAGES.invalid_entry;
  if (status >= 500) {
    return 'The capsule is having a temporary problem. Your memories are safe: try again in a moment.';
  }
  console.warn('[capsule] API error', { status, code, serverMessage });
  return 'Something went wrong. Try again in a moment.';
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  console.warn('[capsule] unexpected error', err);
  return new ApiError(0, 'network', NETWORK_MESSAGE);
}

export function apiBase(token: string): string {
  return `/api/capsule/${encodeURIComponent(token)}`;
}

interface RequestOptions {
  method?: string;
  json?: unknown;
  form?: FormData;
  timeoutMs?: number;
}

async function request<T>(token: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', json, form, timeoutMs = 15000 } = opts;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  let headers: Record<string, string> | undefined;
  let body: BodyInit | undefined;
  if (json !== undefined) {
    headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    body = JSON.stringify(json);
  } else if (form) {
    headers = { Accept: 'application/json' };
    body = form;
  } else {
    headers = { Accept: 'application/json' };
  }

  let res: Response;
  try {
    res = await fetch(`${apiBase(token)}${path}`, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      redirect: 'follow',
    });
  } catch (err) {
    window.clearTimeout(timer);
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    if (aborted) {
      throw new ApiError(
        0,
        'timeout',
        'The server is taking too long to respond. Check your connection, then try again.',
      );
    }
    throw new ApiError(0, 'network', NETWORK_MESSAGE);
  }

  try {
    if (res.status === 204) return undefined as T;
    const contentType = res.headers.get('content-type') ?? '';
    let data: unknown = null;
    if (contentType.includes('json')) {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    } else {
      try {
        const text = await res.text();
        if (text) data = { message: text.slice(0, 200) };
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const payload = (data ?? {}) as ApiErrorPayload;
      const code = typeof payload.error === 'string' ? payload.error : `http_${res.status}`;
      throw new ApiError(res.status, code, messageFor(res.status, code, payload.message));
    }
    return data as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.warn('[capsule] unreadable response', err);
    throw new ApiError(res.status || 0, 'bad_response', 'The capsule response could not be read.');
  } finally {
    window.clearTimeout(timer);
  }
}

export function getState(token: string): Promise<CapsuleState> {
  return request<CapsuleState>(token, '/state');
}

export function register(
  token: string,
  name: string,
  timezone: string,
): Promise<RegisterResponse> {
  return request<RegisterResponse>(token, '/register', {
    method: 'POST',
    json: { name, timezone },
  });
}

export function getTimeline(token: string): Promise<TimelineResponse> {
  return request<TimelineResponse>(token, '/timeline');
}

export function createEntry(token: string, form: FormData): Promise<TimelineEntry> {
  return request<TimelineEntry>(token, '/entries', {
    method: 'POST',
    form,
    timeoutMs: 90000,
  });
}

export function updateEntry(token: string, id: string, form: FormData): Promise<TimelineEntry> {
  return request<TimelineEntry>(token, `/entries/${encodeURIComponent(id)}`, {
    method: 'PUT',
    form,
    timeoutMs: 90000,
  });
}

export function deleteEntry(token: string, id: string): Promise<void> {
  return request<void>(token, `/entries/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function setReady(token: string, ready: boolean): Promise<ReadyFlags> {
  return request<ReadyFlags>(token, '/ready', { method: 'POST', json: { ready } });
}

export interface SealResponse {
  sealed: true;
  sealedAt?: string;
  download?: CapsuleState['download'];
  opening?: CapsuleState['opening'];
}

export function sealCapsule(token: string): Promise<SealResponse> {
  return request<SealResponse>(token, '/seal', {
    method: 'POST',
    json: {},
    timeoutMs: 120000,
  });
}

/** Fetches protected media (session cookie) as a Blob. */
export async function fetchMedia(url: string): Promise<Blob> {
  if (!url) throw new ApiError(404, 'not_found', 'Media not found.');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 45000);
  try {
    // mediaUrl is provided by the API as /api/capsule/<token>/media/<id>.
    const res = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new ApiError(
        res.status,
        res.status === 404 ? 'not_found' : 'media_error',
        'This media could not be loaded.',
      );
    }
    return await res.blob();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, 'network', 'This media could not be loaded.');
  } finally {
    window.clearTimeout(timer);
  }
}
