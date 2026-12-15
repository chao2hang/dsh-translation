/**
 * Guards around the custom translation endpoint.
 *
 * Kept out of index.js so they can be tested without the Host libraries: index.js resolves cordis
 * and the typert protocol from the running dsh installation at import time.
 */

/**
 * A 16 s utterance reaches ~500 characters, and this endpoint answers long degraded input with
 * HTTP 524 instead of a translation, so a long fragment is translated in pieces.
 */
export const MAX_TRANSLATION_INPUT = 480

/**
 * Instruction text returned instead of a translation. A 1.8B model that loses the system/user
 * split translates its own prompt: the meeting log contains whole rows that are the translated
 * prompt ("…只返回简化中文翻译。之前的上下文（无需翻译，仅用于消歧义）：[…]") and nothing else.
 */
const ECHO_EN = [
  /preserve names, numbers, units/i,
  /only for disambiguation/i,
  /do not translate/i,
  /return only the \S+ translation/i,
  /^translate (?:this|the following) /i,
]
const ECHO_ZH = ['只返回', '仅返回', '只输出', '保留名称', '消歧义', '简体中文翻译', '简化中文翻译', '翻译成简体中文']

/** True when the model answered with the prompt instead of the text. Never shown to the user. */
export function echoesPrompt(value) {
  const text = String(value ?? '')
  return ECHO_EN.some(pattern => pattern.test(text)) || ECHO_ZH.filter(marker => text.includes(marker)).length >= 2
}

/** A translation that may be shown: non-empty and not the prompt. */
export function usableTranslation(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text !== '' && !echoesPrompt(text)
}

/** Split on a sentence, newline, or clause boundary near the limit, supporting both CJK and Latin text. */
export function splitForModel(text, limit = MAX_TRANSLATION_INPUT) {
  if (text.length <= limit) return [text]
  const parts = []
  let rest = text
  const bestCut = (window, markers) => {
    let best = -1
    for (const marker of markers) {
      const idx = window.lastIndexOf(marker)
      if (idx !== -1) best = Math.max(best, idx + marker.length)
    }
    return best
  }
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let at = bestCut(window, ['\n', '。', '？', '！', '. ', '? ', '! '])
    if (at <= limit / 2) at = bestCut(window, ['；', '，', '、', '; ', ', ', ' '])
    if (at <= limit / 2) at = limit
    parts.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) parts.push(rest)
  return parts.filter(Boolean)
}

/** Parse up to two context entries (plain strings or `{ src, dst }` JSON) into bounded pairs. */
export function parseContext(rawContext) {
  if (!Array.isArray(rawContext)) return []
  const pairs = []
  for (const item of rawContext) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed.src === 'string' && parsed.src.trim()) {
          pairs.push({
            src: parsed.src.trim().slice(0, 160),
            dst: typeof parsed.dst === 'string' ? parsed.dst.trim().slice(0, 160) : '',
          })
          continue
        }
      } catch {}
    }
    pairs.push({ src: trimmed.slice(0, 160), dst: '' })
  }
  return pairs.slice(-2)
}

/** Format glossary pairs concisely so small translation models follow them without echoing JSON. */
function formatTerms(terms) {
  if (!Array.isArray(terms) || !terms.length) return ''
  return terms.map(([src, dst]) => `${src} => ${dst || src}`).join('; ')
}

/**
 * Build chat messages with prior translated turns as user/assistant history instead of dumping
 * JSON context into the system prompt, which reduces prompt-echo errors on 1.8B models.
 */
export function buildTranslationMessages({ source = 'auto', sourceName, targetName, chunk, terms = [], contextPairs = [] }) {
  const termList = formatTerms(terms)
  const termNote = termList ? ` Glossary: ${termList}.` : ''
  const pendingSrc = contextPairs.filter(p => p.src && !p.dst).map(p => p.src)
  const pendingNote = pendingSrc.length ? ` Preceding context (do not translate): ${pendingSrc.join(' / ')}.` : ''
  const sysPrompt = source === 'auto'
    ? `Translate the following text into ${targetName}. Preserve names, numbers, units, product names and tone. Return only the ${targetName} translation.${termNote}${pendingNote}`
    : `Translate this ${sourceName} text into ${targetName}. Preserve names, numbers, units, product names and tone. Return only the ${targetName} translation.${termNote}${pendingNote}`
  const messages = [{ role: 'system', content: sysPrompt }]
  for (const pair of contextPairs) {
    if (pair.src && pair.dst) {
      messages.push({ role: 'user', content: pair.src })
      messages.push({ role: 'assistant', content: pair.dst })
    }
  }
  messages.push({ role: 'user', content: chunk })
  return messages
}

/** Retry shape that leaves nothing to echo: one user message, the text inside a delimiter. */
export function bareMessages(targetName, chunk, terms = []) {
  const termList = formatTerms(terms)
  const glossary = termList ? `Glossary: ${termList}\n` : ''
  return [{ role: 'user', content: `Translate the text inside <t></t> into ${targetName}. Output only the translation.\n${glossary}<t>${chunk}</t>` }]
}

/** The model often answers with the delimiter still attached: `<t>JST</t>`. */
export function unwrapDelimited(value) {
  return String(value ?? '').trim().replace(/^<t>\s*/i, '').replace(/\s*<\/t>$/i, '').trim()
}
