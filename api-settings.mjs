import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Translation endpoint settings. The API key is stored as plain JSON at this
 * path (see docs/API-KEY-STORAGE.md); file permissions are advisory on Windows
 * and any process running as the user can read the key.
 */
export const settingsFile = join(homedir(), '.dsh', 'translator', 'translation-api.json');

async function writeSettingsFile(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Only these backends exist: the user's own OpenAI-compatible endpoint, or Youdao. */
export function backendOf(value, fallback = 'custom') {
  return value === 'youdao' || value === 'custom' ? value : fallback;
}

/** Read and parse the settings file; a missing file falls back to plugin defaults. */
export async function readApi(defaults, file = settingsFile) {
  const backend = backendOf(defaults.translationBackend);
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { base: defaults.translationApiBase, model: defaults.translationModel, key: defaults.translationApiKey === 'xxxxx' ? '' : defaults.translationApiKey || '', backend };
    throw new Error(`无法读取翻译接口配置：${file}（${error.code || error.message}）。请检查文件权限，或将该文件改名备份后重新保存配置。`);
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) {
    // Never fall back to an empty config: that would silently replace the user's
    // endpoint/key on the next save. Name the file and the recovery step instead.
    throw new Error(`翻译接口配置已损坏，无法解析：${file}（${error.message}）。请先备份该文件（例如改名为 ${file}.bak），再删除或重置它后重新保存配置。`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.base !== 'string' || typeof parsed.model !== 'string') {
    // Syntactically valid but not a settings object (e.g. `null` or `{}`): same recovery.
    throw new Error(`翻译接口配置缺少 base/model 字段：${file}。请先备份该文件（例如改名为 ${file}.bak），再删除或重置它后重新保存配置。`);
  }
  const rawKey = typeof parsed.key === 'string' ? parsed.key : '';
  // 1.1.6 briefly wrote DPAPI blobs here. 1.1.7 deliberately does not decrypt
  // them (that path used PowerShell DPAPI, which triggered EDR alerts), so a
  // legacy blob is treated as "no key configured" until the user re-enters it.
  const key = rawKey.startsWith('dpapi:v1:') ? '' : rawKey;
  return { base: parsed.base, model: parsed.model, key, backend: backendOf(parsed.backend, backend) };
}

/**
 * Recovery for a settings file that cannot be parsed: keep the damaged file as a timestamped
 * backup and hand the plugin defaults back to the caller, so the panel can save again.
 * The backup keeps whatever key was in the broken file; nothing is deleted silently.
 */
export async function resetApi(defaults, file = settingsFile) {
  const fallback = {
    base: defaults.translationApiBase,
    model: defaults.translationModel,
    key: defaults.translationApiKey === 'xxxxx' ? '' : defaults.translationApiKey || '',
    backend: backendOf(defaults.translationBackend),
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { await rename(file, `${file}.${stamp}.bak`) }
  catch (error) { if (error.code !== 'ENOENT') throw new Error(`无法备份损坏的翻译接口配置：${file}（${error.code || error.message}）`) }
  return fallback;
}

export async function saveApi(current, draft, file = settingsFile) {
  const backend = backendOf(draft?.backend, current.backend);
  const baseInput = typeof draft?.base === 'string' ? draft.base.trim() : '';
  const modelInput = typeof draft?.model === 'string' ? draft.model.trim() : '';
  const keyInput = typeof draft?.key === 'string' ? draft.key.trim() : '';
  let base = current.base;
  let model = current.model;
  let key = current.key;
  if (backend === 'custom') {
    // The custom endpoint is the only backend whose address/model/key are validated.
    let url;
    try { url = new URL(baseInput); } catch { throw new Error('请输入完整的 API 基础地址'); }
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) || url.username || url.password || url.hash || url.search) throw new Error('请使用 HTTPS 地址（本机可用 HTTP），不要包含凭据、查询参数或片段');
    base = url.href.replace(/\/+$/, '');
    if (!modelInput) throw new Error('请填写模型 ID');
    const same = base === current.base.replace(/\/+$/, '');
    if (!same && current.key && !keyInput && !draft.clear) throw new Error('地址已更改，请输入新密钥，或选择不使用密钥');
    model = modelInput;
    key = draft.clear ? '' : keyInput || (same ? current.key : '');
  }
  const next = { base, model, key, backend };
  // Refuse to clobber a file that exists but cannot be parsed: the caller reached
  // this point without readApi(), and overwriting would destroy the user's only copy.
  let existing;
  try { existing = await readFile(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing !== undefined) {
    try { JSON.parse(existing); }
    catch { throw new Error(`翻译接口配置已损坏，未覆盖：${file}。请先备份该文件（例如改名为 ${file}.bak），再删除或重置它后重新保存配置。`); }
  }
  await writeSettingsFile(file, next);
  return { base, model, key, backend };
}
