# Translation API key and session storage

The translation endpoint settings live in one file:

```
%USERPROFILE%\.dsh\translator\translation-api.json
```

Shape:

```json
{ "base": "https://translation.example.com/v1", "model": "Hy-MT2-1.8B", "key": "sk-...", "backend": "custom" }
```

`backend` is `custom` (the endpoint above) or `youdao`. Saving with `youdao` leaves `base`/`model`/`key` untouched and skips endpoint validation, so switching back and forth does not lose the configured endpoint.

The Youdao backend keeps its own cache at `%USERPROFILE%\.dsh\translator\youdao-session.json` as plain JSON.

## What protects it

- **These files are not encrypted.** The API key and Youdao cookies/token are stored as plain JSON. Version 1.1.6 briefly used Windows DPAPI (through PowerShell) for these two files, but those calls generated EDR "Suspicious DPAPI Activity" alerts; 1.1.7 intentionally removed encryption from storage.
- The directory is created with mode `0700` and files with mode `0600` through a temp file plus atomic rename, so a crash cannot leave a half-written file. On Windows those POSIX modes are advisory. The API settings file relies on the inherited ACL of the user's profile; the Youdao session write additionally runs `icacls <file> /inheritance:r /grant:r "<user>:F"` best-effort. These are not a security boundary: any process running as the same Windows user, backup/indexing tools, and some security agents can read these files. Do not place this directory on a synced or shared drive, and do not include it in a backup you share.
- The file is only read by the Host process (`api-settings.mjs`) when translating, reading or saving the panel's 翻译接口 tab. The key is never returned to the renderer: `apiSettings()` reports `hasKey` only.
- `youdao-session.json` does **not** contain a password: the Host reads the cookies the Youdao desktop client already holds (CEF DevTools endpoint or the client's CEF profile) or receives them from the manual paste field, then validates them against `dict.youdao.com/login/acc/query/accountinfo`. Those cookies are equivalent to being signed in, so treat this file as a credential: it is only returned to the renderer as `phone`/`vip`/`connected`, never as the raw cookie or token.
- `logs/diagnostic.jsonl` never contains the key, cookies, tokens, audio, request text or translation text. Translation diagnostics record bounded metadata only: HTTP status, reason code and character counts of upstream bodies.

## Upgrading from 1.1.6 (formerly encrypted files)

Version 1.1.7 no longer runs the DPAPI decryption path:

- If `translation-api.json` contains a `dpapi:v1:` value in `key`, it is treated as **not configured** rather than being sent as an API key. Open the 翻译接口 tab and enter the key again.
- If `youdao-session.json` contains a DPAPI blob, it is not valid JSON and is treated as absent; read the Youdao login state again (or paste credentials) to recreate the plaintext file.
- Saving the settings or reconnecting Youdao overwrites the old protected value with plain JSON. No script attempts to decrypt or recover the old value.

## Failure handling

- Missing file: the plugin falls back to the configured defaults (`translationApiBase` / `translationModel`, empty key).
- Unreadable file (permissions, sharing violation): the error names the path and suggests renaming it aside.
- Corrupt JSON: `readApi()` throws an actionable error naming the file and suggesting a backup (`translation-api.json.bak`) plus a reset. It never falls back to an empty config, because the next save would then silently replace the user's endpoint and key.
- Valid JSON with the wrong shape (for example `null` or `{}`): the same actionable error, because a settings object needs string `base` and `model` fields.
- `saveApi()` re-checks the existing file and refuses to overwrite a file that exists but cannot be parsed.

Recovery: rename the file to `translation-api.json.bak`, reopen the panel's 翻译接口 tab, and save the settings again.

## Youdao backend notes

- Reading the client's login state goes through the client's CEF debug port when it is exposed. Client 11.3.30 opens that port only for accounts on Youdao's own server-side whitelist, so the Host falls back to reading the same credentials from the client's CEF profile on disk. **That read path still uses Windows DPAPI (through PowerShell) to unwrap the client's `Local State` master key** — it is separate from plugin storage and only runs when reading the client profile; it can produce the same kind of EDR alert. The running client locks the cookie store exclusively, so the settings button stops YoudaoDict for the read and relaunches it immediately afterwards; no other path restarts the client. If neither read works, the panel says so and offers to launch the client; the manual paste path is the last fallback.
- The Host exchanges the cached credentials for a short-lived signing key every 10 minutes, and retries once with freshly read client credentials when Youdao answers 401/403. A quota/VIP rejection (`601 无可用次数`) is reported as-is and is not retried.
- The signing-key endpoint rotates `ydtoken` (the desktop client writes the new one back to localStorage); the Host refreshes the cached session the same way, so the cached token stays the one the server issued last.
- Nothing about the Youdao account is sent anywhere except `dict.youdao.com` (account check, classic translation) and `luna-ai.youdao.com` (LLM translation). The classic YNMT engine is the unmetered fallback when the LLM engine answers 601.
- Credential reads are bounded: every client window is probed in parallel and the whole read gives up after 8 s, so a CEF window that stopped answering cannot hang the settings card. A failed handshake is reset (RST) instead of being left half-open.
- A settings file that cannot be parsed no longer dead-ends the panel: `重置为默认配置` renames it to `translation-api.json.<timestamp>.bak` and restores the plugin defaults, so the damaged file is never overwritten and whatever key it held is kept.

## Platform note

The plugin targets Windows (audio capture and Youdao client integration). Storage itself does not require DPAPI and works on the platforms Node's `fs` supports; the Youdao profile fallback and `icacls` are Windows-only.
