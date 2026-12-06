/**
 * WorkBuddy 国际版（www.workbuddy.ai）渠道身份防护。
 *
 * 移植自 MIT 许可的 dsh-wb-intl-guard（作者 Mryuanliu），合并进本插件，
 * 让 `dsh-free-buddy-fix` 同时覆盖国内版（提示词指纹）与国际版
 * （渠道身份五件套 + 首条 system）。
 *
 * 国际版网关返回 `400 / 11128 request illegal` 的根因与提示词内容无关：
 * 官方客户端每轮都会带上五个身份头，且首条消息必须是 system；缺任一
 * 项就被判为「非官方客户端」。本模块在 fetch 层补上它们——这是宿主
 * 进程的最后一道，任何渠道包发起的请求都会经过，且不会被插件升级覆盖。
 *
 * @module lib/wb-intl-guard.js
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 五件套的请求头名字。 */
export const IDENTITY_HEADER_NAMES = Object.freeze([
  'X-Trace-ID',
  'X-Request-ID',
  'X-Conversation-ID',
  'X-Conversation-Request-ID',
  'X-Conversation-Message-ID',
])

/** 首条不是 system 时补的兜底 system。 */
export const DEFAULT_FALLBACK_SYSTEM = 'You are WorkBuddy, a helpful AI assistant.'

/** 默认防护的 host（国际版网关）。 */
export const DEFAULT_GUARDED_HOSTS = Object.freeze(['www.workbuddy.ai'])

/** 只给这些 host 注入身份头。 */
export const DEFAULT_IDENTITY_HOSTS = Object.freeze(['www.workbuddy.ai'])

/** 安装标记：Symbol.for 保证同一进程只包一层 fetch。 */
const INSTALL_KEY = Symbol.for('dsh-free-buddy-fix.wb-intl-guard.installed')

/**
 * 生成一整套渠道身份头。
 *
 * X-Trace-ID 用 32 位裸 hex（OTel trace-id 形态），其余四个是 UUID v4，
 * 每轮请求重新生成，对齐官方客户端的逐请求行为。
 *
 * @param {() => string} uuid - UUID 源（测试可注入）。
 * @returns {Record<string, string>}
 */
export function channelIdentityHeaders(uuid = () => randomUUID()) {
  return {
    'X-Trace-ID': uuid().replace(/-/g, ''),
    'X-Request-ID': uuid(),
    'X-Conversation-ID': uuid(),
    'X-Conversation-Request-ID': uuid(),
    'X-Conversation-Message-ID': uuid(),
  }
}

/**
 * 把身份头合进现有请求头，已有键一律保留。
 *
 * @param {Headers | Record<string,string> | Array<[string,string]> | undefined} headers
 * @param {Record<string,string>} identity
 * @returns {{ headers: Headers, added: string[] }}
 */
export function mergeIdentityHeaders(headers, identity) {
  const next = new Headers(headers ?? {})
  const added = []
  for (const [key, value] of Object.entries(identity)) {
    if (next.has(key)) continue
    next.set(key, value)
    added.push(key)
  }
  return { headers: next, added }
}

/**
 * host 是否受防护：精确匹配或以 `.` 开头的后缀匹配。
 *
 * @param {string} hostname
 * @param {string[]} hosts
 * @returns {boolean}
 */
export function isGuardedHost(hostname, hosts = DEFAULT_GUARDED_HOSTS) {
  if (typeof hostname !== 'string' || hostname === '') return false
  const lower = hostname.toLowerCase()
  return hosts.some(host => {
    if (typeof host !== 'string' || host === '') return false
    const target = host.toLowerCase()
    if (target.startsWith('.')) return lower === target.slice(1) || lower.endsWith(target)
    return lower === target
  })
}

/** 从 fetch 入参取 URL 字符串。 */
export function urlOf(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input !== null && typeof input === 'object' && typeof input.url === 'string') return input.url
  return ''
}

/** 日志只记 origin + path：查询串里可能有 token 或 cache key。 */
export function safeUrl(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '(unparseable-url)'
  }
}

/** @param {string} url @param {string[]} hosts */
export function isGuardedUrl(url, hosts = DEFAULT_GUARDED_HOSTS) {
  if (typeof url !== 'string' || url === '') return false
  try {
    return isGuardedHost(new URL(url).hostname, hosts)
  } catch {
    return false
  }
}

/**
 * 保证 messages 首条是 system。
 *
 * @param {unknown} messages
 * @param {string} fallback
 * @returns {{ messages: unknown, changed: boolean }}
 */
export function ensureLeadingSystem(messages, fallback = DEFAULT_FALLBACK_SYSTEM) {
  if (!Array.isArray(messages)) return { messages, changed: false }
  const first = messages[0]
  if (first !== null && typeof first === 'object' && first.role === 'system') {
    return { messages, changed: false }
  }
  return { messages: [{ role: 'system', content: fallback }, ...messages], changed: true }
}

/**
 * 对一条 JSON 请求体补 system；幂等，非 JSON / 无 messages 原样返回。
 *
 * @param {string} raw
 * @param {string} fallback
 * @returns {{ body: string, changed: boolean }}
 */
export function rewriteJsonBody(raw, fallback = DEFAULT_FALLBACK_SYSTEM) {
  if (typeof raw !== 'string' || raw === '') return { body: raw, changed: false }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { body: raw, changed: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { body: raw, changed: false }
  if (!Array.isArray(parsed.messages)) return { body: raw, changed: false }
  const outcome = ensureLeadingSystem(parsed.messages, fallback)
  if (!outcome.changed) return { body: raw, changed: false }
  return { body: JSON.stringify({ ...parsed, messages: outcome.messages }), changed: true }
}

/** body 变了就删掉 Content-Length，否则上游按旧长度截断。 */
function dropContentLength(headers) {
  if (!(headers instanceof Headers)) return headers
  const next = new Headers(headers)
  next.delete('content-length')
  return next
}

/**
 * 生成包装后的 fetch。
 *
 * @param {object} options
 * @returns {{ fetch: typeof globalThis.fetch, stats: object }}
 */
export function createGuardedFetch(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    hosts = DEFAULT_GUARDED_HOSTS,
    identityHosts = DEFAULT_IDENTITY_HOSTS,
    fallbackSystem = DEFAULT_FALLBACK_SYSTEM,
    dryRun = false,
    onEvent = null,
  } = options
  if (typeof fetchImpl !== 'function') throw new TypeError('createGuardedFetch: fetchImpl must be a function')

  const stats = { total: 0, identityAdded: 0, systemAdded: 0, passedThrough: 0, failed: 0, lastEvent: null }
  const emit = event => {
    stats.lastEvent = event
    if (typeof onEvent !== 'function') return
    try {
      onEvent(event)
    } catch {
      /* 观察者异常不得影响请求 */
    }
  }

  const guardedFetch = async function guardedFetch(input, init) {
    stats.total += 1
    let nextInit = init
    let nextInput = input
    try {
      const url = urlOf(input)
      if (isGuardedUrl(url, hosts)) {
        let headersChanged = false
        let bodyChanged = false

        if (isGuardedUrl(url, identityHosts)) {
          const existing = init?.headers ?? (input instanceof Request ? input.headers : undefined)
          const { headers, added } = mergeIdentityHeaders(existing, channelIdentityHeaders())
          if (added.length > 0) {
            headersChanged = true
            stats.identityAdded += 1
            emit({ kind: 'identity-added', url: safeUrl(url), headers: added })
          }
          if (headersChanged && !dryRun) nextInit = { ...(init ?? {}), headers }
        }

        if (typeof init?.body === 'string') {
          const outcome = rewriteJsonBody(init.body, fallbackSystem)
          if (outcome.changed && !dryRun) {
            bodyChanged = true
            stats.systemAdded += 1
            emit({ kind: 'system-added', url: safeUrl(url), bytesIn: init.body.length, bytesOut: outcome.body.length })
            nextInit = { ...(nextInit ?? {}), body: outcome.body }
            if (nextInit.headers) nextInit.headers = dropContentLength(nextInit.headers)
          }
        }

        if (!headersChanged && !bodyChanged) stats.passedThrough += 1
      } else {
        stats.passedThrough += 1
      }
    } catch {
      stats.failed += 1
      return fetchImpl(input, init)
    }

    if (nextInit !== init && input instanceof Request && !(init && init.headers)) {
      try {
        nextInput = new Request(input, { headers: nextInit?.headers ?? input.headers, body: nextInit?.body ?? undefined })
        const { headers: _h, body: _b, ...rest } = nextInit ?? {}
        nextInit = { ...rest }
      } catch {
        return fetchImpl(input, init)
      }
    }
    return fetchImpl(nextInput, nextInit)
  }

  return { fetch: guardedFetch, stats }
}

/** 全局安装 fetch 防护；重复调用只装一层，返回卸载函数。 */
export function installFetchGuard(options = {}) {
  const existing = globalThis[INSTALL_KEY]
  if (existing) return existing.uninstall

  const original = globalThis.fetch
  const guard = createGuardedFetch({ ...options, fetchImpl: original })
  globalThis.fetch = guard.fetch

  const uninstall = () => {
    if (globalThis.fetch === guard.fetch) globalThis.fetch = original
    delete globalThis[INSTALL_KEY]
  }
  globalThis[INSTALL_KEY] = { guard, uninstall, original }
  return uninstall
}

/** 当前安装的防护 fetch（未安装时返回 undefined）。 */
export function installedGuardFetch() {
  return globalThis[INSTALL_KEY]?.guard?.fetch
}

/** 当前安装状态与计数，供排障读取。 */
export function guardState() {
  const installed = globalThis[INSTALL_KEY]
  return installed ? { installed: true, stats: installed.guard.stats } : { installed: false }
}

/** 日志路径：默认写 $DSH_HOME/logs/dsh-free-buddy-fix-wb-intl.jsonl。 */
export function resolveLogPath(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured)
  const home = process.env.DSH_HOME ?? join(process.env.HOME ?? '.', '.dsh')
  return join(home, 'logs', 'dsh-free-buddy-fix-wb-intl.jsonl')
}

function createLogger(logPath) {
  let ready = false
  return record => {
    try {
      if (!ready) {
        mkdirSync(dirname(logPath), { recursive: true })
        ready = true
      }
      appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8')
    } catch {
      /* 日志失败不得影响请求 */
    }
  }
}

/**
 * 挂载国际版 fetch 防护，返回卸载函数。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config
 * @returns {() => void}
 */
export function applyWbIntlGuard(ctx, config = {}) {
  const {
    enabled = true,
    gatewayHosts = DEFAULT_GUARDED_HOSTS,
    identityHosts = DEFAULT_IDENTITY_HOSTS,
    fallbackSystem = DEFAULT_FALLBACK_SYSTEM,
    logPath = '',
    dryRun = false,
  } = config ?? {}
  if (!enabled) {
    ctx.logger?.info?.('wb-intl-guard: disabled by config; fetch left untouched')
    return () => {}
  }
  const hosts = Array.isArray(gatewayHosts) && gatewayHosts.length > 0 ? gatewayHosts : DEFAULT_GUARDED_HOSTS
  const identity = Array.isArray(identityHosts) && identityHosts.length > 0 ? identityHosts : hosts
  const writeLog = createLogger(resolveLogPath(logPath))
  const uninstall = installFetchGuard({
    hosts,
    identityHosts: identity,
    fallbackSystem,
    dryRun,
    onEvent: event => writeLog(event),
  })
  writeLog({ event: 'installed', hosts, identityHosts: identity, dryRun, logPath: resolveLogPath(logPath) })
  ctx.logger?.info?.(`wb-intl-guard: fetch guard installed for ${hosts.join(', ')}${dryRun ? ' (dryRun)' : ''}`)
  return () => {
    uninstall()
    writeLog({ event: 'uninstalled', stats: guardState().stats ?? null })
  }
}
