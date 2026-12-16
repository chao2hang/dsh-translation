/**
 * Youdao backend: reuse the YoudaoDict desktop client the user already signed in to.
 *
 * The client ships a Chromium (CEF) window with a local DevTools endpoint. Reading the
 * live profile gives us the session cookies and the `ydtoken` the client itself uses, so
 * no separate Youdao login is needed when the client is installed and signed in. Those
 * credentials are then replayed against the same AI translation endpoints the client
 * calls (`luna-ai.youdao.com/translate_llm/*`).
 *
 * The credential file is plain JSON under ~/.dsh/translator (same storage policy as the
 * custom endpoint key, see docs/API-KEY-STORAGE.md); it never leaves this machine.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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

export function md5(value) {
  return createHash('md5').update(value, 'utf8').digest('hex');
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

/** Cheap liveness probe used by the settings card. */
export async function clientRunning() {
  try {
    const port = await debugPort();
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch { return false; }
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

async function readSession() {
  let raw;
  try { raw = await readFile(sessionFile, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.cookie !== 'string' || !parsed.cookie) return null;
    return {
      cookie: parsed.cookie,
      token: typeof parsed.token === 'string' ? parsed.token : '',
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      vip: typeof parsed.vip === 'string' ? parsed.vip : '',
      source: parsed.source === 'manual' ? 'manual' : 'client',
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch { return null; }
}

/**
 * Windows ignores the POSIX mode of `writeFile`, so the file keeps the ACL it inherited from the
 * profile directory (the signed-in user, SYSTEM and Administrators). Re-granting it to this
 * account only, with inheritance removed, is attempted best-effort: a failure leaves the
 * inherited ACL in place rather than locking the user out of their own file.
 */
async function restrictToCurrentUser(path) {
  if (process.platform !== 'win32') return;
  const account = process.env.USERNAME;
  if (!account) return;
  await new Promise(resolve => {
    const child = spawn('icacls', [path, '/inheritance:r', '/grant:r', `${account}:F`], { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
}

async function writeSession(session) {
  await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 });
  const temp = `${sessionFile}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(session), { mode: 0o600, flag: 'wx' });
    await rename(temp, sessionFile);
  } finally { await rm(temp, { force: true }); }
  await restrictToCurrentUser(sessionFile);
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

async function fetchSecret(token, cookie) {
  const now = Date.now();
  if (secretCache && secretCache.token === token && now - secretCache.at < 10 * 60 * 1000) return secretCache.key;
  const query = new URLSearchParams({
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
  const body = {
    from: LANGUAGE[from] || from || 'auto',
    to: LANGUAGE[to] || to || 'zh-CHS',
    i: text,
    yduuid: 'abcdefg',
    client: 'deskdict',
    appVersion: APP_VERSION,
    vendor: 'deskdict',
    token: session.token,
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
  if (saved || !running) return describe(saved, running);
  try {
    const session = await autoConnectClient();
    return describe(session, true);
  } catch (error) {
    return {
      ...describe(null, true),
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
  if (!(await clientRunning())) return null;
  await connectFromClient();
  return readSession().catch(() => null);
}

export async function connectFromClient() {
  const credentials = await readClientCredentials();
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
    const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (error) {
    throw new YoudaoError('yd-client-launch', `无法启动有道词典：${error?.message || error}`);
  }
  return { opened: true, alreadyRunning: false };
}

export async function translateYoudao({ text, from, to, signal }) {
  let session = await sessionOrAutoConnect();
  if (!session) throw new YoudaoError('yd-no-session', '还没有连接有道账号，请在翻译设置中使用有道翻译并读取登录状态');
  try {
    return await callTranslate(session, { text, from, to, signal });
  } catch (error) {
    if (!(error instanceof YoudaoError) || error.code !== 'yd-auth' || signal?.aborted) throw error;
    // The client refreshes its own cookies; pull one fresh copy and retry exactly once.
    const credentials = await readClientCredentials().catch(() => null);
    if (!credentials) throw error;
    session = { ...session, cookie: credentials.cookie, token: credentials.token };
    await writeSession({ ...session, savedAt: Date.now() });
    secretCache = null;
    return callTranslate(session, { text, from, to, signal });
  }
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
