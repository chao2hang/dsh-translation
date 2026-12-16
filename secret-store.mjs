import { spawn } from 'node:child_process';

/** Prefix kept in JSON/plain files so encrypted values remain self-describing. */
export const PROTECTED_PREFIX = 'dpapi:v1:';

// Avoid spawning PowerShell for every translation request. The encrypted blob is the cache key, so
// rotating a key or replacing the session file invalidates the entry automatically.
const secretCache = new Map();

const PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$raw = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$out = [Security.Cryptography.ProtectedData]::Protect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($out))',
].join('; ');

const UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$raw = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$out = [Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($out))',
].join('; ');

export function isProtectedSecret(value) {
  return typeof value === 'string' && value.startsWith(PROTECTED_PREFIX);
}

function runPowerShell(script, input) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('本插件的加密存储仅支持 Windows DPAPI'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error('DPAPI 操作超时'));
    }, 15000);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(new Error(`无法启动 DPAPI：${error?.message || error}`)));
    child.on('close', code => {
      if (code === 0) finish(null, stdout.trim());
      else finish(new Error(`DPAPI 操作失败：${stderr.trim().slice(0, 300) || `PowerShell 退出码 ${code}`}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Encrypt a UTF-8 secret for the current Windows account. */
export async function protectSecret(value) {
  const input = Buffer.from(String(value), 'utf8').toString('base64');
  const output = await runPowerShell(PROTECT_SCRIPT, input);
  if (!output) throw new Error('DPAPI 没有返回加密结果');
  return `${PROTECTED_PREFIX}${output}`;
}

/** Decrypt a value previously produced by protectSecret. */
export async function unprotectSecret(value) {
  if (!isProtectedSecret(value)) throw new Error('凭据不是受保护格式');
  const blob = value.slice(PROTECTED_PREFIX.length);
  if (secretCache.has(blob)) return secretCache.get(blob);
  const output = await runPowerShell(UNPROTECT_SCRIPT, blob);
  if (!output) throw new Error('DPAPI 没有返回解密结果');
  const plain = Buffer.from(output, 'base64').toString('utf8');
  if (secretCache.size >= 32) secretCache.delete(secretCache.keys().next().value);
  secretCache.set(blob, plain);
  return plain;
}
