# Translation API key storage

The translation endpoint settings live in one file:

```
%USERPROFILE%\.dsh\translator\translation-api.json
```

Shape:

```json
{ "base": "https://translation.example.com/v1", "model": "Hy-MT2-1.8B", "key": "<api key>", "backend": "custom" }
```

`backend` is `custom` (the endpoint above) or `youdao`. Saving with `youdao` leaves `base`/`model`/`key` untouched and skips endpoint validation, so switching back and forth does not lose the configured endpoint.

The Youdao backend keeps its own cache at `%USERPROFILE%\.dsh\translator\youdao-session.json`:

```json
{ "cookie": "DICT_SESS=…; DICT_LOGIN=…", "token": "<ydtoken>", "phone": "…", "vip": "SVIP", "source": "client", "savedAt": 1765000000000 }
```

## What protects it today

- The directory is created with mode `0700` and the file is written with mode `0600` through a temp file plus atomic rename, so a crash cannot leave a half-written file.
- On Windows those POSIX modes are advisory, so after each write the Host also runs `icacls <file> /inheritance:r /grant:r "<user>:F"` (best-effort: a failure keeps the inherited ACL instead of locking the file). The result names only the signed-in user, `SYSTEM` and `Administrators`. Any process running as the same user — other plugins, backup tools and some indexing/AV agents — can still read the key, so do not place this directory on a synced or shared drive, and do not include it in a backup you share.
- The file is only read by the Host process (`api-settings.mjs`) when translating, reading or saving the panel's 翻译接口 tab. The key is never returned to the renderer: `apiSettings()` reports `hasKey` only.
- `youdao-session.json` is written with the same modes and atomic rename. It does **not** contain a password: the Host reads the cookies the Youdao desktop client already holds (CEF DevTools endpoint) or receives them from the manual paste field, then validates them against `dict.youdao.com/login/acc/query/accountinfo`. Those cookies are equivalent to being signed in, so treat this file as a credential: it is only returned to the renderer as `phone`/`vip`/`connected`, never as the raw cookie or token. The same `icacls` tightening is applied to this file.
- `logs/diagnostic.jsonl` never contains the key. Translation diagnostics record the HTTP status and a truncated response-body excerpt, never the request or the `Authorization` header.

## Failure handling

- Missing file: the plugin falls back to the configured defaults (`translationApiBase` / `translationModel`, empty key).
- Unreadable file (permissions, sharing violation): the error names the path and suggests renaming it aside.
- Corrupt JSON: `readApi()` throws an actionable error naming the file and suggesting a backup (`translation-api.json.bak`) plus a reset. It never falls back to an empty config, because the next save would then silently replace the user's endpoint and key.
- Valid JSON with the wrong shape (for example `null` or `{}`): the same actionable error, because a settings object needs string `base` and `model` fields.
- `saveApi()` re-checks the existing file and refuses to overwrite a file that exists but cannot be parsed.

Recovery: rename the file to `translation-api.json.bak`, reopen the panel's 翻译接口 tab, and save the settings again.

## Youdao backend notes

- Reading the client's login state goes through the client's CEF debug port when it is exposed. Client 11.3.30 opens that port only for accounts on Youdao's own server-side whitelist, so the Host falls back to reading the same credentials from the client's CEF profile on disk (DPAPI master key from `Local State`, AES-GCM cookie store, `ydtoken` from the localStorage leveldb). The running client locks the cookie store exclusively, so the settings button stops YoudaoDict for the read and relaunches it immediately afterwards; no other path restarts the client. If neither read works, the panel says so and offers to launch the client; the manual paste path is the last fallback.
- The Host exchanges the cached credentials for a short-lived signing key every 10 minutes, and retries once with freshly read client credentials when Youdao answers 401/403. A quota/VIP rejection (`601 无可用次数`) is reported as-is and is not retried.
- The signing-key endpoint rotates `ydtoken` (the desktop client writes the new one back to localStorage); the Host refreshes the cached session the same way, so the cached token stays the one the server issued last.
- Nothing about the Youdao account is sent anywhere except `dict.youdao.com` (account check, classic translation) and `luna-ai.youdao.com` (LLM translation). The classic YNMT engine is the unmetered fallback when the LLM engine answers 601.
- Credential reads are bounded: every client window is probed in parallel and the whole read gives up after 8 s, so a CEF window that stopped answering cannot hang the settings card. A failed handshake is reset (RST) instead of being left half-open.
- A settings file that cannot be parsed no longer dead-ends the panel: `重置为默认配置` renames it to `translation-api.json.<timestamp>.bak` and restores the plugin defaults, so the damaged file is never overwritten and whatever key it held is kept.

## TODO(security)

Plaintext JSON is a stopgap. The next step is to keep only `base`/`model` in JSON and store the key in a per-user protected store:

- Windows DPAPI (`CryptProtectData` with the current user scope) via a small native call, or
- `keytar` / Windows Credential Manager.

Both need a dependency (or native binding) decision and a migration path for existing files, so it is not part of this round. Until then, treat the file as a secret: restrict its ACL if the machine has other interactive users, and rotate the key if it may have been copied.
