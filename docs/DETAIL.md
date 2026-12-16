# Translator

Live captions from the microphone or Windows playback, plus free-text translation, both through your own translation API. Everything runs locally except the finalized text sent to the endpoint you configure.

## What it does today

The panel has two tabs:

- **Text translation**: type or paste text, pick source/target language, translate through the configured Chat Completions endpoint.
- **Meeting translation**: pick a mic, a playback device, or both; live captions with per-sentence translation.

## Interface and theme

- A shared top bar contains the **输入翻译 / 会议翻译** tabs on the left and the settings entry on the right. The two modes do not share a toolbar.
- **输入翻译** puts a page heading above a full-height workbench: the language direction and action bar sit on top, with source and answer side by side in the middle and stacked at narrow widths. History and the glossary open from the action bar.
- **会议翻译** puts a compact session control card under the page heading: start/stop, current session status, copy and export. The next row holds the audio source, inline device selects, recognition engine, direction, translation backend, recent meetings and the audio-device entry. The caption stream below is either a centered empty state or searchable captions.
- **翻译设置** keeps the **音频设备 / 术语词库 / 翻译接口** tabs. The Python runtime state is shown on both the meeting surface and the audio-device tab; a missing runtime can be prepared with one click and is also prepared automatically with visible progress when recognition starts.
- Theme follows DSH automatically: the host toggles `data-ds-dark-theme` on `<body>`, and the plugin reads host tokens such as `--dsw-alias-*` and `--dsw-specific-input-major` so light and dark backgrounds, text and borders match DSH. There is no separate theme switch; a standalone browser preview falls back to equivalent light/dark colors.

The recognition engine is chosen in the meeting toolbar before starting: **local** (default, the on-device model paths below, selected by the translation-direction dropdown) or **Youdao** (the desktop client's simultaneous-interpretation channel, reusing the signed-in account and returning translations with the transcript). Local recognition uses three model paths:

| Direction | Recognition | Finalization | Badge |
|---|---|---|---|
| English → Chinese (`en:zh-CN`) | vosk `vosk-model-small-en-us-0.15` streaming drafts | each endpoint is corrected by faster-whisper (CPU int8, one worker) | 「实时草稿」→「校正中」→「已校正」, or 「快速定稿」 when the correction queue is full or fails |
| Chinese → English / mixed → Chinese (`zh:en`; `auto:zh-CN` when the Cantonese model is absent) | sherpa-onnx streaming bilingual Zipformer | endpoint text is final; no Whisper correction (there is no English model for this path) | 「实时草稿」 → 「定稿」 |
| Cantonese / mixed Cantonese-English → Chinese (`auto:zh-CN`, default) | SenseVoice (offline, tags each segment zh/yue/en) with silero VAD endpointing | the whole segment is decoded once it ends after a 0.55 s pause; while speaking it is re-decoded about every 1.2 s as a draft | 「实时草稿」 → 「定稿」 |

The default direction is mixed / Cantonese → Chinese; upgrading migrates the old `en:zh-CN` default once (it can still be chosen in the toolbar). Cantonese meetings need that path: an English-only recogniser returns near-homophones (`lou`, `nori day on now`) that no translation can repair.

**Why the default path uses SenseVoice**: the bilingual Zipformer is trained on Mandarin and English, and on Cantonese it emits near-homophone Mandarin (`InCAM Pro, JST, PST`; `唔該` → `嗯該`), so even a good translation just renders the garbage in the other language. SenseVoice is an offline multilingual model that tags each segment `zh`/`yue`/`en`, so Cantonese and the English said inside it both land in the right language. It is not streaming: silero VAD cuts the audio at pauses, so a final arrives one pause (about 0.55 s) after the sentence, and the draft is a re-decode of the segment so far, refreshed roughly every second. Without that model `auto:zh-CN` falls back to the bilingual Zipformer with the old (unusable) Cantonese quality.

Corrections on the English path are filtered before they are shown, and fall back to the draft (badge 「快速定稿」) instead of inventing text: an energy floor (RMS < 0.003 is treated as silence), per-segment `no_speech_prob` / `avg_logprob` / `compression_ratio` filters, a boilerplate blacklist for YouTube/subtitle phrases, repeated-clause detection, and a rule that drops a correction sharing no content word with the draft. Hotwords carry only the glossary terms that actually matched the draft: favorites from the glossary are no longer injected unconditionally, which used to make Whisper emit those brand words over silence and Cantonese audio.

There is no segment-recognition toggle and no recognition-language / chunk-interval plugin setting any more: the direction is chosen per session in the toolbar and the rest follows the installed models. Audio is never written to disk and there is no save-audio option.

### Youdao recognition

- Reuses the Youdao desktop credentials (same session as `translationBackend=youdao`) and needs no AK/SK: it connects to the `dict-tongchuan-server.youdao.com` interpretation WebSocket, exchanging `/user/info` for a `wsToken` and signing with the `secretKey` handed out by the client's native bridge.
- The desktop client must be running and signed in; a status check runs before starting and points at the 翻译接口 tab when the account is not connected.
- One audio source only (the channel is a single WebSocket): 双路 is disabled while Youdao is selected, and switching to Youdao from two-source mode falls back to the microphone with a notice in the toolbar.
- Youdao has no mixed Chinese/English auto-detection: the source is pinned to `zh-CHS`/`en`, so 中英混合 → 中文 is not offered under Youdao and switching the engine rewrites it to 英文 → 中文 with a notice. Finals arrive sentence by sentence a few seconds apart and already carry a translation, so they are shown directly instead of being sent to the translation backend.
- Recognition runs in **meeting mode**: starting a session creates an interpretation meeting via `/meeting/create`, connects with its `meetingId`, opens the channel as the host (`modify_tc_status` 1), and pauses plus exits it on stop; a reconnect re-joins with the same `meetingId`, so one session never creates a second meeting. One session then survives long silences. Without a meeting the server treats the stream as a single utterance and **ends the session as soon as it hears no speech** — that is the "it stopped by itself" behaviour; single-shot mode is only a fallback.
- Creating a meeting needs an SVIP account; on failure the panel falls back to single-shot mode and says that long silences end the session.
- The service may still drop a session (network blips, remaining time): up to three drops within a minute are **reconnected automatically into the same interpretation meeting** — a reconnect never creates a second meeting or leaves the first one behind in the account, and utterance numbering continues on the original timeline. Only after those retries, or on quota/auth errors, does the panel stop and ask you to start again.
- Only final text is used; drafts and audio stay local. Audio is captured by the local Python worker and pushed as 16 kHz mono PCM.
- Final timestamps come from the service's `bg`/`ed` (milliseconds); the Host converts them to seconds before the panel sees them. A missing clock renders as `--` and exports as `0.0s` instead of throwing.
- The panel sits behind a render error boundary: a genuine render failure shows a "翻译界面出错" card with the reason and a retry button rather than blanking the page.

## Configuration

The plugin config only carries the translation endpoint defaults:

- `translationApiBase` — empty by default; set it to your own OpenAI-compatible endpoint in the panel
- `translationApiKey` — empty by default; the panel's 翻译接口 tab stores the effective key per user
- `translationModel` — e.g. `Hy-MT2-1.8B`
- `translationBackend` — `custom` (the endpoint above) or `youdao`

The 翻译接口 tab starts with a **backend** choice; the two paths are exclusive:

- **Custom endpoint**: the user's own OpenAI-compatible address, model and key — unchanged behaviour.
- **Youdao**: reuses the account already signed in to the Youdao desktop client, with no key to paste.

The backend lives in one config that three entry points read and write: the text-translation toolbar, the meeting toolbar (next to 开始实时识别) and the 翻译接口 settings tab. A toolbar switch saves immediately and applies to both text translation and meeting finals; if Youdao is selected without a connected account, a hint under the toolbar points at the settings panel. The toolbar's 有道未连接 note can be clicked to re-check the login, the check also runs when the settings dialog closes, and the 翻译接口 tab re-reads the file every time it is opened, so a save there is reflected in both toolbars immediately.

How the Youdao backend works:

1. "读取有道登录状态" first makes the Host read `.youdao.com` cookies and `localStorage.ydtoken` through the client's CEF debug port (`%LOCALAPPDATA%\Yodao\DeskDict\dict.cache\DevToolsActivePort`), then confirms the account through `accountinfo`.
2. Since client 11.3.30 Youdao only opens that debug port for accounts on its own server-side whitelist, so on ordinary installs `DevToolsActivePort` never appears. When the debug port cannot be read, the Host falls back to the same credentials on disk in the client's CEF profile: DPAPI unwraps the master key from `Local State`, AES-GCM decrypts the cookie database, and `ydtoken` is scanned out of localStorage's leveldb — all locally. The client locks the cookie store exclusively while it runs, so the "读取有道登录状态" button briefly stops YoudaoDict for the read and relaunches it right after; automatic paths such as translation never restart the client and instead point at that button.
3. Credentials are cached in `~/.dsh/translator/youdao-session.json` as a Windows DPAPI (current-user) blob. Translation exchanges them for a short-lived signing key against `luna-ai.youdao.com`'s `translate_llm` endpoints; on 401/403 it re-reads the client credentials once and retries.
4. If the client is not running or not signed in the panel says so; "打开有道词典" launches it, and the user presses "读取有道登录状态" again after signing in. When both read paths fail, cookies and `ydtoken` can be pasted manually.
5. The Youdao backend prefers the LLM engine (AI translation), but free accounts only get a handful of LLM uses per day; when the quota is exhausted (601 无可用次数) it switches to the classic YNMT engine the web translator serves (no such limit) and stops probing the LLM quota for 30 minutes. Both engines translate finalised text only and inject no glossary or context hints (the APIs have no such parameters); the glossary keeps applying to the custom endpoint. Recognition output is still normalised against the glossary for both engines.
6. Reading the client login state is bounded: the client windows are probed in parallel and the whole read gives up after 8 s, and a handshake that stalls is reset instead of left half-open. The meeting toolbar shows the remaining Youdao realtime minutes when fewer than 60 are left.

The panel's 翻译接口 tab reads and writes the effective values. They live in `~/.dsh/translator/translation-api.json`; `base`/`model`/`backend` are plain JSON and the API key is a Windows DPAPI (current-user) blob. See [API-KEY-STORAGE.md](API-KEY-STORAGE.md) for migration and failure handling.

A corrupt settings file is never replaced silently: reading it fails with the file path and a backup/reset instruction, and saving refuses to overwrite it until it is backed up or removed.

## Local recognition setup

Meeting recognition prepares its runtime automatically the first time it starts, or whenever the model required by the selected engine/option is missing. There is no setup script for the user to run: preparation shows progress, can be cancelled, and then continues starting recognition automatically.

The only prerequisite is a 64-bit Python 3.11–3.14 on the system (`python` or the `py` launcher must find one). The plugin does not bundle or install Python; when it is missing, the panel explains how to install it and offers a retry. Youdao recognition still prepares the local audio-capture environment automatically, but does not download local recognition models.

The scripts below are invoked automatically by the plugin; they can also be run manually from PowerShell in the repository root for troubleshooting or offline pre-installation:

- `./setup-stream.ps1` — bilingual streaming model and runtime dependencies.
- `./setup-english.ps1` — English vosk + Whisper models and dependencies.
- `./setup-sensevoice.ps1` — SenseVoice (240 MB int8) and the silero endpointing model for Cantonese / multilingual meetings; set `$env:SENSEVOICE_BASE` to a mirror when Hugging Face is unreachable.

All three create and reuse the same venv at `~/.dsh/translator/eval-venv/Scripts/python.exe`; the legacy `stream-venv` from older releases is still accepted as a fallback, so an installed machine keeps working without reinstalling. A 64-bit Python 3.11–3.14 (`python` or the `py` launcher) and network access to PyPI / Hugging Face are needed once. Nothing is downloaded at capture time.

A 64-bit Python 3.11–3.14 is a hard requirement for both local and Youdao meeting recognition. The plugin does not bundle or install Python. Even Youdao recognition captures audio through the local Python worker; it only skips loading the local recognition models. The meeting surface keeps its 运行环境 notice visible and automatically installs a missing `eval-venv` and required models when recognition starts.

Files under `~/.dsh/translator/`:

| Path | Content |
|---|---|
| `eval-venv/` (or legacy `stream-venv/`) | Python dependencies (sherpa-onnx 2.0.3, numpy 1.26.4, PyAudioWPatch 0.2.12.9; English adds vosk 0.3.45, faster-whisper 1.2.1, ctranslate2 4.9.1) |
| `stream-model-98590b7ed6443e77b714204da2757d75e1a642f4/` | bilingual streaming model, `READY` marks a complete install |
| `sensevoice/models/sensevoice-onnx/model.int8.onnx`, `tokens.txt` | multilingual offline model (zh/yue/en/ja/ko), `c71f0ce0…` |
| `sensevoice/models/silero/silero_vad.onnx` | endpointing model (`a35ebf52…`): a 0.55 s pause ends a sentence |
| `eval-models/vosk-model-small-en-us-0.15/` | English draft model (`am/final.mdl` required) |
| `eval-models/whisper/model.bin` | English correction model (Systran/faster-whisper-small) |
| `translation-api.json` | translation endpoint settings and backend choice; API key is DPAPI-encrypted |
| `youdao-session.json` | cached Youdao credentials in a DPAPI-encrypted blob |
| `logs/diagnostic.jsonl` | rolling diagnostic log (512 KiB, then `.1`); lifecycle fields, status codes and response character counts only — no audio, text or credentials |

Starting a session with a missing venv or required model automatically runs the matching setup and continues afterwards. The Cantonese model is optional: without `sensevoice/models/sensevoice-onnx/model.int8.onnx`, `auto:zh-CN` silently falls back to the bilingual Zipformer instead of failing — Cantonese quality just returns to the old level.


## Usage

1. Open the translator panel and switch to 会议翻译.
2. Choose the audio source and devices (mics and WASAPI loopback outputs are listed; dual capture is best with headphones — captions are labelled by source, not by speaker).
3. Pick the translation direction and recognition engine (local / Youdao), then press 开始实时识别. On first use or when a required model is missing, the button becomes 取消准备 while the runtime is prepared automatically and then continues starting.
4. Speak; finalized sentences are translated in order. Failed sentences can be retried per row.
5. Press 停止识别 to finish. Export (TXT / Markdown / SRT) and copy include finalized text only.

## Privacy and cancellation

- Audio is decoded in a local Python worker; only finalized text is sent to the configured translation endpoint. Drafts, levels and audio never leave the machine.
- Cancelling during startup does not open the microphone: the worker watches for the stop command before loading models, re-checks it before opening each device and again before starting capture.
- Stopping a running session stops the streams and gives the worker up to 10 seconds to flush the last sentence, then kills it; if the panel unmounts during that flush, the grace window is dropped and the worker is killed at once. Unmount, remote loss, panel disposal and the 60-second heartbeat lease kill the child immediately, so abandoning the UI cannot leave a recording process.
- Meeting history stays in the panel (localStorage, 8 sessions × 200 finalized rows). Clearing it does not delete exported files.
- Translation failures surface as stable codes with a short summary (`text-too-long`, `upstream-timeout`, `upstream-status`, `upstream-body`, `upstream-network`, `translation-echo`); the upstream response body is never logged or echoed into the UI (only its character count is recorded in diagnostics).
- Three guards protect the translation itself: a fragment with no letters (digits, punctuation) is returned as-is without a request; a fragment longer than 480 characters is split at sentence boundaries and translated in pieces (the endpoint answers long degraded input with HTTP 524); a translation that matches prompt text (`只返回` / `保留名称` / `消歧义`, `Return only … translation`) is retried once as a single delimited user message, and reported as `translation-echo` and dropped if it still matches, so the prompt is never shown as a translation.
- Two consecutive finals with identical text from the same source are collapsed into one (only when the text is at least 12 characters, so short answers like "No" still come through), which removes the duplicate rows left by the forced 16 s cut overlapping an endpoint.
