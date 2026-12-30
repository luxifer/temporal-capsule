// Shared types between the collection and the archive viewer.
// They reflect the v1 integration contract (CONTRACT.md, sections 3, 4 and 6).

export type Kind = 'text' | 'photo' | 'audio';

export interface Profile {
  id: string;
  name: string;
  timezone: string;
}

export interface Partner {
  id: string;
  name: string;
}

export interface Author {
  id?: string;
  name: string;
}

/** Response to GET /api/capsule/<token>/state. */
export interface CapsuleState {
  sealed: boolean;
  profileCount: number;
  canRegister: boolean;
  openAt: string;
  profile?: Profile;
  partner?: Partner | null;
  ready?: ReadyFlags;
  sealedAt?: string;
  download?: DownloadInfo;
  opening?: OpeningInfo;
}

export interface ReadyFlags {
  me: boolean;
  partner: boolean;
  both: boolean;
}

export interface DownloadInfo {
  url: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
}

export interface OpeningInfo {
  token: string;
  url: string;
}

/** Complete personal entry OR the other person's redacted entry (without content). */
export interface TimelineEntry {
  id: string;
  kind: Kind;
  text?: string;
  createdAt: string;
  updatedAt?: string;
  timezone?: string;
  author: Author;
  redacted: boolean;
  mediaUrl?: string;
  mediaMime?: string;
  durationMs?: number;
}

export interface TimelineResponse {
  profile: Profile;
  entries: TimelineEntry[];
}

export interface RegisterResponse {
  profile: Profile;
  recoveryUrl: string;
}

/** Entry as written by the backend into data.js (sealed archive). */
export interface ArchiveEntry {
  id?: string;
  kind?: string;
  text?: string;
  caption?: string;
  createdAt?: string;
  timezone?: string;
  author?: { name?: string } | string | null;
  media?: string;
  mediaMime?: string;
  durationMs?: number | string;
}

/** Content of window.__CAPSULE_ARCHIVE__ (data.js). */
export interface ArchiveData {
  version?: number;
  title?: string;
  openingAt?: string;
  sealedAt?: string;
  entries?: ArchiveEntry[];
}

declare global {
  interface Window {
    __CAPSULE_ARCHIVE__?: ArchiveData;
  }
}

/** Offline draft stored in IndexedDB. */
export interface Draft {
  id: string;
  capsuleToken: string;
  kind: Kind;
  /** Body (kind=text) or caption (photo/audio). */
  text: string;
  /** Draft creation instant (RFC3339), sent as createdAt. */
  createdAt: string;
  timezone: string;
  blob?: Blob;
  mediaMime?: string;
  fileName?: string;
  durationMs?: number;
}

/** Sync state of a draft (not persisted). */
export type DraftSyncState = 'pending' | 'sending' | 'error';

export interface DraftRuntime {
  state: DraftSyncState;
  error?: string;
}

export interface ApiErrorPayload {
  error?: string;
  message?: string;
}
