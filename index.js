/**
 * Translator Host: custom translation endpoint exposed as a Remote.
 *
 * Resolve the Host-provided libraries from the DSH installation the Host itself
 * runs from instead of importing them as bare specifiers. This keeps the plugin
 * compatible with both linked development installs and managed package installs,
 * where the plugin's own dependency tree may not contain the Host libraries.
 */
import { bareMessages, buildTranslationMessages, parseContext, splitForModel, unwrapDelimited, usableTranslation } from './translation-guards.mjs'
import { readTerms, saveTerms, matcher } from './glossary.mjs'
import { diagnostic } from './diagnostics.mjs'
import { StreamingHost, venvPython } from './stream-host.mjs'
import { readApi, resetApi, saveApi } from './api-settings.mjs'
import { YoudaoError, connectFromClient, connectManual, disconnectYoudao, openClient, translateYoudao, youdaoSpeechStatus, youdaoStatus } from './youdao.mjs'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)

/** Bounded single-line excerpt for the diagnostic log; never returned to the UI. */
function excerpt(value, limit = 500) {
  const oneLine = String(value ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…(${oneLine.length} chars)` : oneLine
}


/** One chat-completions call, with the upstream failures mapped to the panel's stable codes. */
async function requestTranslation(api, base, messages, signal) {
  let response
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(api.key ? { Authorization: `Bearer ${api.key}` } : {}),
      },
      body: JSON.stringify({ model: api.model, messages, stream: false, temperature: 0 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)].filter(Boolean)),
    })
  } catch (error) {
    // A browser cancellation is not an upstream failure: rethrow so the Gateway keeps
    // its own `gateway/cancelled` code instead of reporting a fake network error.
    if (signal?.aborted) throw error
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new RemoteError(timedOut ? 'upstream-timeout' : 'upstream-network', timedOut ? '翻译接口 30 秒内没有响应，请稍后重试' : '无法连接翻译接口，请检查接口地址与网络', {})
  }
  let body
  try { body = await response.text() }
  catch (error) {
    diagnostic('translate.upstream-body', { status: response.status, reason: 'read-failed', exception: error?.name })
    throw new RemoteError('upstream-body', '读取翻译接口响应失败', { reason: 'read-failed' })
  }
  if (!response.ok) {
    // The body is diagnostic material only; it must never reach the panel.
    diagnostic('translate.upstream-status', { status: response.status, body: excerpt(body) })
    throw new RemoteError('upstream-status', `翻译接口返回 HTTP ${response.status}`, { status: response.status })
  }
  let data
  try { data = JSON.parse(body) }
  catch {
    diagnostic('translate.upstream-body', { status: response.status, reason: 'invalid-json', body: excerpt(body) })
    throw new RemoteError('upstream-body', '翻译接口返回的内容不是合法 JSON', { reason: 'invalid-json' })
  }
  const translated = data?.choices?.[0]?.message?.content
  if (typeof translated !== 'string') {
    diagnostic('translate.upstream-body', { status: response.status, reason: 'missing-content', body: excerpt(body) })
    throw new RemoteError('upstream-body', '翻译接口没有返回文本', { reason: 'missing-content' })
  }
  return translated
}

/**
 * Locate the dsh installation this Host runs from, so its libraries resolve from
 * the exact files the Host loaded instead of from this plugin's missing node_modules.
 * @returns the installation anchor directory.
 */
function findInstallDir() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'app.asar', 'dsh'))
    candidates.push(join(process.resourcesPath, 'app', 'dsh'))
  }
  for (const argument of process.argv) {
    if (typeof argument === 'string' && isAbsolute(argument) && /[\\/]dsh$/.test(argument)) candidates.push(argument)
  }
  const found = candidates.find(candidate => existsSync(join(candidate, 'node_modules', '@deepseek-ai', 'cordis', 'package.json')))
  if (!found) throw new Error('dsh-translation: cannot locate the dsh installation to resolve Host libraries')
  return found
}

const installDir = findInstallDir()
const hostRequire = createRequire(join(installDir, 'package.json'))
/** Import a Host library by the same file the Host resolved, keeping one module instance. */
const hostImport = specifier => import(pathToFileURL(hostRequire.resolve(specifier)).href)

const { Service } = await hostImport('@deepseek-ai/cordis')
const Schema = (await hostImport('@deepseek-ai/schemastery')).default
const { RemoteError, bindTypertRemote } = await hostImport('@deepseek-ai/dsh-typert-protocol')

export const name = 'translator'

/**
 * Only settings the Host actually reads. Recognition devices and the language pair are
 * chosen per session in the panel, so provider/language/chunk/record flags are gone.
 */
export const Config = Schema.object({
  translationApiBase: Schema.string().default(''),
  translationApiKey: Schema.string().default(''),
  translationModel: Schema.string().default('Hy-MT2-1.8B'),
  /** 'custom' uses the endpoint above; 'youdao' reuses the signed-in YoudaoDict client. */
  translationBackend: Schema.string().default('custom'),
})

const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** Plain Service with the same Remote markers the TypeScript decorator would write. */
class TranslatorController extends Service {
  static inject = ['typert']

  constructor(ctx, config) {
    super(ctx, 'translatorController')
    this.config = config
    this.streaming = new StreamingHost()
    ctx.effect(() => () => this.streaming.dispose())
    this.typertRemote = bindTypertRemote(this, 'translatorController', { namespace: 'translator' })
  }

  /**
   * Translate one transcript fragment.
   * @param request - source text and language pair.
   * @param signal - browser cancellation.
   * @returns translated text only.
   */
  async translate(request, signal) {
    const text = typeof request?.text === 'string' ? request.text.trim() : ''
    if (text === '') return { text: '' }
    if (text.length > 20000) throw new RemoteError('text-too-long', '单次翻译文本不能超过 20000 字符', { maxLength: 20000 })
    const source = request.sourceLanguage || 'auto'
    const target = request.targetLanguage || 'en'
    const api = await readApi(this.config)
    if (api.backend === 'youdao') {
      // Youdao takes the language pair itself and cannot be prompted, so the glossary and
      // context hints below are skipped: they would only be sent as untranslated text.
      try {
        return await translateYoudao({ text, from: source, to: target, signal })
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof YoudaoError) throw new RemoteError(error.code, error.message, {})
        throw error
      }
    }
    // Digits, punctuation and symbols need no translation, and a request whose user message has no
    // words at all makes this endpoint translate its own system prompt instead: every leaked row in
    // the meeting log ("仅返回简体中文翻译。之前的上下文…") started from such a fragment.
    if (!/\p{L}/u.test(text)) return { text }
    const contextPairs = parseContext(request?.context)
    const terms = matcher(await readTerms())(text).hits.map(({name,translation})=>[name,translation||name])
    const base = api.base.replace(/\/+$/, '')
    const langNames = {
      'zh-CN': 'Simplified Chinese',
      zh: 'Simplified Chinese',
      en: 'English',
      ja: 'Japanese',
      ko: 'Korean',
      fr: 'French',
      de: 'German',
      es: 'Spanish',
    }
    const sourceName = langNames[source] || source
    const targetName = langNames[target] || target
    const parts = []
    const rolling = [...contextPairs]
    for (const chunk of splitForModel(text)) {
      const messages = buildTranslationMessages({ source, sourceName, targetName, chunk, terms, contextPairs: rolling.slice(-2) })
      let translated = await requestTranslation(api, base, messages, signal)
      if (!usableTranslation(translated)) {
        // Retry once as a single delimited user message: without a system prompt there is nothing
        // the model can echo, which is what the instructions above are there to prevent.
        diagnostic('translate.echo', { chars: chunk.length, echoed: excerpt(translated, 120) })
        translated = unwrapDelimited(await requestTranslation(api, base, bareMessages(targetName, chunk, terms), signal))
        if (!usableTranslation(translated)) throw new RemoteError('translation-echo', '翻译接口把提示词回显成了译文，这一句没有可用译文', {})
      }
      const clean = translated.trim()
      parts.push(clean)
      rolling.push({ src: chunk.slice(0, 160), dst: clean.slice(0, 160) })
    }
    return { text: parts.join(target.startsWith('zh') ? '' : ' ').trim() }
  }

  async streamDevices() { return JSON.stringify(await this.streaming.devices()) }
  async streamRuntime() { return JSON.stringify(this.streaming.runtimeState()) }
  async streamPrepare(request) { return JSON.stringify(await this.streaming.prepareRuntime(JSON.parse(request))) }
  streamSetupCancel() { this.streaming.cancelSetup(); return 'ok' }
  async glossary() { return JSON.stringify(await readTerms()) }
  async saveGlossary(request) { return JSON.stringify(await saveTerms(JSON.parse(request))) }
  async streamStart(request) { return this.streaming.start({...JSON.parse(request),terms:await readTerms()}) }
  streamHeartbeat(request) { return this.streaming.heartbeat(JSON.parse(request).id) }
  streamPoll(request) { return JSON.stringify(this.streaming.poll(JSON.parse(request))) }
  streamStop(request) { this.streaming.stop(JSON.parse(request)); return 'ok' }
  streamSwitch(request) { return this.streaming.switch(JSON.parse(request)) }

  async apiSettings() {
    const { base, model, key, backend } = await readApi(this.config)
    return { base, model, hasKey: Boolean(key), backend }
  }

  async saveApiSettings(request) {
    const { base, model, key, backend } = await saveApi(await readApi(this.config), request)
    return { base, model, hasKey: Boolean(key), backend }
  }

  /** Back out of a damaged settings file: keep it as a .bak, return the plugin defaults. */
  async resetApiSettings() {
    const { base, model, key, backend } = await resetApi(this.config)
    return { base, model, hasKey: Boolean(key), backend }
  }

  /** Read the session out of the running YoudaoDict client and verify it. */
  async youdaoConnect() {
    // The user pressed the button, so a one-time client restart is allowed to get past the
    // exclusive cookie-store lock of Youdao 11.3.30+ (the debug port is whitelist-only there).
    try { return await connectFromClient({ restartClient: true }) }
    catch (error) { throw youdaoFailure(error) }
  }

  /** Manual fallback when the client cannot be read (e.g. a portable install). */
  async youdaoConnectManual(request) {
    let parsed = {}
    try { parsed = JSON.parse(request) } catch { throw new RemoteError('yd-input', '手动凭据格式无效', {}) }
    try { return await connectManual(parsed) }
    catch (error) { throw youdaoFailure(error) }
  }

  /** Remaining Youdao realtime minutes, so the meeting panel can flag a dead session. */
  async youdaoSpeech() {
    try { return await youdaoSpeechStatus() }
    catch { return { connected: false, remainTime: 0, error: '' } }
  }

  async youdaoStatus() { return youdaoStatus() }

  async youdaoDisconnect() {
    try { return await disconnectYoudao() }
    catch (error) { throw youdaoFailure(error) }
  }

  async youdaoOpenClient() {
    try { return await openClient() }
    catch (error) { throw youdaoFailure(error) }
  }
}

/** Turn a Youdao integration failure into the panel's error shape. */
function youdaoFailure(error) {
  if (error instanceof YoudaoError) return new RemoteError(error.code, error.message, {})
  return error
}

function mark(method) {
  const prototype = TranslatorController.prototype
  const current = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHODS)?.value
  Object.defineProperty(prototype, REMOTE_METHODS, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([
        ...(current?.methods ?? []),
        Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }),
      ]),
    }),
  })
}
mark('translate')
mark('apiSettings')
mark('saveApiSettings')
mark('resetApiSettings')
mark('youdaoStatus')
mark('youdaoSpeech')
mark('youdaoConnect')
mark('youdaoConnectManual')
mark('youdaoDisconnect')
mark('youdaoOpenClient')
for (const m of ['glossary','saveGlossary','streamDevices','streamRuntime','streamPrepare','streamSetupCancel','streamStart','streamHeartbeat','streamPoll','streamStop','streamSwitch']) mark(m)

/** Activate the translation controller. */
export function apply(ctx, config) {
  ctx.plugin(TranslatorController, config)
}
