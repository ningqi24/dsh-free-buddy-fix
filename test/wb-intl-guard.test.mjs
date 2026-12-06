import assert from 'node:assert/strict'

// ── international guard (pure functions) ──────────────────────────────────
import {
  channelIdentityHeaders,
  mergeIdentityHeaders,
  isGuardedHost,
  isGuardedUrl,
  ensureLeadingSystem,
  rewriteJsonBody,
  createGuardedFetch,
  DEFAULT_FALLBACK_SYSTEM,
  IDENTITY_HEADER_NAMES,
} from '../lib/wb-intl-guard.js'

// 9. Identity headers: X-Trace-ID is 32 plain hex, the rest are UUID v4.
{
  let n = 0
  const uuid = () => {
    n += 1
    return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  }
  const h = channelIdentityHeaders(uuid)
  assert.deepEqual(Object.keys(h), [...IDENTITY_HEADER_NAMES])
  assert.match(h['X-Trace-ID'], /^[0-9a-f]{32}$/)
  for (const key of IDENTITY_HEADER_NAMES.slice(1)) assert.match(h[key], /^[0-9a-f-]{36}$/)
}

// 10. Existing header values are preserved; only missing ones are added.
{
  const { headers, added } = mergeIdentityHeaders({ 'X-Trace-ID': 'keep', 'Authorization': 'Bearer x' }, {
    'X-Trace-ID': 'new',
    'X-Request-ID': 'r',
  })
  assert.equal(headers.get('X-Trace-ID'), 'keep')
  assert.equal(headers.get('Authorization'), 'Bearer x')
  assert.equal(headers.get('X-Request-ID'), 'r')
  assert.deepEqual(added, ['X-Request-ID'])
}

// 11. Host matching is exact, or suffix when leading with a dot.
{
  assert.equal(isGuardedHost('www.workbuddy.ai'), true)
  assert.equal(isGuardedHost('WWW.WORKBUDDY.AI'), true)
  assert.equal(isGuardedHost('evil-workbuddy.ai'), false)
  assert.equal(isGuardedHost('api.example.com', ['.example.com']), true)
  assert.equal(isGuardedUrl('https://www.workbuddy.ai/v2/chat/completions'), true)
  assert.equal(isGuardedUrl('https://copilot.tencent.com/v2/chat/completions'), false)
}

// 12. Leading system is added only when the first message isn't a system one.
{
  const sys = { role: 'system', content: 'hi' }
  assert.equal(ensureLeadingSystem([sys]).changed, false)
  const out = ensureLeadingSystem([{ role: 'user', content: 'hello' }])
  assert.equal(out.changed, true)
  assert.equal(out.messages[0].role, 'system')
  assert.equal(out.messages[0].content, DEFAULT_FALLBACK_SYSTEM)
  assert.equal(out.messages[1].content, 'hello')
}

// 13. Body rewriting is idempotent and leaves non-JSON alone.
{
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], model: 'x' })
  const first = rewriteJsonBody(body)
  assert.equal(first.changed, true)
  assert.equal(rewriteJsonBody(first.body).changed, false)
  assert.equal(rewriteJsonBody('not json').changed, false)
  assert.equal(rewriteJsonBody(JSON.stringify({ model: 'x' })).changed, false)
}

// 14. The guarded fetch adds headers on the intl host but passes other hosts through.
{
  let seen
  const base = async (input, init) => {
    seen = { input, init }
    return 'response'
  }
  const { fetch: guarded, stats } = createGuardedFetch({
    fetchImpl: base,
    onEvent: () => {},
  })
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'ok' }], model: 'm' })
  await guarded('https://www.workbuddy.ai/v2/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer t' },
    body,
  })
  assert.equal(seen.init.headers.get('X-Trace-ID').length, 32)
  assert.equal(seen.init.headers.get('Authorization'), 'Bearer t')
  const sentBody = JSON.parse(seen.init.body)
  assert.equal(sentBody.messages[0].role, 'system')
  assert.equal(stats.identityAdded, 1)
  assert.equal(stats.systemAdded, 1)

  await guarded('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body })
  assert.equal(seen.init.headers, undefined)
  assert.equal(stats.passedThrough, 1)
}

console.log('intl guard checks passed')
