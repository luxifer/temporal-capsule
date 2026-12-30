// Development / E2E test server for the Temporal Capsule frontend.
// Implements the v1 API contract in memory (CONTRACT.md §3) and serves:
//   - the collection app under /c/<capsuleToken>/ from web/dist
//   - the generated archive under /<openingToken>/ (like the backend after sealing)
//   - the downloadable ZIP under /d/<downloadToken>/capsule-december-2027.zip
// No dependencies. Run: `node scripts/mock-server.mjs [--port 8090]`.
// Test-only control points: POST /__mock/open-at, GET /__mock/state.

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', 'dist');

function argValue(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env[name.toUpperCase().replace(/-/g, '_')] ?? fallback;
}

const PORT = Number(argValue('port', '8090'));
const CAPSULE_TOKEN = argValue('capsule-token', 'demo-capsule');
const OPENING_TOKEN = 'opening-december-2027';
const DOWNLOAD_TOKEN = 'dl-secret-2027';
const DEFAULT_OPEN_AT = argValue('open-at', '2027-12-25T18:00:00Z');

const MAX_TEXT = 5000;
const MAX_CAPTION = 1000;
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_BYTES = 30 * 1024 * 1024;
const MAX_AUDIO_MS = 300_000;
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const AUDIO_MIMES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-m4a', 'audio/m4a']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
};

// ------------------------------------------------------------------ state

const capsule = {
  openAt: DEFAULT_OPEN_AT,
  sealed: false,
  sealedAt: null,
  profiles: [],
  sessions: new Map(),
  entries: [],
  seq: 0,
};

let archive = null; // { files: Map<string,{data:Buffer,mime:string}>, dataJs }
let zipInfo = null; // { buffer, sha256, sizeBytes }

function resetAll(openAt) {
  capsule.openAt = openAt || DEFAULT_OPEN_AT;
  capsule.sealed = false;
  capsule.sealedAt = null;
  capsule.profiles = [];
  capsule.sessions.clear();
  capsule.entries = [];
  capsule.seq = 0;
  archive = null;
  zipInfo = null;
}
resetAll();

// ------------------------------------------------------------------ HTTP utilities

function baseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  res.writeHead(status, {
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

function sendJson(res, status, data, headers = {}) {
  send(res, status, JSON.stringify(data), {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
}

function sendError(res, status, error, message) {
  sendJson(res, status, { error, message });
}

function sendNeutral404(res) {
  send(res, 404, '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Not found</title></head><body><p>Not found.</p></body></html>', {
    'Content-Type': 'text/html; charset=utf-8',
  });
}

function readBody(req, limit = 40 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('too_large'), { code: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function sessionProfile(req) {
  const sid = parseCookies(req).capsule_session;
  if (!sid) return null;
  const profileId = capsule.sessions.get(sid);
  if (!profileId) return null;
  return capsule.profiles.find((p) => p.id === profileId) || null;
}

function cookieHeader(sid) {
  return `capsule_session=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`;
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function newId(prefix) {
  capsule.seq += 1;
  return `${prefix}${capsule.seq}-${randomBytes(3).toString('hex')}`;
}

function newToken() {
  return randomBytes(18).toString('base64url');
}

// ------------------------------------------------------------------ API: representations

function partnerOf(profile) {
  return capsule.profiles.find((p) => p.id !== profile.id) || null;
}

function readyFlags(profile) {
  const partner = partnerOf(profile);
  const me = !!profile.ready;
  const partnerReady = partner ? !!partner.ready : false;
  return { me, partner: partnerReady, both: me && partnerReady };
}

function sealedPayload(req, profile) {
  const base = baseUrl(req);
  return {
    sealed: true,
    sealedAt: capsule.sealedAt,
    download: {
      url: `${base}/d/${DOWNLOAD_TOKEN}/capsule-december-2027.zip`,
      filename: 'capsule-december-2027.zip',
      sizeBytes: zipInfo?.sizeBytes ?? 0,
      sha256: zipInfo?.sha256 ?? '',
    },
    opening: {
      token: OPENING_TOKEN,
      url: `${base}/${OPENING_TOKEN}/`,
    },
  };
}

function stateFor(req, profile) {
  const base = {
    sealed: capsule.sealed,
    profileCount: capsule.profiles.length,
    canRegister: !capsule.sealed && capsule.profiles.length < 2,
    openAt: capsule.openAt,
  };
  if (!profile) return base;
  base.profile = { id: profile.id, name: profile.name, timezone: profile.timezone };
  base.partner = partnerOf(profile)
    ? { id: partnerOf(profile).id, name: partnerOf(profile).name }
    : null;
  if (!capsule.sealed) base.ready = readyFlags(profile);
  else Object.assign(base, sealedPayload(req, profile));
  return base;
}

function fullEntry(entry) {
  const out = {
    id: entry.id,
    kind: entry.kind,
    text: entry.text,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    timezone: entry.timezone,
    author: { id: entry.authorId, name: entry.authorName },
    redacted: false,
  };
  if (entry.kind !== 'text' && entry.media) {
    out.mediaUrl = `/api/capsule/${CAPSULE_TOKEN}/media/${entry.id}`;
    out.mediaMime = entry.media.mime;
    if (entry.kind === 'audio' && typeof entry.durationMs === 'number') out.durationMs = entry.durationMs;
  }
  return out;
}

function redactedEntry(entry) {
  return {
    id: entry.id,
    kind: entry.kind,
    createdAt: entry.createdAt,
    timezone: entry.timezone,
    author: { id: entry.authorId, name: entry.authorName },
    redacted: true,
  };
}

function sortedEntries() {
  return [...capsule.entries].sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
}

// ------------------------------------------------------------------ multipart

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  const fields = {};
  let file = null;
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    let start = pos + boundary.length;
    if (buf[start] === 45 && buf[start + 1] === 45) break; // -- end
    if (buf[start] === 13 && buf[start + 1] === 10) start += 2;
    const next = buf.indexOf(boundary, start);
    if (next === -1) break;
    let partEnd = next;
    if (buf[partEnd - 2] === 13 && buf[partEnd - 1] === 10) partEnd -= 2;
    const part = buf.subarray(start, partEnd);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const head = part.subarray(0, headerEnd).toString('utf8');
      const body = Buffer.from(part.subarray(headerEnd + 4));
      const nameM = /name="([^"]*)"/i.exec(head);
      const fnM = /filename="([^"]*)"/i.exec(head);
      const ctM = /content-type:\s*([^\r\n]+)/i.exec(head);
      if (nameM) {
        if (fnM) {
          file = {
            field: nameM[1],
            filename: fnM[1],
            mime: (ctM ? ctM[1].trim() : 'application/octet-stream').toLowerCase().split(';')[0],
            data: body,
          };
        } else {
          fields[nameM[1]] = body.toString('utf8');
        }
      }
    }
    pos = next;
  }
  return { fields, file };
}

function parseRfc3339(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Validates and normalizes a memory's fields. Returns {error} or {value}. */
function validateEntry(parts, profile, existing) {
  const { fields, file } = parts;
  let kind = existing ? existing.kind : fields.kind;
  if (!['text', 'photo', 'audio'].includes(kind)) {
    return { error: [422, 'invalid_kind', 'Unknown memory type.'] };
  }
  const text = fields.text ?? '';
  if (typeof text !== 'string') return { error: [422, 'invalid_entry', 'Invalid text.'] };
  const limit = kind === 'text' ? MAX_TEXT : MAX_CAPTION;
  if (text.length > limit) {
    return { error: [422, 'invalid_entry', `Text too long (${limit} characters maximum).`] };
  }
  // Optional caption for both photos and audio (CONTRACT.md §1/§3.4/§6):
  // only text memories (kind=text) must be non-empty.
  if (kind === 'text' && text.trim().length === 0) {
    return { error: [422, 'invalid_entry', 'The memory text is empty.'] };
  }
  let timezone = fields.timezone || existing?.timezone || profile.timezone || 'UTC';
  if (!isValidTimeZone(timezone)) timezone = 'UTC';

  let createdAt;
  if (existing) {
    createdAt = existing.createdAt;
  } else {
    if (fields.createdAt) {
      createdAt = parseRfc3339(fields.createdAt);
      if (!createdAt) return { error: [422, 'invalid_created_at', 'createdAt must be a valid RFC3339 date.'] };
    } else {
      createdAt = new Date().toISOString();
    }
  }

  let media = existing?.media ?? null;
  let durationMs = existing?.durationMs;
  if (fields.durationMs !== undefined && fields.durationMs !== '') {
    const d = Number(fields.durationMs);
    if (!Number.isFinite(d) || d < 0) return { error: [422, 'invalid_entry', 'Invalid audio duration.'] };
    if (kind === 'audio' && d > MAX_AUDIO_MS) return { error: [422, 'audio_too_long', 'The audio exceeds the maximum length of 5 minutes.'] };
    durationMs = Math.round(d);
  }

  if (kind === 'text') {
    if (file) return { error: [422, 'invalid_entry', 'A media file is not allowed for a text memory.'] };
    media = null;
    durationMs = undefined;
  } else if (file) {
    if (file.field !== 'media') return { error: [422, 'invalid_entry', 'The file must be sent in the "media" field.'] };
    if (file.data.length === 0) return { error: [422, 'invalid_entry', 'The media file is empty.'] };
    if (kind === 'photo') {
      if (!PHOTO_MIMES.has(file.mime)) return { error: [422, 'invalid_media_type', 'Media type not allowed for this memory.'] };
      if (file.data.length > MAX_PHOTO_BYTES) return { error: [413, 'too_large', 'The photo exceeds the maximum allowed size (25 MB maximum).'] };
    } else {
      if (!AUDIO_MIMES.has(file.mime)) return { error: [422, 'invalid_media_type', 'Media type not allowed for this memory.'] };
      if (file.data.length > MAX_AUDIO_BYTES) return { error: [413, 'too_large', 'The audio exceeds the maximum allowed size (30 MB maximum).'] };
      if (typeof durationMs === 'number' && durationMs > MAX_AUDIO_MS) {
        return { error: [422, 'audio_too_long', 'The audio exceeds the maximum length of 5 minutes.'] };
      }
    }
    media = { data: file.data, mime: file.mime };
  } else if (!existing && kind !== 'text') {
    return { error: [422, 'media_required', 'A media file is required for this type of memory.'] };
  }
  return { value: { kind, text, timezone, createdAt, media, durationMs } };
}

// ------------------------------------------------------------------ archive & ZIP

function buildZip(entries) {
  // Entries: [{name, data}] — "stored" method (0), good enough for a mock.
  const locals = [];
  const centrals = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);
  for (const item of entries) {
    const name = Buffer.from(item.name, 'utf8');
    const data = item.data;
    const sum = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function buildArchive() {
  const files = new Map();
  const distIndex = join(DIST, 'archive.html');
  if (!existsSync(distIndex)) throw new Error('web/dist/archive.html is missing: run `npm run build`.');
  files.set('index.html', { data: readFileSync(distIndex), mime: MIME['.html'] });
  const assetsDir = join(DIST, 'assets');
  if (existsSync(assetsDir)) {
    for (const name of readdirSafe(assetsDir)) {
      files.set(`assets/${name}`, { data: readFileSync(join(assetsDir, name)), mime: MIME[extname(name)] || 'application/octet-stream' });
    }
  }
  const iconsDir = join(DIST, 'icons');
  if (existsSync(iconsDir)) {
    for (const name of readdirSafe(iconsDir)) {
      files.set(`icons/${name}`, { data: readFileSync(join(iconsDir, name)), mime: MIME[extname(name)] || 'application/octet-stream' });
    }
  }

  const archiveEntries = [];
  for (const entry of sortedEntries()) {
    const item = {
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      createdAt: entry.createdAt,
      timezone: entry.timezone,
      author: { name: entry.authorName },
    };
    if (entry.kind !== 'text' && entry.media) {
      const ext = EXT_BY_MIME[entry.media.mime] || 'bin';
      const mediaPath = `media/${entry.id}.${ext}`;
      item.media = mediaPath;
      item.mediaMime = entry.media.mime;
      if (entry.kind === 'photo') item.caption = entry.text;
      if (entry.kind === 'audio' && typeof entry.durationMs === 'number') item.durationMs = entry.durationMs;
      files.set(mediaPath, { data: entry.media.data, mime: entry.media.mime });
    }
    archiveEntries.push(item);
  }

  const data = {
    version: 1,
    openingAt: capsule.openAt,
    sealedAt: capsule.sealedAt,
    entries: archiveEntries,
  };
  const dataJs = `window.__CAPSULE_ARCHIVE__ = ${JSON.stringify(data, null, 2)};\n`;
  files.set('data.js', { data: Buffer.from(dataJs, 'utf8'), mime: MIME['.js'] });
  for (const name of ['manifest.webmanifest', 'sw.js']) {
    const p = join(DIST, name);
    if (existsSync(p)) files.set(name, { data: readFileSync(p), mime: MIME[extname(name)] || 'application/octet-stream' });
  }

  archive = { files, dataJs };

  // ZIP: robots.txt, _headers, README.txt + <openingToken>/ folder
  const base = `http://localhost:${PORT}`;
  const zipEntries = [
    { name: 'robots.txt', data: Buffer.from('User-agent: *\nDisallow: /\n') },
    { name: '_headers', data: Buffer.from('/*\n  X-Robots-Tag: noindex, nofollow, noarchive\n  X-Content-Type-Options: nosniff\n') },
    {
      name: 'README.txt',
      data: Buffer.from(
        `Temporal Capsule — sealed archive\n` +
          `Sealed on: ${capsule.sealedAt}\n` +
          `Opening: ${capsule.openAt}\n` +
          `Opening token: ${OPENING_TOKEN}\n` +
          `Opening URL: ${base}/${OPENING_TOKEN}/\n\n` +
          `Deploy the contents of this ZIP to static hosting, or serve it with "capsule serve-archive` +
          ` capsule-december-2027.zip". The viewer works offline and makes no network requests.\n`,
      ),
    },
  ];
  for (const [name, file] of files) {
    zipEntries.push({ name: `${OPENING_TOKEN}/${name}`, data: file.data });
  }
  const buffer = buildZip(zipEntries);
  zipInfo = {
    buffer,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    sizeBytes: buffer.length,
  };
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function ensureSealedArtifacts() {
  if (!capsule.sealed) return;
  if (!archive || !zipInfo) buildArchive();
}

// ------------------------------------------------------------------ API routing

async function handleApi(req, res, url) {
  const prefix = `/api/capsule/${CAPSULE_TOKEN}`;
  if (!url.pathname.startsWith(`${prefix}/`)) {
    // Unknown token: neutral 404.
    return sendError(res, 404, 'not_found', 'Capsule not found.');
  }
  const rest = url.pathname.slice(prefix.length + 1);
  const method = req.method || 'GET';
  const profile = sessionProfile(req);

  if (rest === 'state' && method === 'GET') {
    ensureSealedArtifacts();
    return sendJson(res, 200, stateFor(req, profile));
  }

  if (rest === 'register' && method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      return sendError(res, 400, 'invalid_json', 'Unreadable request.');
    }
    if (profile) {
      return sendError(res, 409, 'already_registered', 'You are already registered on this browser.');
    }
    if (capsule.sealed) return sendError(res, 409, 'sealed', 'The capsule is already sealed.');
    if (capsule.profiles.length >= 2) {
      return sendError(res, 409, 'capsule_full', 'The capsule is full: two people are already registered.');
    }
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (name.length < 1 || name.length > 40) {
      return sendError(res, 422, 'invalid_name', 'The first name must be between 1 and 40 characters.');
    }
    const timezone = typeof payload.timezone === 'string' && payload.timezone ? payload.timezone : 'UTC';
    if (!isValidTimeZone(timezone)) {
      return sendError(res, 422, 'invalid_timezone', 'Invalid IANA time zone.');
    }
    const created = {
      id: newId('p'),
      name,
      timezone,
      ready: false,
      recoveryToken: newToken(),
    };
    capsule.profiles.push(created);
    const sid = newToken();
    capsule.sessions.set(sid, created.id);
    const recoveryUrl = `${baseUrl(req)}/recover/${created.recoveryToken}`;
    return sendJson(
      res,
      201,
      { profile: { id: created.id, name: created.name, timezone: created.timezone }, recoveryUrl },
      { 'Set-Cookie': cookieHeader(sid) },
    );
  }

  // Everything else requires a session.
  if (!profile) return sendError(res, 401, 'unauthorized', 'Session required.');

  if (rest === 'timeline' && method === 'GET') {
    const entries = sortedEntries().map((e) =>
      e.authorId === profile.id ? fullEntry(e) : redactedEntry(e),
    );
    return sendJson(res, 200, {
      profile: { id: profile.id, name: profile.name, timezone: profile.timezone },
      entries,
    });
  }

  if (rest === 'entries' && method === 'POST') {
    if (capsule.sealed) return sendError(res, 409, 'sealed', 'The capsule is sealed.');
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendError(res, 413, 'too_large', 'The file exceeds the maximum allowed size.');
    }
    const parts = parseMultipart(body, req.headers['content-type'] || '');
    if (!parts) return sendError(res, 422, 'invalid_entry', 'Multipart request expected.');
    const check = validateEntry(parts, profile, null);
    if (check.error) return sendError(res, check.error[0], check.error[1], check.error[2]);
    const v = check.value;
    const now = new Date().toISOString();
    const entry = {
      id: newId('e'),
      kind: v.kind,
      text: v.text,
      createdAt: v.createdAt,
      updatedAt: now,
      timezone: v.timezone,
      authorId: profile.id,
      authorName: profile.name,
      media: v.media,
      durationMs: v.kind === 'audio' ? v.durationMs ?? 0 : undefined,
    };
    capsule.entries.push(entry);
    return sendJson(res, 201, fullEntry(entry));
  }

  const entryMatch = /^entries\/([^/]+)$/.exec(rest);
  if (entryMatch) {
    const id = decodeURIComponent(entryMatch[1]);
    const entry = capsule.entries.find((e) => e.id === id);
    if (!entry || entry.authorId !== profile.id) {
      return sendError(res, 404, 'not_found', 'Memory not found.');
    }
    if (method === 'DELETE') {
      if (capsule.sealed) return sendError(res, 409, 'sealed', 'The capsule is sealed.');
      capsule.entries = capsule.entries.filter((e) => e.id !== id);
      return send(res, 204, '');
    }
    if (method === 'PUT') {
      if (capsule.sealed) return sendError(res, 409, 'sealed', 'The capsule is sealed.');
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendError(res, 413, 'too_large', 'The file exceeds the maximum allowed size.');
      }
      const parts = parseMultipart(body, req.headers['content-type'] || '');
      if (!parts) return sendError(res, 422, 'invalid_entry', 'Multipart request expected.');
      const check = validateEntry(parts, profile, entry);
      if (check.error) return sendError(res, check.error[0], check.error[1], check.error[2]);
      const v = check.value;
      entry.text = v.text;
      entry.timezone = v.timezone;
      entry.media = v.media;
      entry.durationMs = entry.kind === 'audio' ? v.durationMs ?? 0 : undefined;
      entry.updatedAt = new Date().toISOString();
      return sendJson(res, 200, fullEntry(entry));
    }
    return sendError(res, 405, 'method_not_allowed', 'Method not allowed.');
  }

  const mediaMatch = /^media\/([^/]+)$/.exec(rest);
  if (mediaMatch && method === 'GET') {
    const id = decodeURIComponent(mediaMatch[1]);
    const entry = capsule.entries.find((e) => e.id === id);
    if (!entry || entry.authorId !== profile.id || !entry.media) {
      return sendError(res, 404, 'not_found', 'Media not found.');
    }
    return send(res, 200, entry.media.data, {
      'Content-Type': entry.media.mime,
      'Cache-Control': 'private, no-store',
    });
  }

  if (rest === 'ready' && method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      return sendError(res, 400, 'invalid_json', 'Unreadable request.');
    }
    if (capsule.sealed) return sendError(res, 409, 'sealed', 'The capsule is sealed.');
    profile.ready = payload.ready === true;
    return sendJson(res, 200, readyFlags(profile));
  }

  if (rest === 'seal' && method === 'POST') {
    ensureSealedArtifacts();
    if (capsule.sealed) return sendJson(res, 200, sealedPayload(req, profile));
    const allReady = capsule.profiles.length === 2 && capsule.profiles.every((p) => p.ready);
    if (!allReady) {
      return sendError(res, 409, 'not_ready', 'Both people must be ready before sealing the capsule.');
    }
    try {
      capsule.sealedAt = new Date().toISOString();
      capsule.sealed = true;
      archive = null;
      zipInfo = null;
      buildArchive();
    } catch (err) {
      capsule.sealed = false;
      capsule.sealedAt = null;
      archive = null;
      zipInfo = null;
      console.error('[mock] sealing failed', err);
      return sendError(res, 500, 'seal_failed', 'Sealing failed.');
    }
    console.log(`[mock] capsule sealed — ZIP ${zipInfo.sizeBytes} bytes — SHA-256 ${zipInfo.sha256}`);
    return sendJson(res, 200, sealedPayload(req, profile));
  }

  return sendError(res, 404, 'not_found', 'Unknown API route.');
}

// ------------------------------------------------------------------ general routing

function serveDistFile(res, relPath, headOnly) {
  const clean = relPath.replace(/^\/+/, '');
  const target = resolve(DIST, clean === '' ? 'index.html' : clean);
  if (!target.startsWith(DIST + sep) && target !== DIST) return sendNeutral404(res);
  if (!existsSync(target) || !statSync(target).isFile()) return sendNeutral404(res);
  const data = readFileSync(target);
  const mime = MIME[extname(target).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': mime };
  if (clean === 'sw.js') headers['Service-Worker-Allowed'] = '/';
  if (headOnly) {
    res.writeHead(200, { 'X-Robots-Tag': 'noindex, nofollow, noarchive', ...headers });
    res.end();
    return;
  }
  send(res, 200, data, headers);
}

function serveArchiveFile(res, relPath, headOnly) {
  if (!capsule.sealed) return sendNeutral404(res);
  ensureSealedArtifacts();
  let clean = relPath.replace(/^\/+/, '');
  if (clean === '') clean = 'index.html';
  const file = archive.files.get(clean);
  if (!file) return sendNeutral404(res);
  if (headOnly) {
    res.writeHead(200, { 'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Content-Type': file.mime });
    res.end();
    return;
  }
  send(res, 200, file.data, { 'Content-Type': file.mime, 'Cache-Control': 'no-cache' });
}

async function handle(req, res) {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const headOnly = method === 'HEAD';

  // Health / robots
  if (pathname === '/healthz') return sendJson(res, 200, { status: 'ok' });
  if (pathname === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n', { 'Content-Type': 'text/plain; charset=utf-8' });
  if (pathname === '/') return sendNeutral404(res);

  // Collection app: /c/<token>[/...]
  const collect = new RegExp(`^/c/([^/]+)(/.*)?$`).exec(pathname);
  if (collect) {
    if (collect[1] !== CAPSULE_TOKEN) return sendNeutral404(res);
    if (!collect[2]) {
      res.writeHead(308, { Location: `/c/${CAPSULE_TOKEN}/`, 'X-Robots-Tag': 'noindex, nofollow, noarchive' });
      res.end();
      return;
    }
    return serveDistFile(res, collect[2].slice(1), headOnly);
  }

  // API
  if (pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (err) {
      console.error('[mock] API error', err);
      if (!res.headersSent) sendError(res, 500, 'internal', 'Internal mock error.');
    }
    return;
  }

  // Recovery: /recover/<token>
  const rec = /^\/recover\/([^/]+)\/?$/.exec(pathname);
  if (rec && method === 'GET') {
    const rt = rec[1];
    const found = capsule.profiles.find((p) => p.recoveryToken === rt);
    if (!found) return sendNeutral404(res);
    const sid = newToken();
    capsule.sessions.set(sid, found.id);
    res.writeHead(303, {
      Location: `/c/${CAPSULE_TOKEN}/`,
      'Set-Cookie': cookieHeader(sid),
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }

  // ZIP download: /d/<downloadToken>/capsule-december-2027.zip
  const dl = /^\/d\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (dl && method === 'GET') {
    if (!capsule.sealed || dl[1] !== DOWNLOAD_TOKEN || dl[2] !== 'capsule-december-2027.zip') {
      return sendNeutral404(res);
    }
    ensureSealedArtifacts();
    return send(res, 200, zipInfo.buffer, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="capsule-december-2027.zip"',
      'X-Capsule-Sha256': zipInfo.sha256,
    });
  }

  // Archive: /<openingToken>[/...]
  if (pathname === `/${OPENING_TOKEN}`) {
    res.writeHead(308, { Location: `/${OPENING_TOKEN}/`, 'X-Robots-Tag': 'noindex, nofollow, noarchive' });
    res.end();
    return;
  }
  if (pathname.startsWith(`/${OPENING_TOKEN}/`)) {
    return serveArchiveFile(res, pathname.slice(OPENING_TOKEN.length + 2), headOnly);
  }

  // Test-only control points
  if (pathname === '/__mock/open-at' && method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      return sendError(res, 400, 'invalid_json', 'JSON expected.');
    }
    const openAt = payload.openAt;
    if (typeof openAt !== 'string' || !Number.isFinite(Date.parse(openAt))) {
      return sendError(res, 422, 'invalid_open_at', 'openAt RFC3339 expected.');
    }
    capsule.openAt = new Date(Date.parse(openAt)).toISOString();
    if (capsule.sealed) buildArchive();
    return sendJson(res, 200, { openAt: capsule.openAt });
  }
  if (pathname === '/__mock/state' && method === 'GET') {
    return sendJson(res, 200, {
      openAt: capsule.openAt,
      sealed: capsule.sealed,
      sealedAt: capsule.sealedAt,
      profileCount: capsule.profiles.length,
      ready: capsule.profiles.map((p) => ({ name: p.name, ready: !!p.ready })),
      entries: sortedEntries().map((e) => ({ id: e.id, kind: e.kind, author: e.authorName, createdAt: e.createdAt, bytes: e.media?.data.length ?? 0 })),
      zip: zipInfo ? { sizeBytes: zipInfo.sizeBytes, sha256: zipInfo.sha256 } : null,
      tokens: { capsule: CAPSULE_TOKEN, opening: OPENING_TOKEN, download: DOWNLOAD_TOKEN },
    });
  }
  if (pathname === '/__mock/reset' && method === 'POST') {
    let payload = {};
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      payload = {};
    }
    resetAll(payload.openAt);
    return sendJson(res, 200, { ok: true, openAt: capsule.openAt });
  }

  return sendNeutral404(res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[mock] unhandled error', err);
    if (!res.headersSent) sendNeutral404(res);
    else res.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] Temporal Capsule — http://localhost:${PORT}/c/${CAPSULE_TOKEN}/`);
  console.log(`[mock] archive (after sealing) — http://localhost:${PORT}/${OPENING_TOKEN}/`);
  console.log(`[mock] OPEN_AT = ${capsule.openAt}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
