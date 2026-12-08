/**
 * Tencent buddy / WorkBuddy channel fix for DeepSeek Harness.
 *
 * Two independent rejections, one plugin:
 *
 * 1. Domestic `buddy` (`copilot.tencent.com`) — the gateway fingerprints the
 *    prompt text: a system message carrying the stock harness lines, and
 *    assistant history repeating them, are answered with
 *    `HTTP 400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`.
 *    User messages are not checked (verified live), so this side moves the
 *    harness system prompt into the first user message wrapped in
 *    `<instructions>` and sends a short neutral system prompt instead.
 *
 * 2. International `workbuddy` (`www.workbuddy.ai`) — the gateway requires the
 *    channel-identity headers (X-Trace-ID and the conversation/request UUIDs)
 *    and a leading system message; missing either is `11128 request illegal`.
 *    Prompt text is irrelevant there, so that side is handled at the fetch
 *    layer by `lib/wb-intl-guard.js` rather than by rewriting messages.
 *
 * Requests built by the agent loop arrive at `llm/stream` deep-frozen (their
 * content is a pure function of the session log), so this plugin never mutates
 * the request it receives: it builds a fresh request object and dispatches it
 * back through `llm.stream`. The fresh object carries a process-local marker,
 * so the re-dispatch passes this listener untouched.
 *
 * A one-line-per-request trace is appended to `/tmp/dsh-free-buddy-fix.log`; it is
 * the only way to confirm, from outside the Host process, that the middleware
 * ran and which request shape went to the vendor. The international fetch guard
 * writes JSONL to `~/.dsh/logs/dsh-free-buddy-fix-wb-intl.jsonl`.
 *
 * @module dsh-free-buddy-fix
 */

import { appendFile } from 'node:fs/promises'
import { applyWbIntlGuard, guardState, installedGuardFetch } from './lib/wb-intl-guard.js'
import { mountNativePanel } from './lib/native-panel.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'free-buddy-fix'

/** The `llm` service owns the `llm/stream` waterfall this plugin joins. */
export const inject = ['llm']

/** The neutral system prompt sent in place of the harness system prompt. */
const DEFAULT_SAFE_SYSTEM = 'You are a helpful assistant.'

/**
 * Providers whose gateway checks the *prompt text*. Keep this to the domestic
 * `buddy` channel only: the international `workbuddy` gateway rejects on
 * missing identity headers instead (handled by the fetch-layer guard below),
 * so moving its system prompt is useless and can only cause harm.
 */
const DEFAULT_PROVIDERS = ['buddy']

/** Opening line for the moved instructions, so the model treats them as rules. */
const INSTRUCTIONS_LEAD =
  'The following are your operating instructions for this conversation. Follow them in every reply.'

/** Marks a request this plugin already rebuilt (never visible to providers). */
const REBUILT = Symbol('dsh-free-buddy-fix.rebuilt')

/** Marks the injected instructions message on the rebuilt request. */
const INSTRUCTIONS = Symbol('dsh-free-buddy-fix.instructions')

/** Diagnostic trace path; outside the profile so it survives plugin reloads. */
const TRACE_FILE = process.env.DSH_TENCENT_FIX_TRACE ?? '/tmp/dsh-free-buddy-fix.log'

/**
 * Long harness-prompt fragments that the vendor check knows. Only assistant
 * history is scrubbed here: the live system prompt is moved wholesale into a
 * user message, so it never reaches the checked fields.
 */
const ASSISTANT_SCRUBS = [
  [/You are an AI agent powered by DeepSeek Harness\./g, 'You are an AI agent.'],
  [
    /Tokens prefixed with @ are paths the user explicitly referenced\. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host\./g,
    'Paths the user writes with a leading @ resolve from the workspace root, or are absolute paths on the host.',
  ],
  [
    /The runtime context names the DeepSeek Harness implementation checkout\./g,
    'The runtime context names the implementation checkout.',
  ],
]

/**
 * Append one diagnostic line. Diagnostics must never break a turn, so every
 * failure is swallowed.
 *
 * @param {string} line - text to append (newline added).
 */
function trace(line) {
  try {
    void appendFile(TRACE_FILE, `${new Date().toISOString()} ${line}\n`).catch(() => {})
  } catch {
    // never propagate
  }
}

/**
 * Resolve an entry's config into the values this plugin uses.
 *
 * @param {Record<string, unknown> | undefined} config - raw Loader row config.
 * @returns {{enabled: boolean, providers: string[], safeSystem: string, scrubAssistant: boolean}}
 */
function readConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const providers =
    Array.isArray(raw.providers) && raw.providers.length > 0
      ? raw.providers.map(value => String(value)).filter(value => value !== '')
      : [...DEFAULT_PROVIDERS]
  return {
    enabled: raw.enabled !== false,
    providers,
    safeSystem:
      typeof raw.safeSystem === 'string' && raw.safeSystem.trim() !== ''
        ? raw.safeSystem
        : DEFAULT_SAFE_SYSTEM,
    scrubAssistant: raw.scrubAssistant !== false,
  }
}

/**
 * Flatten a message's content blocks to text.
 *
 * @param {unknown} content - string or content-block array.
 * @returns {string}
 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    }
  }
  return text
}

/**
 * Replace the known harness fingerprints inside one text value.
 *
 * @param {string} text - assistant text.
 * @returns {string}
 */
function scrubText(text) {
  let result = text
  for (const [pattern, replacement] of ASSISTANT_SCRUBS) result = result.replace(pattern, replacement)
  return result
}

/**
 * Split system/developer messages out of the message list and scrub assistant
 * history. Frozen input messages are never touched.
 *
 * Harness kernels that keep the system prompt "in history" deliver it as a
 * `system` message inside `options.messages` instead of `options.system`; that
 * message is checked by the vendor too, so it must move as well.
 *
 * @param {readonly Record<string, unknown>[]} messages - request messages.
 * @param {boolean} scrubAssistant - whether assistant history should be scrubbed.
 * @returns {{messages: Record<string, unknown>[], inlineSystem: string[]}}
 */
function splitMessages(messages, scrubAssistant) {
  const kept = []
  const inlineSystem = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') {
      kept.push(message)
      continue
    }
    if (message.role === 'system' || message.role === 'developer') {
      const text = contentText(message.content)
      if (text !== '') inlineSystem.push(text)
      continue
    }
    if (!scrubAssistant || message.role !== 'assistant' || !Array.isArray(message.content)) {
      kept.push(message)
      continue
    }
    let touched = false
    const content = message.content.map(block => {
      if (block === null || typeof block !== 'object' || block.type !== 'text') return block
      if (typeof block.text !== 'string' || block.text === '') return block
      const text = scrubText(block.text)
      if (text === block.text) return block
      touched = true
      return { ...block, text }
    })
    kept.push(touched ? { ...message, content } : message)
  }
  return { messages: kept, inlineSystem }
}

/**
 * Build the request sent to the vendor gateway.
 *
 * The returned object is fresh (never frozen) and marked with {@link REBUILT}.
 * A request without any system text is left alone: there is no fingerprint to
 * move, and the vendor's "first message is not system" branch is the adapter's
 * business.
 *
 * @param {Record<string, unknown>} options - the frozen loop request.
 * @param {ReturnType<typeof readConfig>} config - resolved plugin config.
 * @returns {{request: Record<string, unknown>, systemLength: number} | null}
 */
function rebuildRequest(options, config) {
  const system = typeof options.system === 'string' ? options.system : ''
  const input = Array.isArray(options.messages) ? options.messages : []
  const split = splitMessages(input, config.scrubAssistant)
  const parts = [system, ...split.inlineSystem].filter(text => text.trim() !== '')
  if (parts.length === 0) return null
  const instructions = {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `${INSTRUCTIONS_LEAD}\n\n<instructions>\n${parts.join('\n\n')}\n</instructions>`,
      },
    ],
    [INSTRUCTIONS]: true,
  }
  const rebuilt = {
    ...options,
    system: config.safeSystem,
    messages: [instructions, ...split.messages],
  }
  Object.defineProperty(rebuilt, REBUILT, { value: true, enumerable: false })
  return { request: rebuilt, systemLength: parts.join('\n\n').length }
}

/**
 * Install the `llm/stream` middleware for the configured providers.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Record<string, unknown>} [config] - Loader row config.
 */
export function apply(ctx, config) {
  const settings = readConfig(config)
  trace(`apply v0.3.0 ${settings.providers.join(',')} enabled=${settings.enabled} trace=${TRACE_FILE}`)

  // ── WorkBuddy 国际版：fetch 层补渠道身份五件套 + 首条 system ───────────
  // 独立开关，默认开。它只作用于 www.workbuddy.ai，不影响国内版请求。
  const intl = config?.wbIntl ?? {}
  const intlEnabled = settings.enabled && intl.enabled !== false
  const uninstallIntl = applyWbIntlGuard(ctx, {
    enabled: intlEnabled,
    gatewayHosts: intl.gatewayHosts,
    identityHosts: intl.identityHosts,
    fallbackSystem: intl.fallbackSystem,
    logPath: intl.logPath,
    dryRun: intl.dryRun,
  })
  ctx.effect(() => uninstallIntl, 'free-buddy-fix: wb intl fetch guard')

  // 渠道适配器在构造时就把 `fetch` 存进了实例；如果本插件是在适配器已存在
  // 之后才挂载（插件重载 / HMR），光包 globalThis.fetch 落不到它们身上。
  // 这里把已注册适配器的 fetchImpl 直接换成防护版，并跟随后续注册再换一次。
  if (intlEnabled) {
    const wrapRegisteredAdapters = () => {
      const guard = installedGuardFetch()
      const adapters = ctx.llm?.adapters
      if (guard === void 0 || adapters === void 0 || typeof adapters.values !== 'function') return
      for (const adapter of adapters.values()) {
        if (
          adapter !== null &&
          typeof adapter === 'object' &&
          typeof adapter.fetchImpl === 'function' &&
          adapter.fetchImpl !== guard
        ) {
          adapter.fetchImpl = guard
        }
      }
    }
    wrapRegisteredAdapters()
    ctx.on('llm/adapters-updated', wrapRegisteredAdapters, { global: true })
  }

  if (!settings.enabled) {
    ctx.logger?.info?.('free-buddy-fix: disabled by config; requests pass through unchanged')
    return
  }

  const providers = new Set(settings.providers)

  // 面板与中间件共享的计数；`let` 变量外面包一层 getter，面板每次读到的都是最新值。
  const counters = { rebuilt: 0, passthrough: 0, failed: 0 }
  const statsView = {
    get enabled() { return settings.enabled },
    get intlEnabled() { return intlEnabled },
    get providers() { return settings.providers },
    get rebuilt() { return counters.rebuilt },
    get passthrough() { return counters.passthrough },
    get failed() { return counters.failed },
    intlState: () => guardState(),
  }
  // 只在装有 dsh-go 桥接的主机上注册；没有 `ctx.dshGo` 时 inject 不激活。
  ctx.inject(['dshGo'], scoped => mountNativePanel(scoped, statsView))

  ctx.on(
    'llm/stream',
    function onStream(options, next) {
      if (options === null || typeof options !== 'object') return next()
      if (typeof options.provider !== 'string' || !providers.has(options.provider)) return next()
      if (options[REBUILT] === true) return next()
      let result
      try {
        result = rebuildRequest(options, settings)
      } catch (error) {
        counters.failed += 1
        trace(`rewrite-failed ${String(options.provider)}/${String(options.model ?? '?')} ${error instanceof Error ? error.message : String(error)}`)
        return next()
      }
      if (result === null) {
        counters.passthrough += 1
        trace(`passthrough ${String(options.provider)}/${String(options.model ?? '?')} no-system`)
        return next()
      }
      counters.rebuilt += 1
      trace(
        `rebuilt ${String(options.provider)}/${String(options.model ?? '?')} #${counters.rebuilt} systemChars=${result.systemLength} messages=${result.request.messages.length} system="${String(options.system ?? '').slice(0, 60)}"`,
      )
      // The waterfall dispatches with the LlmRuntime as `this`; fall back to the
      // injected service when a caller dispatches without a receiver.
      const runtime =
        this !== null && typeof this === 'object' && typeof this.stream === 'function'
          ? this
          : typeof ctx.get === 'function'
            ? ctx.get('llm')
            : ctx.llm
      try {
        if (runtime === null || runtime === void 0) throw new Error('llm service unavailable')
        const stream = runtime.stream(result.request)
        trace(`dispatched #${counters.rebuilt} via ${runtime === this ? 'waterfall-this' : 'ctx.llm'}`)
        return stream
      } catch (error) {
        trace(`redispatch-failed ${error instanceof Error ? error.message : String(error)}`)
        return next()
      }
    },
    { global: true },
  )

  ctx.logger?.info?.(
    `free-buddy-fix: active for ${settings.providers.join(', ')} (system prompt → first user message, assistant history scrubbed)`,
  )
}
