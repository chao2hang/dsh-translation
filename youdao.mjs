/**
 * Youdao backend: reuse the YoudaoDict desktop client the user already signed in to.
 *
 * The client ships a Chromium (CEF) window with a local DevTools endpoint. Reading the
 * live profile gives us the session cookies and the `ydtoken` the client itself uses, so
 * no separate Youdao login is needed when the client is installed and signed in. Those
 * credentials are then replayed against the same AI translation endpoints the client
 * calls (`luna-ai.youdao.com/translate_llm/*`).
 *
 * The credential file is encrypted with Windows DPAPI (current-user scope) under
 * ~/.dsh/translator (same storage policy as the custom endpoint key, see
 * docs/API-KEY-STORAGE.md); it never leaves this machine in plaintext.
 *
 * Since 11.3.30 the client only opens its CEF debug port for accounts on Youdao's own
 * server-side whitelist, so for most installs DevToolsActivePort never appears. The same
 * cookies and ydtoken live in the client's CEF profile on disk, encrypted for this Windows
 * account (DPAPI + AES-GCM), so reading them locally is the fallback that keeps the backend
 * working on unlisted accounts. Nothing is sent anywhere except Youdao's own endpoints.
 */
import { execFile, spawn } from 'node:child_process';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { isProtectedSecret, protectSecret, unprotectSecret } from './secret-store.mjs';

export class YoudaoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'YoudaoError';
    this.code = code;
  }
}

export const sessionFile = join(homedir(), '.dsh', 'translator', 'youdao-session.json');

// One automatic credential read at a time. A poll can ask for status while the first read is
// still talking to the client; every caller should wait for that same read instead of opening
// competing DevTools connections. Failed automatic reads retry at a slower cadence so a signed
// out client is not hammered, while the explicit "读取有道登录状态" action still retries immediately.
let autoConnectPromise = null;
let lastAutoAttempt = 0;
let lastAutoError = '';
const AUTO_CONNECT_RETRY_MS = 15000;

const APP_VERSION = '11.3.30.0';
const SDK_SALT = 'EZAmCfVOH2CrBGMtPrtIPUzyv3bheLdk';
// Audio is 32 kB/s; queueing more than ~2 s means the uplink cannot keep up, and for a live
// stream the right behaviour is to drop audio (and say so) instead of growing memory.
const UPLINK_LIMIT = 64000;
// Audio held back while the channel opens gets its own, larger ceiling: the capture worker starts
// before the handshake so the opening sentence is buffered, and trimming that away would defeat
// the point of buffering it.
const PRESTART_LIMIT = 96000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/97.0.4692.99 Safari/537.36';
const LANGUAGE = {
  auto: 'auto', 'zh-CN': 'zh-CHS', zh: 'zh-CHS', 'zh-CHS': 'zh-CHS', 'zh-TW': 'zh-CHT',
  en: 'en', ja: 'ja', ko: 'ko', fr: 'fr', de: 'de', es: 'es', ru: 'ru', pt: 'pt',
};

function localAppData() {
  return process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
}

export function clientExecutable() {
  return join(localAppData(), 'youdao', 'dict', 'Application', 'YoudaoDict.exe');
}

function debugPortFile() {
  return join(localAppData(), 'Yodao', 'DeskDict', 'dict.cache', 'DevToolsActivePort');
}

/** The client's CEF profile: cookie store, Local State key material and localStorage. */
function cefProfileDir() {
  return join(localAppData(), 'Yodao', 'DeskDict', 'dict.cache');
}

function cookieDatabase() {
  return join(cefProfileDir(), 'Default', 'Network', 'Cookies');
}

function localStorageDir() {
  return join(cefProfileDir(), 'Default', 'Local Storage', 'leveldb');
}

export function md5(value) {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

/** Raw 16-byte md5, the form the classic engine uses as AES key and IV material. */
function md5Raw(value) {
  return createHash('md5').update(value, 'utf8').digest();
}

/* ---------- minimal WebSocket client (Chromium DevTools needs one; the Host may not have a global) ---------- */

function connectWebSocket(url, timeoutMs = 5000, sink = null, hops = 0) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === 'wss:';
    const key = randomBytes(16).toString('base64');
    let socket;
    let raw;
    let settled = false;
    let guard = null;
    // resetAndDestroy sends RST: a plain FIN leaves the peer half-open (the client window keeps
    // one dead socket per failed read until it gives up on its own).
    const closeQuietly = value => { try { (value?.resetAndDestroy || value?.destroy)?.call(value); } catch {} };
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      closeQuietly(raw);
      closeQuietly(socket);
      reject(error);
    };
    const req = (secure ? httpsRequest : httpRequest)({
      hostname: target.hostname,
      port: target.port || (secure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      servername: secure ? target.hostname : undefined,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        Host: target.host,
      },
      timeout: timeoutMs,
    });
    req.on('socket', value => { raw = value; });
    req.on('upgrade', (response, stream, head) => {
      // A plain 101 from something that is not our endpoint must not be treated as a socket.
      const accept = response.headers?.['sec-websocket-accept'];
      const expected = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (accept && accept !== expected) { try { stream.destroy(); } catch {} fail(new Error('WebSocket 握手响应无效')); return; }
      socket = stream;
      socket.setNoDelay(true);
      const client = createClient(socket, head, sink);
      if (settled) { client.close(); return; }
      settled = true;
      clearTimeout(guard);
      resolve(client);
    });
    req.on('response', response => {
      // The realtime endpoint answers a plain upgrade with a regional 307; follow it once.
      const location = response.headers?.location;
      if (location && [301, 302, 307, 308].includes(response.statusCode) && hops < 2) {
        settled = true;
        let next;
        try {
          const target = new URL(location, url);
          const allowed = /(^|\.)youdao\.com$/.test(target.hostname) && (target.protocol === 'wss:' || target.protocol === 'https:');
          next = allowed ? target.toString() : '';
        } catch { next = ''; }
        if (!next) { fail(new Error(`有道服务返回了无法跟随的重定向（HTTP ${response.statusCode}）`)); return; }
        connectWebSocket(next, timeoutMs, sink, hops + 1).then(resolve, reject);
        return;
      }
      fail(new Error(`连接被拒绝（HTTP ${response.statusCode}）`));
    });
    guard = setTimeout(() => fail(new Error('连接超时')), timeoutMs);
    guard.unref?.();
    req.on('error', error => fail(error));
    req.on('timeout', () => { req.destroy(); fail(new Error('连接超时')); });
    req.end();
  });
}

function createClient(socket, head, sink) {
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  const pending = new Map();
  let sequence = 0;
  let closed = false;

  const sendFrame = (opcode, payload) => {
    const mask = randomBytes(4);
    const length = payload.length;
    const header = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    if (length < 126) header[1] = 0x80 | length;
    else if (length < 65536) { header[1] = 0x80 | 126; header.writeUInt16BE(length, 2); }
    else { header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(length), 2); }
    const masked = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) masked[index] = payload[index] ^ mask[index & 3];
    try { socket.write(Buffer.concat([header, mask, masked])); } catch {}
  };

  const settleAll = error => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  };

  const onMessage = text => {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || `DevTools 调用失败：${message.error.code}`));
    else entry.resolve(message.result);
  };

  const onData = chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask;
      if (masked) {
        if (buffer.length < offset + 4) return;
        mask = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = buffer.subarray(offset + length);
      if (mask) for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index & 3];
      if (opcode === 0x8) {
        let detail = null;
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          const reason = upstreamText(payload.subarray(2).toString('utf8'));
          // Keep the close code on the error: without it an upstream shutdown looks like any other
          // network blip, and the panel can only say "connection closed".
          if (reason) { detail = new Error(reason); detail.code = code ? `yd-ws-${code}` : ''; }
          else if (code && code !== 1000) { detail = new Error(`连接关闭 (${code})`); detail.code = `yd-ws-${code}`; }
        }
        close(detail);
        return;
      }
      if (opcode === 0x9) { sendFrame(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        fragments.push(payload);
        if (fin) {
          const frame = Buffer.concat(fragments);
          fragments = [];
          if (sink) {
            try { (typeof sink === 'function' ? sink : sink.onMessage)?.(frame, opcode); } catch {}
          } else onMessage(frame.toString('utf8'));
        }
      }
    }
  };

  function close(error) {
    if (closed) return;
    closed = true;
    const fallback = (typeof sink === 'object' && sink?.closeMessage) || 'DevTools 连接已关闭';
    settleAll(error || new Error(fallback));
    try { (typeof sink === 'function' ? null : sink?.onClose)?.(error); } catch {}
    try { socket.end(); } catch {}
  }

  socket.on('data', onData);
  socket.on('error', error => close(error));
  socket.on('close', () => close(new Error((typeof sink === 'object' && sink?.closeMessage) || 'DevTools 连接已关闭')));

  return {
    request(method, params = {}, timeoutMs = 5000) {
      if (closed) return Promise.reject(new Error('DevTools 连接已关闭'));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`有道词典没有响应：${method}`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        sendFrame(0x1, Buffer.from(JSON.stringify({ id, method, params })));
      });
    },
    buffered() { return closed ? 0 : Number(socket.writableLength) || 0; },
    sendText(text) { if (!closed) sendFrame(0x1, Buffer.from(String(text), 'utf8')); },
    sendBinary(bytes) { if (!closed) sendFrame(0x2, bytes); },
    close() { close(); },
  };
}

/* ---------- DevTools discovery ---------- */

async function debugPort() {
  let raw;
  try { raw = await readFile(debugPortFile(), 'utf8'); }
  catch { throw new YoudaoError('yd-client-not-running', '没有找到有道词典的运行信息，请先启动并登录有道词典桌面版'); }
  const port = Number.parseInt(String(raw).split(/\r?\n/)[0].trim(), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new YoudaoError('yd-client-not-running', '有道词典的调试端口信息无效，请重启有道词典后重试');
  return port;
}

async function debugTargets(port) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
  } catch {
    throw new YoudaoError('yd-client-not-running', '有道词典没有在运行，请先启动并登录有道词典桌面版');
  }
  if (!response.ok) throw new YoudaoError('yd-client-not-running', `无法读取有道词典的窗口列表（HTTP ${response.status}）`);
  const targets = await response.json();
  return Array.isArray(targets) ? targets.filter(target => target && target.type === 'page' && target.webSocketDebuggerUrl) : [];
}

/** True when the client answers its debug port, or at least when its process is alive. */
async function processRunning(image) {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await promisify(execFile)('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 4000 });
    return stdout.includes(image);
  } catch { return false; }
}

/** Cheap liveness probe used by the settings card. */
export async function clientRunning() {
  try {
    const port = await debugPort();
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (response.ok) return true;
  } catch { /* no debug port: since 11.3.30 that says nothing about the client itself */ }
  return processRunning('YoudaoDict.exe');
}

const YOUDAO_DOMAIN = /(^|\.)youdao\.com$/;

function pickCookies(cookies) {
  const byName = new Map();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
    if (!YOUDAO_DOMAIN.test(String(cookie.domain || ''))) continue;
    const existing = byName.get(cookie.name);
    // Prefer the broad `.youdao.com` cookie so the same header also works for luna-ai.
    if (!existing || (!String(existing.domain || '').startsWith('.') && String(cookie.domain || '').startsWith('.'))) byName.set(cookie.name, cookie);
  }
  return [...byName.values()].map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
}

/* ---------- on-disk credentials (the debug port is whitelist-only since client 11.3.30) ---------- */

/**
 * Minimal read-only SQLite parser: the only database read is the client's small cookie store,
 * which keeps a dependency-free read possible (no native sqlite, no Python). It walks table
 * b-trees, follows overflow chains, and decodes records; indexes and free lists are ignored.
 */
function sqliteVarint(bytes, offset) {
  sqliteRequire(bytes, offset, 1);
  let value = 0;
  for (let index = 0; index < 8; index += 1) {
    sqliteRequire(bytes, offset + index, 1);
    const byte = bytes[offset + index];
    value = value * 0x80 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: offset + index + 1 };
  }
  sqliteRequire(bytes, offset + 8, 1);
  return { value: value * 0x100 + bytes[offset + 8], next: offset + 9 };
}

function sqliteRequire(bytes, offset, size = 1) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset + size > bytes.length) {
    throw new RangeError('SQLite 数据越界');
  }
}

function sqliteSerialValue(bytes, offset, type) {
  if (type === 0) return { value: null, next: offset };
  if (type >= 1 && type <= 6) {
    // Type 6 is a 64-bit integer: readUIntBE caps at 6 bytes, so it goes through BigInt.
    if (type === 6) {
      sqliteRequire(bytes, offset, 8);
      return { value: Number(bytes.readBigUInt64BE(offset, 8)), next: offset + 8 };
    }
    const size = [1, 2, 3, 4, 6][type - 1];
    sqliteRequire(bytes, offset, size);
    return { value: bytes.readUIntBE(offset, size), next: offset + size };
  }
  if (type === 7) {
    sqliteRequire(bytes, offset, 8);
    return { value: bytes.readDoubleBE(offset), next: offset + 8 };
  }
  if (type === 8) return { value: 0, next: offset };
  if (type === 9) return { value: 1, next: offset };
  if (type >= 12) {
    const size = type % 2 === 0 ? (type - 12) / 2 : (type - 13) / 2;
    sqliteRequire(bytes, offset, size);
    const raw = bytes.subarray(offset, offset + size);
    return { value: type % 2 === 0 ? Buffer.from(raw) : raw.toString('utf8'), next: offset + size };
  }
  return { value: null, next: offset };
}

function sqliteRecord(bytes, offset) {
  const header = sqliteVarint(bytes, offset);
  const body = offset + header.value;
  sqliteRequire(bytes, offset, header.value);
  const types = [];
  let cursor = header.next;
  while (cursor < body) {
    const next = sqliteVarint(bytes, cursor);
    if (next.next > body) throw new RangeError('SQLite 记录头无效');
    types.push(next.value);
    cursor = next.next;
  }
  const values = [];
  let position = body;
  for (const type of types) {
    const decoded = sqliteSerialValue(bytes, position, type);
    values.push(decoded.value);
    position = decoded.next;
  }
  return values;
}

function sqlitePayload(bytes, start, size, pageSize, usable) {
  if (!Number.isSafeInteger(size) || size < 0 || pageSize <= 0 || usable <= 35) throw new RangeError('SQLite 负载无效');
  const maxLocal = usable - 35;
  if (size <= maxLocal) {
    sqliteRequire(bytes, start, size);
    return sqliteRecord(bytes, start);
  }
  // A payload larger than one page continues on an overflow chain: four bytes of next-page
  // number followed by data, repeated on every page until the record is complete.
  const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
  let local = minLocal + (size - minLocal) % (usable - 4);
  if (local > maxLocal) local = minLocal;
  sqliteRequire(bytes, start, local);
  const parts = [bytes.subarray(start, start + local)];
  let remaining = size - local;
  sqliteRequire(bytes, start + local, 4);
  let page = bytes.readUInt32BE(start + local);
  const seen = new Set();
  while (page && remaining > 0 && !seen.has(page) && seen.size < 64) {
    seen.add(page);
    const overflow = (page - 1) * pageSize;
    const take = Math.min(remaining, usable - 4);
    sqliteRequire(bytes, overflow, 4 + take);
    parts.push(bytes.subarray(overflow + 4, overflow + 4 + take));
    remaining -= take;
    page = bytes.readUInt32BE(overflow);
  }
  if (remaining > 0) throw new RangeError('SQLite 溢出链不完整');
  return sqliteRecord(Buffer.concat(parts), 0);
}

function sqliteWalkTable(bytes, pageNumber, pageSize, usable, rows, seen = new Set(), depth = 0) {
  if (depth > 64 || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || seen.has(pageNumber)) return;
  seen.add(pageNumber);
  const base = (pageNumber - 1) * pageSize;
  if (base < 0 || base >= bytes.length) return;
  const headerOffset = pageNumber === 1 ? base + 100 : base;
  sqliteRequire(bytes, headerOffset, 12);
  const type = bytes[headerOffset];
  const cellCount = bytes.readUInt16BE(headerOffset + 3);
  if (type === 0x05) {
    for (let index = 0; index < cellCount; index += 1) {
      const pointerOffset = headerOffset + 12 + index * 2;
      if (pointerOffset + 2 > bytes.length) break;
      const cell = base + bytes.readUInt16BE(pointerOffset);
      sqliteRequire(bytes, cell, 4);
      sqliteWalkTable(bytes, bytes.readUInt32BE(cell), pageSize, usable, rows, seen, depth + 1);
    }
    const right = bytes.readUInt32BE(headerOffset + 8);
    sqliteWalkTable(bytes, right, pageSize, usable, rows, seen, depth + 1);
    return;
  }
  if (type !== 0x0d) return;
  for (let index = 0; index < cellCount; index += 1) {
    const pointerOffset = headerOffset + 8 + index * 2;
    if (pointerOffset + 2 > bytes.length) break;
    const cell = base + bytes.readUInt16BE(pointerOffset);
    sqliteRequire(bytes, cell, 1);
    const size = sqliteVarint(bytes, cell);
    const rowid = sqliteVarint(bytes, size.next);
    // One undecodable cell (a torn page at the tail, an unexpected record) must not take
    // the whole database down: skip it and keep the rows that do decode.
    try { rows.push(sqlitePayload(bytes, rowid.next, size.value, pageSize, usable)); }
    catch {}
  }
}

function sqliteCreateColumns(sql) {
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const parts = [];
  let depth = 0;
  let current = '';
  for (const character of sql.slice(open + 1, close)) {
    if (character === '(') depth += 1;
    if (character === ')' && depth > 0) depth -= 1;
    if (character === ',' && depth === 0) { parts.push(current); current = ''; } else current += character;
  }
  parts.push(current);
  const columns = [];
  for (const part of parts) {
    const name = part.trim().split(/[\s(]/)[0] || '';
    if (!name || /^(primary|unique|check|foreign|constraint)$/i.test(name)) continue;
    columns.push(name.replace(/^["`\[]|["`\]]$/g, ''));
  }
  return columns.length ? columns : null;
}

/** Rows of one table as `{columns, rows}`, or null when the file is not the expected database. */
export function sqliteTableRows(bytes, tableName) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 100 || bytes.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') return null;
  const declared = bytes.readUInt16BE(16);
  const pageSize = declared === 1 ? 65536 : declared;
  if (![512, 1024, 2048, 4096, 8192, 16384, 32768, 65536].includes(pageSize)) return null;
  const usable = pageSize - bytes[20];
  if (usable <= 35) return null;
  const master = [];
  try { sqliteWalkTable(bytes, 1, pageSize, usable, master); }
  catch { return null; }
  const entry = master.find(row => row[0] === 'table' && row[1] === tableName);
  if (!entry) return null;
  const columns = sqliteCreateColumns(String(entry[4] ?? ''));
  if (!columns) return null;
  const rootPage = Number(entry[3]);
  if (!Number.isSafeInteger(rootPage) || rootPage < 1) return null;
  const rows = [];
  try { sqliteWalkTable(bytes, rootPage, pageSize, usable, rows); }
  catch { return null; }
  return { columns, rows };
}

/** Decrypt one Chromium `v10`/`v11` cookie blob (AES-256-GCM, nonce after the prefix). */
export function decryptCookieValue(key, blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 32) return '';
  const prefix = blob.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') return '';
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
    decipher.setAuthTag(blob.subarray(blob.length - 16));
    return Buffer.concat([decipher.update(blob.subarray(15, blob.length - 16)), decipher.final()]).toString('utf8');
  } catch { return ''; }
}

/** Cookie header for `.youdao.com` rebuilt from the client's cookie database; '' when unreadable. */
export function readCookieHeader(bytes, key) {
  const table = sqliteTableRows(bytes, 'cookies');
  if (!table) return '';
  const column = name => table.columns.indexOf(name);
  if (column('host_key') < 0 || column('name') < 0) return '';
  const cookies = [];
  for (const row of table.rows) {
    const domain = String(row[column('host_key')] ?? '');
    const name = String(row[column('name')] ?? '');
    if (!domain || !name || !YOUDAO_DOMAIN.test(domain)) continue;
    const encrypted = Buffer.isBuffer(row[column('encrypted_value')]) ? row[column('encrypted_value')] : null;
    const value = encrypted ? decryptCookieValue(key, encrypted) : '';
    const stored = typeof row[column('value')] === 'string' ? row[column('value')] : '';
    const final = value || stored;
    if (final) cookies.push({ domain, name, value: final });
  }
  return pickCookies(cookies);
}

/** Decrypt the DPAPI-wrapped CEF master key with this account's own protection scope. */
async function unprotectDpapi(blob) {
  if (process.platform !== 'win32') throw new YoudaoError('yd-disk', '只能在 Windows 上读取有道词典的本地登录数据');
  const script = 'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String(\''
    + blob.toString('base64') + '\'), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))';
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 });
    const key = Buffer.from(stdout.trim(), 'base64');
    if (key.length !== 32) throw new Error('unexpected key length');
    return key;
  } catch {
    throw new YoudaoError('yd-disk', '无法解密有道词典的本地凭据，请重启有道词典后重试');
  }
}

/**
 * Chromium keeps localStorage in a leveldb whose records carry a few framing bytes between
 * the key and the value, so a literal scan is more reliable than parsing the store. The files
 * must be ordered newest-first; the newest readable record wins.
 */
export function scanLocalStorageToken(files, key = 'ydtoken') {
  for (const file of files) {
    const bytes = file.bytes;
    let index = bytes.indexOf(key, 0, 'latin1');
    let found = '';
    while (index >= 0) {
      const window = bytes.subarray(index + key.length, index + key.length + 80);
      const runs = [];
      let run = '';
      for (const byte of window) {
        const character = String.fromCharCode(byte);
        const hex = (character >= '0' && character <= '9') || (character >= 'a' && character <= 'f');
        if (hex) run += character;
        else if (run) { runs.push(run); run = ''; }
      }
      if (run) runs.push(run);
      // The token is a 32-char hex string; the framing bytes in front of it can themselves be
      // hex, so the exact-length run is preferred over the longest one.
      const candidate = runs.find(part => part.length === 32)
        || runs.filter(part => part.length >= 16).sort((left, right) => right.length - left.length)[0]
        || '';
      if (candidate) found = candidate;
      index = bytes.indexOf(key, index + 1, 'latin1');
    }
    if (found) return found;
  }
  return '';
}

/** The newest JSON value stored next to `key` in localStorage, validated by parsing it. */
export function scanLocalStorageJson(files, key) {
  for (const file of files) {
    const bytes = file.bytes;
    let index = bytes.indexOf(key, 0, 'latin1');
    let found = '';
    while (index >= 0) {
      const window = bytes.subarray(index + key.length, index + key.length + 512);
      const start = window.indexOf('{');
      if (start >= 0) {
        let depth = 0;
        for (let position = start; position < window.length; position += 1) {
          if (window[position] === 0x7b) depth += 1;
          else if (window[position] === 0x7d) {
            depth -= 1;
            if (depth === 0) {
              const text = window.subarray(start, position + 1).toString('utf8');
              try { JSON.parse(text); found = text; } catch {}
              break;
            }
          }
        }
      }
      index = bytes.indexOf(key, index + 1, 'latin1');
    }
    if (found) return found;
  }
  return '';
}

/** leveldb files holding localStorage, newest-first; compaction can empty or drop them. */
async function readLocalStorageFiles() {
  try {
    const entries = await readdir(localStorageDir(), { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(ldb|log)$/i.test(entry.name)) continue;
      try {
        const [bytes, info] = await Promise.all([readFile(join(localStorageDir(), entry.name)), stat(join(localStorageDir(), entry.name))]);
        files.push({ name: entry.name, bytes, mtime: info.mtimeMs });
      } catch { /* the store compacts while we read */ }
    }
    return files.sort((left, right) => right.mtime - left.mtime);
  } catch { return []; }
}

/**
 * Credentials read straight from the client's CEF profile: DPAPI unwraps the profile's master
 * key, that key decrypts the cookie store, and localStorage yields `ydtoken`. Throws the same
 * `yd-client-*` codes as the DevTools read so callers can treat both paths alike.
 */
export async function readDiskCredentials() {
  if (!existsSync(cookieDatabase())) throw new YoudaoError('yd-client-not-running', '没有找到有道词典的登录数据，请先启动并登录有道词典桌面版');
  let state;
  try { state = JSON.parse(await readFile(join(cefProfileDir(), 'Local State'), 'utf8')); } catch { state = null; }
  const wrapped = Buffer.from(String(state?.os_crypt?.encrypted_key || ''), 'base64');
  if (wrapped.length < 6 || wrapped.subarray(0, 5).toString('latin1') !== 'DPAPI') {
    throw new YoudaoError('yd-disk', '有道词典的本地凭据密钥无法读取，请重启有道词典后重试');
  }
  let cookie = '';
  const key = await unprotectDpapi(wrapped.subarray(5));
  try { cookie = readCookieHeader(await readFile(cookieDatabase()), key); }
  catch (error) {
    if (error?.code === 'EBUSY' || error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw new YoudaoError('yd-locked', '有道词典正在运行并锁定了登录数据：请点「读取有道登录状态」自动完成读取');
    }
    throw new YoudaoError('yd-disk', '有道词典的 Cookie 数据库无法读取，请重启有道词典后重试');
  }
  if (!cookie) throw new YoudaoError('yd-client-signed-out', '有道词典的本地数据中没有登录 Cookie：请在有道词典中登录后重试');
  const files = await readLocalStorageFiles();
  const token = scanLocalStorageToken(files);
  if (!token) throw new YoudaoError('yd-client-signed-out', '有道词典的本地数据中没有登录令牌（ydtoken）：请在有道词典中打开一次查词或翻译窗口后重试');
  return { cookie, token, vip: membershipLabel(scanLocalStorageJson(files, 'desk-dict_vipInfo')) };
}

/** Wait until the cookie store opens again after the client was stopped. */
async function waitForCookieDatabase(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await readFile(cookieDatabase()); return true; }
    catch {
      if (Date.now() > deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

/**
 * The client holds its cookie database exclusively while it runs, so the first disk read has
 * to stop it for a moment. This runs only when the user pressed "读取有道登录状态": the client
 * is relaunched right after the read, the same restart it performs on its own updates.
 */
export async function readDiskCredentialsWithRestart() {
  await new Promise(resolve => {
    const child = spawn('taskkill', ['/IM', 'YoudaoDict.exe', '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
  await waitForCookieDatabase();
  try {
    return await readDiskCredentials();
  } finally {
    // Whether or not the read worked, bring the client back; openClient is a no-op if a
    // watchdog already relaunched it in the meantime.
    await openClient().catch(() => {});
  }
}

/**
 * Total budget for one credential read. Each window is probed in parallel and every DevTools
 * call is raced against the deadline, so a CEF window that stopped answering can delay the
 * settings card but never hang it: the worst case is 8 s, not 5 s per window.
 */
const CREDENTIAL_BUDGET = 8000;

/** Read cookie + ydtoken out of one client window; null when the window could not be reached. */
async function readTargetCredentials(target, deadline) {
  const left = () => Math.max(400, deadline - Date.now());
  let client;
  try { client = await connectWebSocket(target.webSocketDebuggerUrl, Math.min(4000, left())); }
  catch { return null; }
  const ask = (method, params) => Promise.race([
    client.request(method, params).catch(() => null),
    new Promise(resolve => setTimeout(() => resolve(null), Math.min(3000, left())).unref()),
  ]);
  try {
    const [cookieResult, tokenResult] = await Promise.all([
      ask('Network.getAllCookies'),
      ask('Runtime.evaluate', {
        expression: 'JSON.stringify({ t: localStorage.getItem("ydtoken") || "", v: localStorage.getItem("desk-dict_vipInfo") || "" })',
        returnByValue: true,
      }),
    ]);
    const raw = tokenResult?.result?.value;
    let parsed = {};
    if (typeof raw === 'string') { try { parsed = JSON.parse(raw) || {}; } catch {} }
    return {
      cookie: pickCookies(cookieResult?.cookies || []),
      token: typeof parsed.t === 'string' ? parsed.t : '',
      vip: parsed.v ? membershipLabel(parsed.v) : '',
    };
  } finally { client.close(); }
}

/**
 * Read the live session out of the running YoudaoDict client.
 * @returns the cookie header, translated token, and a human-readable membership label.
 */
export async function readClientCredentials(options = {}) {
  const deadline = Date.now() + CREDENTIAL_BUDGET;
  const port = options.port ?? await debugPort();
  const targets = await debugTargets(port);
  if (targets.length === 0) throw new YoudaoError('yd-client-not-running', '有道词典没有可读取的窗口，请打开有道词典主窗口后重试');
  // The client UI pages (resultui/html) hold ydtoken in localStorage; other pages may too, so
  // every window is probed and the first non-empty value of each field wins.
  const ordered = [...targets].sort((left, right) => Number(/resultui[\\/]html/i.test(right.url || '')) - Number(/resultui[\\/]html/i.test(left.url || ''))).slice(0, 6);
  let cookie = '';
  let token = '';
  let vip = '';
  for (const value of await Promise.all(ordered.map(target => readTargetCredentials(target, deadline)))) {
    if (!value) continue;
    if (!cookie && value.cookie) cookie = value.cookie;
    if (!token && value.token) token = value.token;
    if (!vip && value.vip) vip = value.vip;
  }
  if (!cookie) throw new YoudaoError('yd-client-signed-out', '读取不到有道登录 Cookie：请在有道词典中登录，并保持客户端处于打开状态');
  if (!token) throw new YoudaoError('yd-client-signed-out', '读取不到有道登录令牌（ydtoken）：请在有道词典中打开一次翻译窗口，或重新登录后重试');
  return { cookie, token, vip };
}

function membershipLabel(rawVipInfo) {
  try {
    const info = JSON.parse(rawVipInfo);
    if (info?.isSVip) return 'SVIP';
    if (info?.isVip) return 'VIP';
    return '';
  } catch { return ''; }
}

/* ---------- credential file ---------- */

export async function readSession(file = sessionFile) {
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const protectedSession = isProtectedSecret(raw.trim());
  if (protectedSession) {
    try { raw = await unprotectSecret(raw.trim()); }
    catch { return null; }
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.cookie !== 'string' || !parsed.cookie) return null;
    const session = {
      cookie: parsed.cookie,
      token: typeof parsed.token === 'string' ? parsed.token : '',
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      vip: typeof parsed.vip === 'string' ? parsed.vip : '',
      source: parsed.source === 'manual' ? 'manual' : 'client',
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
    if (!protectedSession) {
      // Upgrade legacy plaintext sessions without making a failed migration log the user out.
      try { await writeSession(session, file); } catch {}
    }
    return session;
  } catch { return null; }
}

/**
 * Windows ignores the POSIX mode of `writeFile`, so the file keeps the ACL it inherited from the
 * profile directory (the signed-in user, SYSTEM and Administrators). Re-granting it to this
 * account only, with inheritance removed, is attempted best-effort: a failure leaves the
 * inherited ACL in place rather than locking the user out of their own file.
 */
async function restrictToCurrentUser(path) {
  if (process.platform !== 'win32') return true;
  const account = process.env.USERNAME;
  if (!account) return false;
  return await new Promise(resolve => {
    const child = spawn('icacls', [path, '/inheritance:r', '/grant:r', `${account}:F`], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

export async function writeSession(session, file = sessionFile) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const protectedValue = await protectSecret(JSON.stringify(session));
    await writeFile(temp, protectedValue, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
  await restrictToCurrentUser(file);
}

/* ---------- Youdao account + endpoints ---------- */

async function fetchAccount(cookie) {
  let response;
  try {
    response = await fetch('https://dict.youdao.com/login/acc/query/accountinfo?doctype=json&jsonversion=3', {
      headers: { 'User-Agent': USER_AGENT, Cookie: cookie },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new YoudaoError('yd-network', '无法连接有道账号服务，请检查网络后重试');
  }
  if (!response.ok) throw new YoudaoError('yd-auth', `有道账号服务返回 HTTP ${response.status}，请重新登录有道词典`);
  let body;
  try { body = await response.json(); } catch { throw new YoudaoError('yd-auth', '有道账号服务返回了无法解析的内容'); }
  if (body?.code !== 0 || !body?.data) throw new YoudaoError('yd-auth', '有道登录状态无效或已过期，请重新登录有道词典');
  const phone = String(body.data.third_part_info?.find?.(item => item?.platform === 'ursphone')?.username || '').trim();
  return { phone, userId: String(body.data.yduserid || '') };
}

export function signedParams(params, secretKey) {
  const kept = Object.fromEntries(
    Object.entries(params)
      .filter(([, value]) => value !== '' && value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)]),
  );
  const keys = Object.keys(kept).sort();
  const sign = md5([...keys, 'key'].map(key => `${key}=${key === 'key' ? secretKey : kept[key]}`).join('&'));
  return { ...kept, sign, pointParam: [...keys, 'key'].join(',') };
}

/**
 * Upstream messages are surfaced in the panel, so they are clamped and stripped of control
 * characters instead of being passed through as-is.
 */
export function upstreamText(value, limit = 80) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

let secretCache = null;
let rotatedToken = null;

async function fetchSecret(token, cookie) {
  const now = Date.now();
  if (secretCache && secretCache.token === token && now - secretCache.at < 10 * 60 * 1000) return secretCache.key;
  const query = new URLSearchParams({
    // The desktop client fetches this secret under the -pre keyid with the same salt (see its
    // fetchAITranslateSecretKey), and the response may rotate the ydtoken: the new token goes
    // back into the session so the trans request below presents the token the server expects.
    keyid: 'ai-translate-llm-pre',
    token,
    sign: md5(`client=deskdict&mysticTime=${now}&product=deskdict&key=${SDK_SALT}`),
    client: 'deskdict',
    product: 'deskdict',
    appVersion: APP_VERSION,
    vendor: 'deskdict',
    pointParam: 'client,mysticTime,product',
    mysticTime: String(now),
    keyfrom: 'deskdict.Main',
    mid: '1',
    screen: '1',
    model: '1',
    network: 'wifi',
    yduuid: 'abcdefg',
  });
  let response;
  try {
    response = await fetch(`https://luna-ai.youdao.com/translate_llm/secret?${query}`, {
      headers: { 'User-Agent': USER_AGENT, Cookie: cookie, Referer: 'https://dict.youdao.com/' },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new YoudaoError('yd-network', '无法连接有道翻译服务，请检查网络后重试');
  }
  if (response.status === 401 || response.status === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  if (!response.ok) throw new YoudaoError('yd-upstream', `有道翻译服务返回 HTTP ${response.status}`);
  const body = await response.json().catch(() => null);
  if (body?.code !== 0 || !body?.data?.secretKey) throw new YoudaoError('yd-auth', '有道翻译鉴权失败，请重新登录有道词典后再读取登录状态');
  secretCache = { key: body.data.secretKey, token, at: now };
  // The endpoint rotates ydtoken (the client writes the new one back to localStorage);
  // remember it so the caller can refresh the cached session the same way.
  if (typeof body.data.token === 'string' && body.data.token) rotatedToken = { from: token, to: body.data.token };
  return secretCache.key;
}

export function parseEvents(raw) {
  const events = [];
  for (const block of String(raw).split(/\r?\n\r?\n/)) {
    let name = 'message';
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    if (data.length === 0) continue;
    try { events.push({ name, data: JSON.parse(data.join('\n')) }); } catch {}
  }
  return events;
}

async function callTranslate(session, { text, from, to, signal }) {
  const secretKey = await fetchSecret(session.token, session.cookie);
  let token = session.token;
  if (rotatedToken?.from === session.token && rotatedToken.to && rotatedToken.to !== session.token) {
    token = rotatedToken.to;
    void writeSession({ ...session, token, savedAt: Date.now() }).catch(() => {});
  }
  const body = {
    from: LANGUAGE[from] || from || 'auto',
    to: LANGUAGE[to] || to || 'zh-CHS',
    i: text,
    yduuid: 'abcdefg',
    client: 'deskdict',
    appVersion: APP_VERSION,
    vendor: 'deskdict',
    token,
  };
  const params = signedParams({
    product: 'deskdict',
    appVersion: APP_VERSION,
    client: 'deskdict',
    mid: 1,
    vendor: 'deskdict',
    screen: 1,
    model: 1,
    imei: 1,
    network: 'wifi',
    keyfrom: 'deskdict.Main',
    keyid: 'ai-translate-llm',
    mysticTime: Date.now(),
    yduuid: 'abcdefg',
    ...body,
  }, secretKey);
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) form.append(key, String(value));
  let response;
  try {
    response = await fetch('https://luna-ai.youdao.com/translate_llm/trans', {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, Cookie: session.cookie, Referer: 'https://dict.youdao.com/' },
      body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean)),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw new YoudaoError(timedOut ? 'yd-timeout' : 'yd-network', timedOut ? '有道翻译 30 秒内没有响应，请稍后重试' : '无法连接有道翻译服务，请检查网络');
  }
  const raw = await response.text();
  if (response.status === 401 || response.status === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  if (!response.ok) throw new YoudaoError('yd-upstream', `有道翻译服务返回 HTTP ${response.status}`);
  const events = parseEvents(raw);
  const failure = events.find(event => event.name === 'error');
  if (failure) {
    const code = failure.data?.code;
    const message = String(failure.data?.msg || '有道翻译失败');
    if (code === 601) throw new YoudaoError('yd-quota', '有道翻译次数不可用：请确认有道词典已登录且账号有翻译额度');
    if (code === 401 || code === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
    throw new YoudaoError('yd-upstream', `有道翻译服务返回错误${upstreamText(message) ? `：${upstreamText(message)}` : ''}`);
  }
  const translated = events.filter(event => event.name === 'message' && typeof event.data?.translation === 'string')
    .map(event => event.data.translation).join('');
  if (!translated.trim()) throw new YoudaoError('yd-empty', '有道翻译没有返回文本，请稍后重试');
  return { text: translated.trim() };
}

/* ---------- classic YNMT translation (the unmetered engine fanyi.youdao.com serves) ---------- */

// The LLM engine meters free accounts to a handful of uses per day (601 无可用次数), while the
// classic neural engine the web translator serves has no such limit. Its credentials are the
// signed-in cookies plus a per-session signing/decryption key, exactly what the web page uses.
const WEB_KEY_SALT = 'yU5nT5dK3eZ1pI4j';
const CLASSIC_FALLBACK_MS = 30 * 60 * 1000;
let classicKeys = null;
let quotaExhaustedUntil = 0;

/** The fixed sign block webtranslate expects: md5 over client, mysticTime, product and the key. */
export function classicSignedParams(secretKey, mysticTime) {
  return {
    sign: md5(`client=fanyideskweb&mysticTime=${mysticTime}&product=webfanyi&key=${secretKey}`),
    client: 'fanyideskweb', product: 'webfanyi', appVersion: '12.0.0', vendor: 'web',
    pointParam: 'client,mysticTime,product', mysticTime, keyfrom: 'fanyi.web',
    mid: 1, screen: 1, model: 1, network: 'wifi', abtest: 0, yduuid: 'abcdefg',
  };
}

async function fetchClassicKeys(cookie) {
  if (classicKeys && classicKeys.cookie === cookie && Date.now() - classicKeys.at < 10 * 60 * 1000) return classicKeys;
  const query = new URLSearchParams({ keyid: 'webfanyi-key-getter-2025', ...classicSignedParams(WEB_KEY_SALT, Date.now()) });
  let response;
  try {
    response = await fetch(`https://dict.youdao.com/webtranslate/key?${query}`, {
      headers: { 'User-Agent': USER_AGENT, Cookie: cookie, Referer: 'https://fanyi.youdao.com/' },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new YoudaoError('yd-network', '无法连接有道翻译服务，请检查网络后重试');
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401 || response.status === 403 || body?.code === 401 || body?.code === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  if (!body || body.code !== 0 || !body.data?.secretKey || !body.data?.aesKey || !body.data?.aesIv) {
    throw new YoudaoError('yd-upstream', `有道经典翻译服务返回异常${body ? `：${upstreamText(body.msg) || `HTTP ${response.status}`}` : ''}`);
  }
  classicKeys = {
    secretKey: String(body.data.secretKey), aesKey: String(body.data.aesKey), aesIv: String(body.data.aesIv),
    cookie, at: Date.now(),
  };
  return classicKeys;
}

/** The classic engine answers with AES-128-CBC ciphertext: md5(aesKey) is the key, md5(aesIv) the IV. */
export function decodeClassicPayload(payload, aesKey, aesIv) {
  try {
    const decipher = createDecipheriv('aes-128-cbc', md5Raw(aesKey), md5Raw(aesIv));
    return decipher.update(String(payload || ''), 'base64', 'utf8') + decipher.final('utf8');
  } catch { return ''; }
}

/** `translateResult` is paragraphs of segments; concatenated `tgt` fields are the translation. */
export function parseClassicTranslation(payload) {
  try {
    const parsed = JSON.parse(payload);
    if (parsed?.code !== 0) return '';
    const paragraphs = Array.isArray(parsed.translateResult) ? parsed.translateResult : [];
    return paragraphs
      .map(paragraph => (Array.isArray(paragraph) ? paragraph.map(segment => String(segment?.tgt || '')).join('') : ''))
      .filter(Boolean)
      .join('\n');
  } catch { return ''; }
}

async function callClassicTranslate(session, { text, from, to, signal }) {
  const keys = await fetchClassicKeys(session.cookie);
  const body = new URLSearchParams({
    i: text, from: LANGUAGE[from] || from || 'auto', to: LANGUAGE[to] || to || 'zh-CHS',
    useTerm: 'false', dictResult: 'true', keyid: 'webfanyi', noCheckPrivate: 'false',
    ...classicSignedParams(keys.secretKey, Date.now()),
  });
  let response;
  try {
    response = await fetch('https://dict.youdao.com/webtranslate', {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT, Cookie: session.cookie, Referer: 'https://fanyi.youdao.com/',
        Origin: 'https://fanyi.youdao.com', 'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean)),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new YoudaoError('yd-network', '无法连接有道翻译服务，请检查网络');
  }
  const decoded = decodeClassicPayload(await response.text(), keys.aesKey, keys.aesIv);
  // A cookie the server does not recognise yields either a plaintext error or a fake "demo"
  // translation, so both shapes surface as an auth problem the caller can refresh from.
  if (!decoded) throw new YoudaoError('yd-upstream', '有道翻译返回了无法解密的内容，请稍后重试');
  let parsed = null;
  try { parsed = JSON.parse(decoded); } catch { throw new YoudaoError('yd-upstream', '有道翻译返回了无法解析的内容，请稍后重试'); }
  if (parsed.code === 50) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  if (parsed.code !== 0) throw new YoudaoError('yd-upstream', `有道经典翻译返回错误${parsed.msg ? `：${upstreamText(parsed.msg)}` : `（${parsed.code}）`}`);
  const translated = parseClassicTranslation(decoded);
  if (!translated.trim()) throw new YoudaoError('yd-empty', '有道翻译没有返回文本，请稍后重试');
  return { text: translated.trim() };
}

/* ---------- public surface used by the Host controller ---------- */

function describe(session, running) {
  if (!session) {
    return {
      connected: false, phone: '', vip: '', source: '', clientRunning: running,
      error: running ? '还没有连接有道账号：点击「读取有道登录状态」' : '未检测到有道词典客户端，请先启动并登录有道词典',
    };
  }
  return {
    connected: true, phone: session.phone, vip: session.vip,
    source: session.source, clientRunning: running, error: '',
  };
}

export async function youdaoStatus() {
  const [saved, running] = await Promise.all([readSession().catch(() => null), clientRunning()]);
  if (saved) return describe(saved, running);
  // The debug port being absent no longer means the client is: the on-disk profile is enough.
  if (!running && !existsSync(cookieDatabase())) return describe(null, running);
  try {
    const session = await autoConnectClient();
    return describe(session, true);
  } catch (error) {
    return {
      ...describe(null, running),
      error: error instanceof YoudaoError ? error.message : (lastAutoError || '读取有道登录状态失败'),
    };
  }
}

function autoConnectClient() {
  if (!autoConnectPromise) {
    if (Date.now() - lastAutoAttempt < AUTO_CONNECT_RETRY_MS) {
      if (lastAutoError) return Promise.reject(new YoudaoError('yd-auth', lastAutoError));
      return Promise.resolve(null);
    }
    lastAutoAttempt = Date.now();
    autoConnectPromise = connectFromClient()
      .then(session => { lastAutoError = ''; return session; })
      .catch(error => { lastAutoError = error?.message || '读取有道登录状态失败'; throw error; })
      .finally(() => { autoConnectPromise = null; });
  }
  return autoConnectPromise;
}

/**
 * Saved credentials survive a closed client. When there is no saved session yet but the client
 * is running, reading it once is what makes the UI work without asking the user to press the
 * "读取有道登录状态" button. Failures such as "not signed in yet" are propagated as useful text.
 */
async function sessionOrAutoConnect() {
  const saved = await readSession().catch(() => null);
  if (saved) return saved;
  if (!(await clientRunning()) && !existsSync(cookieDatabase())) return null;
  await connectFromClient();
  return readSession().catch(() => null);
}

export async function connectFromClient(options = {}) {
  let credentials;
  try {
    credentials = await readClientCredentials();
  } catch (error) {
    // Client 11.3.30 only opens its debug port for accounts on Youdao's own whitelist, so on
    // most installs DevToolsActivePort never appears; the same credentials sit in the local
    // CEF profile and reading them keeps unlisted accounts working.
    if (!(error instanceof YoudaoError) || !['yd-client-not-running', 'yd-client-signed-out'].includes(error.code)) throw error;
    try {
      credentials = await readDiskCredentials();
    } catch (diskError) {
      // Only the explicit "读取有道登录状态" action may restart the running client to get
      // past the exclusive cookie-store lock; automatic paths just report it.
      if (!(diskError instanceof YoudaoError) || diskError.code !== 'yd-locked' || !options.restartClient) throw diskError;
      credentials = await readDiskCredentialsWithRestart();
    }
  }
  const account = await fetchAccount(credentials.cookie);
  const session = {
    cookie: credentials.cookie, token: credentials.token, phone: account.phone,
    vip: credentials.vip, source: 'client', savedAt: Date.now(),
  };
  await writeSession(session);
  secretCache = null;
  liveSecret = { key: '', at: 0 };
  lastAutoError = '';
  return describe(session, true);
}

export async function connectManual(request) {
  const cookie = typeof request?.cookie === 'string' ? request.cookie.trim() : '';
  const token = typeof request?.token === 'string' ? request.token.trim() : '';
  if (!cookie) throw new YoudaoError('yd-input', '请填写有道 Cookie');
  if (!token) throw new YoudaoError('yd-input', '请填写有道登录令牌（ydtoken）');
  const account = await fetchAccount(cookie);
  const session = { cookie, token, phone: account.phone, vip: '', source: 'manual', savedAt: Date.now() };
  await writeSession(session);
  secretCache = null;
  liveSecret = { key: '', at: 0 };
  return describe(session, await clientRunning());
}

export async function disconnectYoudao() {
  await rm(sessionFile, { force: true });
  secretCache = null;
  liveSecret = { key: '', at: 0 };
  lastAutoError = '';
  return describe(null, await clientRunning());
}

/** Launch the installed client so the user can sign in there; starting it twice is harmless. */
export async function openClient() {
  const executable = clientExecutable();
  if (!existsSync(executable)) {
    throw new YoudaoError('yd-client-missing', '没有找到有道词典的安装位置，请先安装有道词典桌面版');
  }
  if (await clientRunning()) return { opened: true, alreadyRunning: true };
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } catch (error) {
    throw new YoudaoError('yd-client-launch', `无法启动有道词典：${error?.message || error}`);
  }
  return { opened: true, alreadyRunning: false };
}

export async function translateYoudao({ text, from, to, signal }) {
  let session = await sessionOrAutoConnect();
  if (!session) throw new YoudaoError('yd-no-session', '还没有连接有道账号，请在翻译设置中使用有道翻译并读取登录状态');
  // The LLM engine is metered; while its quota is known to be exhausted the classic engine
  // serves every request, so the meter is not retried until the fallback window lapses.
  if (Date.now() < quotaExhaustedUntil) return classicWithRefresh(session, { text, from, to, signal });
  try {
    return await callTranslate(session, { text, from, to, signal });
  } catch (error) {
    if (!(error instanceof YoudaoError) || signal?.aborted) throw error;
    if (error.code === 'yd-quota') {
      quotaExhaustedUntil = Date.now() + CLASSIC_FALLBACK_MS;
      return classicWithRefresh(session, { text, from, to, signal });
    }
    if (error.code !== 'yd-auth') throw error;
    session = await refreshSession(session) || session;
    try {
      return await callTranslate(session, { text, from, to, signal });
    } catch (retry) {
      if (retry instanceof YoudaoError && retry.code === 'yd-quota' && !signal?.aborted) {
        quotaExhaustedUntil = Date.now() + CLASSIC_FALLBACK_MS;
        return classicWithRefresh(session, { text, from, to, signal });
      }
      throw retry;
    }
  }
}

/** The classic engine sees only the cookie, so a stale one is refreshed and retried once. */
async function classicWithRefresh(session, { text, from, to, signal }) {
  try {
    return await callClassicTranslate(session, { text, from, to, signal });
  } catch (error) {
    if (!(error instanceof YoudaoError) || error.code !== 'yd-auth' || signal?.aborted) throw error;
    const refreshed = await refreshSession(session);
    if (!refreshed) throw error;
    return callClassicTranslate(refreshed, { text, from, to, signal });
  }
}

/** The client refreshes its own cookies; pull one fresh copy from DevTools or the on-disk profile. */
async function refreshSession(session) {
  let credentials = null;
  try { credentials = await readClientCredentials(); }
  catch { credentials = await readDiskCredentials().catch(() => null); }
  if (!credentials) return null;
  const refreshed = { ...session, cookie: credentials.cookie, token: credentials.token };
  await writeSession({ ...refreshed, savedAt: Date.now() });
  secretCache = null;
  classicKeys = null;
  return refreshed;
}

/* ---------- realtime speech recognition (同传 / streaming ASR) ---------- */

// The client's own realtime path (c.youdao.com/simultaneous-interpretation-desktop) talks to
// dict-tongchuan-server with the signed-in cookies: /user/info hands out a short-lived wsToken,
// and the socket is opened as wss://…/tongchuan/v2/<wsToken>?…&sign=md5(wsToken+curtime+secretKey).
// secretKey comes from the native bridge (window.ydk.getSecretInfo), so it is read through the
// same DevTools session we already use for cookies. One socket carries PCM16 mono @16 kHz in
// both directions: we stream audio up, and recognition frames come back with source text and
// its translation already attached.
const TONGCHUAN = 'dict-tongchuan-server.youdao.com';
const REALTIME_LANGUAGE = { ...LANGUAGE, auto: 'zh-CHS' };

/** Map a plugin language id to the code the realtime endpoint expects. */
export function realtimeLanguage(value) {
  return REALTIME_LANGUAGE[value] || 'en';
}

let liveSecret = { key: '', at: 0 };

async function readTargetSecret(target, deadline) {
  const left = () => Math.max(400, deadline - Date.now());
  let client;
  try { client = await connectWebSocket(target.webSocketDebuggerUrl, Math.min(4000, left())); }
  catch { return ''; }
  try {
    await client.request('Runtime.enable', {}, Math.min(2000, left())).catch(() => {});
    const result = await client.request('Runtime.evaluate', {
      expression: `(async () => {
        if (!window.ydk || typeof window.ydk.getSecretInfo !== 'function') return '';
        return await new Promise(resolve => {
          try { window.ydk.getSecretInfo({ from: 'Tongchuan', success: value => resolve(value && value.secretKey ? String(value.secretKey) : ''), fail: () => resolve('') }); }
          catch { resolve(''); }
        });
      })()`,
      awaitPromise: true,
      returnByValue: true,
    }, Math.min(4000, left()));
    const key = result?.result?.value;
    return typeof key === 'string' ? key : '';
  } catch { return ''; } finally { client.close(); }
}

async function readBridgeSecret() {
  const deadline = Date.now() + CREDENTIAL_BUDGET;
  const port = await debugPort();
  const targets = (await debugTargets(port)).slice(0, 6);
  if (targets.length === 0) throw new YoudaoError('yd-realtime-unavailable', '有道词典没有可读取的窗口，请打开有道词典主窗口后重试');
  // Only the bridge-enabled pages answer, and which one that is depends on the client version,
  // so all of them are asked at once instead of being walked one 4 s timeout at a time.
  const keys = await Promise.all(targets.map(target => readTargetSecret(target, deadline)));
  const key = keys.find(value => value !== '');
  if (key) return key;
  throw new YoudaoError('yd-realtime-unavailable', '无法从有道词典读取同传密钥，请确认有道词典已启动并登录');
}

async function secretKeyForSpeech(force = false) {
  if (!force && liveSecret.key && Date.now() - liveSecret.at < 10 * 60 * 1000) return liveSecret.key;
  const key = await readBridgeSecret();
  liveSecret = { key, at: Date.now() };
  return key;
}

export function pointSigned(params, pointParam, secretKey) {
  const names = Object.keys(params).filter(name => name !== 'sign' && params[name] !== '' && params[name] !== undefined && params[name] !== null && pointParam.split(',').includes(name));
  const parts = names.sort().map(name => `${name}=${params[name]}`);
  parts.push(`key=${secretKey}`);
  return md5(parts.join('&'));
}

async function tongchuanToken(session, force = false) {
  const secretKey = await secretKeyForSpeech(force);
  const params = {
    imei: '1', keyfrom: 'deskdict.Main', client: 'deskdict', product: 'deskdict',
    mysticTime: Date.now(), pointParam: 'mysticTime,client,product', isGetToken: 'true',
  };
  const query = new URLSearchParams({
    ...params, keyid: 'tongchuan-server', sign: pointSigned(params, params.pointParam, secretKey),
  });
  let response;
  try {
    response = await fetch(`https://${TONGCHUAN}/user/info?${query}`, {
      headers: { 'User-Agent': USER_AGENT, Cookie: session.cookie, Origin: 'https://c.youdao.com', Referer: 'https://c.youdao.com/' },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new YoudaoError('yd-network', '无法连接有道同传服务，请检查网络后重试');
  }
  if (response.status === 401 || response.status === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  const body = await response.json().catch(() => null);
  if (body?.code !== 0 || !body?.data?.wsToken) {
    const message = String(body?.msg || '');
    if (/签名/.test(message)) throw new YoudaoError('yd-signature', '有道同传鉴权失败，请重新读取有道登录状态');
    if (/登录|401/.test(message)) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
    throw new YoudaoError('yd-upstream', `有道同传服务返回异常：${upstreamText(message) || `HTTP ${response.status}`}`);
  }
  return { token: String(body.data.wsToken), remainTime: Number(body.data.remainTime) || 0 };
}

/**
 * Signed POST to the interpretation server. The desktop client signs exactly
 * `mysticTime,client,product` (its axios interceptor whitelists those three) and sends everything
 * else — `keyid` included — as unsigned query fields, so the same rule applies here.
 */
async function tongchuanPost(session, path, params = {}, force = false) {
  const secretKey = await secretKeyForSpeech(force);
  const base = {
    imei: '1', keyfrom: 'deskdict.Main', client: 'deskdict', product: 'deskdict',
    mysticTime: Date.now(), pointParam: 'mysticTime,client,product',
  };
  const query = new URLSearchParams({
    ...base, ...params, keyid: 'tongchuan-server', sign: pointSigned(base, base.pointParam, secretKey),
  });
  let response;
  try {
    response = await fetch(`https://${TONGCHUAN}${path}?${query}`, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT, Cookie: session.cookie, Origin: 'https://c.youdao.com',
        Referer: 'https://c.youdao.com/', 'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: '',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new YoudaoError('yd-network', '无法连接有道同传服务，请检查网络后重试');
  }
  if (response.status === 401 || response.status === 403) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
  const body = await response.json().catch(() => null);
  if (body?.code !== 0) {
    const message = String(body?.msg || '');
    if (/签名/.test(message)) throw new YoudaoError('yd-signature', '有道同传鉴权失败，请重新读取有道登录状态');
    if (/登录|401/.test(message)) throw new YoudaoError('yd-auth', '有道登录状态已失效，请在翻译设置中重新读取有道登录状态');
    throw new YoudaoError('yd-upstream', `有道同传服务返回异常：${upstreamText(message) || `HTTP ${response.status}`}`);
  }
  return body;
}

/**
 * Meeting mode keeps one interpretation session alive across silences. Without a meeting the
 * server applies single-shot semantics: it ends the session as soon as it hears no speech
 * (status 4, 未检测到声音), which is what made continuous recognition stop by itself.
 */
export async function createMeeting(session) {
  let body;
  try {
    body = await tongchuanPost(session, '/meeting/create');
  } catch (error) {
    if (error?.code !== 'yd-signature') throw error;
    body = await tongchuanPost(session, '/meeting/create', {}, true);
  }
  const data = body?.data || {};
  if (!data.meetingId) throw new YoudaoError('yd-meeting', `有道会议模式不可用：${upstreamText(body?.msg) || '创建同传会议失败'}`);
  return {
    meetingId: String(data.meetingId),
    meetingLink: String(data.meetingLink || ''),
    meetingUid: String(data.meetingUid || ''),
  };
}

/** Best-effort: a leftover meeting is harmless, but it keeps showing in the client's history. */
export async function exitMeeting(session, meetingId) {
  if (!session || !meetingId) return;
  await tongchuanPost(session, '/meeting/exit', { meetingId }).catch(() => {});
}

/** Remaining realtime minutes, so the meeting panel can warn before a long session runs dry. */
export async function youdaoSpeechStatus() {
  let session;
  try { session = await sessionOrAutoConnect(); }
  catch (error) { return { connected: false, remainTime: 0, error: error?.message || String(error) }; }
  if (!session) return { connected: false, remainTime: 0, error: '' };
  try {
    const { remainTime } = await tongchuanToken(session);
    return { connected: true, remainTime, error: '' };
  } catch (error) {
    return { connected: false, remainTime: 0, error: error?.message || String(error) };
  }
}

/**
 * One realtime recognition session. `push` feeds raw PCM16 mono 16 kHz and every recognition
 * frame is forwarded to `onEvent` with both the source text and Youdao's translation.
 */
export class YoudaoRealtime {
  static async open({ from = 'zh-CHS', to = 'en', onEvent = () => {}, signal, vad, meeting = false, meetingId = '' } = {}) {
    const session = await sessionOrAutoConnect();
    if (!session) throw new YoudaoError('yd-no-session', '还没有连接有道账号，请先在翻译设置中读取有道登录状态');
    let ownedMeeting = '';
    if (meeting && !meetingId) {
      const created = await createMeeting(session);
      meetingId = created.meetingId;
      ownedMeeting = created.meetingId;
    }
    const source = realtimeLanguage(from);
    const target = realtimeLanguage(to);
    let ticket;
    let curtime;
    let secretKey;
    let socket;
    let live;
    try {
      try {
        ticket = await tongchuanToken(session);
      } catch (error) {
        if (error?.code !== 'yd-signature') throw error;
        ticket = await tongchuanToken(session, true);
      }
      curtime = Math.floor(Date.now() / 1000);
      secretKey = await secretKeyForSpeech();
      // Meeting mode leaves the VAD parameters to the server; single-shot translation asks for long
      // trailing silence so one utterance is not cut in half. A short tail is what makes a continuous
      // meeting stream yield a finalized line while the user is still speaking.
      const head = vad?.head ?? 10000;
      const tail = vad?.tail ?? 10000;
      const params = {
        from: source, to: target, curtime: String(curtime),
        sign: md5(`${ticket.token}${curtime}${secretKey}`), muteStatus: '0',
      };
      if (meetingId) params.meetingId = meetingId;
      else {
        if (head > 0) params.vadHeadSil = String(head);
        if (tail > 0) params.vadTailSil = String(tail);
      }
      const query = new URLSearchParams(params);
      // A socket that re-joins a meeting it did not create is still the host of that channel.
      live = new YoudaoRealtime({ onEvent, remainTime: ticket.remainTime, meetingId, session, ownedMeeting, host: Boolean(meeting) });
      try {
        socket = await connectWebSocket(`wss://${TONGCHUAN}/tongchuan/v2/${encodeURIComponent(ticket.token)}?${query}`, 8000, {
          closeMessage: '有道连接已断开',
          onMessage: frame => live.#receive(frame),
          onClose: error => live.#finish(error),
        });
      } catch (error) {
        throw new YoudaoError('yd-network', `无法连接有道同传服务：${error?.message || error}`);
      }
    } catch (error) {
      if (ownedMeeting) void exitMeeting(session, ownedMeeting);
      throw error;
    }
    live.#attach(socket);
    if (signal) {
      if (signal.aborted) { live.stop(); throw new YoudaoError('aborted', '已取消'); }
      signal.addEventListener('abort', () => live.stop(), { once: true });
    }
    return live;
  }

  #socket = null;
  #onEvent = () => {};
  #beat = null;
  #ended = false;
  #started = false;
  #prestart = [];
  #prestartBytes = 0;
  #stopTimer = null;
  #startTimer = null;
  #meetingId = '';
  #session = null;
  // The meeting this instance is responsible for: created here, or adopted by a reconnect that
  // re-joins it. It is left only when the caller is done with the session (stop/exitNow) or gives
  // up (abandonMeeting) — never when a socket merely drops, because that socket is usually
  // re-joined into the very same meeting and leaving it would kill the session.
  #room = '';
  #pendingExit = '';
  #host = false;
  #intentional = false;
  remainTime = 0;
  dropped = 0;

  constructor({ onEvent, remainTime, meetingId = '', session = null, ownedMeeting = '', host = false }) {
    this.#onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.remainTime = remainTime;
    this.#meetingId = meetingId;
    this.#session = session;
    this.#host = Boolean(ownedMeeting) || Boolean(host);
    this.#room = ownedMeeting || (this.#host ? meetingId : '');
  }

  #attach(socket) {
    this.#socket = socket;
    // As the meeting host this client opens the channel itself; the server sends no recognition
    // frames (and no `started`) until the host flips the meeting's TC status to 1. A socket that
    // re-joins an existing meeting is still the host, so it opens the channel again.
    if (this.#host && this.#room) {
      this.#socket.sendText(JSON.stringify({ action: 'modify_tc_status', meetingId: this.#room, status: 1 }));
    }
    this.#beat = setInterval(() => {
      if (this.#ended) return;
      const payload = { action: 'heart_beat', meetingId: this.#meetingId || undefined, sequence: Date.now() };
      this.#socket?.sendText(JSON.stringify(payload));
    }, 30000);
    this.#beat.unref?.();
    // The server answers `started` once the channel is open; until then every frame is held back.
    // If that answer never comes the microphone would stay open with no transcript and no error
    // (a rejected `modify_tc_status` looks exactly like this), so give up loudly instead.
    this.#startTimer = setTimeout(() => {
      if (this.#started || this.#ended) return;
      this.#emit({ type: 'error', text: '有道识别通道没有就绪：服务端未返回开始信号，请重新开始', code: 'yd-nostart' });
      this.#finish(new YoudaoError('yd-realtime-unavailable', '有道识别通道没有就绪'));
    }, 6000);
    this.#startTimer.unref?.();
  }

  #emit(event) {
    try { this.#onEvent(event); } catch {}
  }

  #finish(reason) {
    if (this.#ended) return;
    this.#ended = true;
    this.#prestart = [];
    this.#prestartBytes = 0;
    clearInterval(this.#beat);
    clearTimeout(this.#stopTimer);
    clearTimeout(this.#startTimer);
    const code = reason && typeof reason === 'object' && 'code' in reason ? String(reason.code || '') : '';
    this.#emit({ type: 'ended', code, reason: reason?.message || '' });
    try { this.#socket?.close(); } catch {}
    if (this.#room) {
      // Leaving the meeting here would end the very session the caller is about to reconnect into,
      // and every network blip would leave another dead meeting in the account history. The room is
      // therefore parked until the caller either re-joins it (releaseMeeting) or gives up.
      if (this.#intentional) void exitMeeting(this.#session, this.#room);
      else this.#pendingExit = this.#room;
      this.#room = '';
    }
  }

  #receive(frame) {
    if (this.#ended) return;
    let message;
    try { message = JSON.parse(frame.toString('utf8')); } catch { return; }
    const action = message?.action;
    if (action === 'started') {
      // The host already opened the channel right after the socket came up (see #attach); sending
      // `modify_tc_status` twice makes the server answer 操作失败, so this stays a plain signal.
      this.#started = true;
      clearTimeout(this.#startTimer);
      for (const chunk of this.#prestart) this.#sendChunk(chunk);
      this.#prestart = [];
      this.#prestartBytes = 0;
      this.#emit({ type: 'started' });
      return;
    }
    if (action === 'recognition') {
      const result = message.result;
      if (message.errorCode === 0) {
        // Heartbeat-style "OK" frames carry no result; only frames with text become events.
        const text = result ? String(result.context || '').trim() : '';
        if (!text) return;
        this.#emit({
          type: result.partial ? 'partial' : 'final',
          text,
          translation: String(result.tranContent || ''),
          segId: Number(result.segId) || 0,
          start: Number(result.bg) || 0,
          end: Number(result.ed) || 0,
        });
        return;
      }
      if ([2103, 2104, 2105].includes(Number(message.errorCode))) { this.#finish(new YoudaoError('yd-nosound', upstreamText(message.msg) || '有道同传会话已结束')); return; }
      if (Number(message.errorCode) === 2004) return;
      this.#emit({ type: 'error', text: String(message.msg || '有道识别失败'), code: Number(message.errorCode) || 0 });
      return;
    }
    if (action === 'overtime') { this.#emit({ type: 'overtime' }); this.#finish(new YoudaoError('yd-overtime', '有道同传时长已用完')); return; }
    if (action === 'error') {
      if ([2103, 2104, 2105].includes(Number(message.errorCode))) { this.#finish(new YoudaoError('yd-nosound', upstreamText(message.msg) || '有道同传会话已结束')); return; }
      if (Number(message.errorCode) === 2004) return;
      this.#emit({ type: 'error', text: String(message.msg || '有道识别失败'), code: Number(message.errorCode) || 0 });
      return;
    }
    if (action === 'stop' || action === 'meeting_end') { this.#finish(this.#stopTimer ? null : new YoudaoError('yd-ended', '')); return; }
  }

  /** The meeting this instance joined, so a reconnect can continue it instead of creating one. */
  get meetingId() {
    return this.#meetingId;
  }

  /** The caller re-joined this meeting on another socket: this socket leaves nothing behind. */
  releaseMeeting() {
    this.#pendingExit = '';
    this.#room = '';
  }

  /** The caller will not reconnect: leave the meeting so it does not linger in the account history. */
  abandonMeeting() {
    const meeting = this.#pendingExit || this.#room;
    this.#pendingExit = '';
    this.#room = '';
    if (meeting) void exitMeeting(this.#session, meeting);
  }

  /** Host shutdown: leave the meeting now instead of waiting for the final-segment flush. */
  exitNow() {
    if (this.#ended) { this.abandonMeeting(); return; }
    this.#intentional = true;
    this.#ended = true;
    clearInterval(this.#beat);
    clearTimeout(this.#stopTimer);
    clearTimeout(this.#startTimer);
    try { if (this.#host && this.#room) this.#socket?.sendText(JSON.stringify({ action: 'modify_tc_status', meetingId: this.#room, status: 0 })); } catch {}
    try { this.#socket?.close(); } catch {}
    if (this.#room) { const meeting = this.#room; this.#room = ''; this.#pendingExit = ''; void exitMeeting(this.#session, meeting); }
  }

  get active() {
    return !this.#ended;
  }

  /** Bytes still queued for the wire; a slow uplink must drop audio, never grow memory. */
  get backlog() {
    return Number(this.#socket?.buffered?.()) || 0;
  }

  #sendChunk(chunk) {
    if (this.#ended || !chunk?.length) return;
    if (this.backlog > UPLINK_LIMIT) { this.dropped += chunk.length; return; }
    this.dropped = 0;
    this.#socket?.sendBinary(chunk);
  }

  /** Send one PCM16 mono 16 kHz chunk. */
  push(chunk) {
    if (this.#ended || !chunk?.length) return;
    if (!this.#started) {
      // Wait for `started` before sending PCM frames: sending audio while `modify_tc_status`
      // is still settling can make the server end the socket right away.
      while (this.#prestart.length && this.#prestartBytes + chunk.length > PRESTART_LIMIT) {
        this.#prestartBytes -= this.#prestart.shift().length;
      }
      this.#prestart.push(Buffer.from(chunk));
      this.#prestartBytes += chunk.length;
      return;
    }
    this.#sendChunk(chunk);
  }

  stop() {
    // Already finished: the caller is done, so settle whatever the socket left behind.
    if (this.#ended) { this.abandonMeeting(); return; }
    if (this.#stopTimer) return;
    this.#intentional = true;
    // Server-side VAD flushes the last utterance after the end marker, so give it a moment
    // before the socket is closed for good.
    // The client sends the end marker as a binary frame (its own StringToBinary + wsSend path),
    // and the server answers it with the last finalized segment before closing.
    if (this.#host && this.#room) {
      this.#socket?.sendText(JSON.stringify({ action: 'modify_tc_status', meetingId: this.#room, status: 0 }));
      this.#stopTimer = setTimeout(() => this.#finish(null), 4000);
    } else {
      this.#socket?.sendBinary(Buffer.from('{"end": "true"}', 'utf8'));
      this.#stopTimer = setTimeout(() => this.#finish(null), 4000);
    }
    this.#stopTimer.unref?.();
  }
}
