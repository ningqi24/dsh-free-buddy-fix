import assert from 'node:assert/strict'
import { mountNativePanel, nativeContributions } from '../lib/native-panel.js'

function fakeDshGo() {
  const panels = new Map()
  return {
    panels,
    panel(id, definition) {
      panels.set(id, definition)
    },
  }
}

function fakeStats(overrides = {}) {
  return {
    enabled: true,
    intlEnabled: true,
    providers: ['buddy'],
    rebuilt: 3,
    passthrough: 1,
    failed: 0,
    intlState: () => ({ installed: true, stats: { total: 9, identityAdded: 8, systemAdded: 2 } }),
    ...overrides,
  }
}

// 1. The declared contribution matches what gets mounted.
{
  const { panels } = nativeContributions()
  assert.equal(panels.length, 1)
  assert.equal(panels[0].id, 'status')
  assert.equal(panels[0].placement.includes('session.tab'), true)
}

// 2. The panel registers one definition with view, data and actions.
{
  const dshGo = fakeDshGo()
  mountNativePanel({ dshGo }, fakeStats())
  const def = dshGo.panels.get('status')
  assert.equal(typeof def.view, 'function')
  assert.equal(typeof def.data, 'function')
  assert.equal(typeof def.actions.refresh, 'function')
}

// 3. The view is the shape the app draws, in Chinese and English.
for (const locale of ['zh-CN', 'en-US']) {
  const dshGo = fakeDshGo()
  mountNativePanel({ dshGo }, fakeStats())
  const def = dshGo.panels.get('status')
  const view = def.view({}, { locale })
  assert.equal(view.type, 'stack')
  assert.ok(Array.isArray(view.children))
  assert.equal(view.children[0].type, 'callout')
  assert.equal(view.children[0].tone, 'good')
  const keyValue = view.children.find(child => child.type === 'keyValue')
  assert.ok(keyValue, 'a keyValue block lists the counters')
  const rendered = JSON.stringify(keyValue.items)
  assert.match(rendered, /3/, 'rebuilt count appears')
  assert.match(rendered, /8/, 'header injection count appears')
}

// 4. A disabled plugin reports warn, not good.
{
  const dshGo = fakeDshGo()
  mountNativePanel({ dshGo }, fakeStats({ enabled: false }))
  const view = dshGo.panels.get('status').view({}, { locale: 'zh-CN' })
  assert.equal(view.children[0].tone, 'warn')
}

// 5. The intl guard being off is surfaced separately from the master switch.
{
  const dshGo = fakeDshGo()
  mountNativePanel({ dshGo }, fakeStats({ intlEnabled: false }))
  const view = dshGo.panels.get('status').view({}, { locale: 'zh-CN' })
  assert.equal(view.children[0].tone, 'warn')
  assert.match(view.children[0].text, /国际版/)
}

// 6. data() pushes once immediately and stops pushing after cleanup.
{
  const dshGo = fakeDshGo()
  mountNativePanel({ dshGo }, fakeStats())
  const def = dshGo.panels.get('status')
  const frames = []
  const stop = def.data({}, frame => frames.push(frame))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].rebuilt, 3)
  assert.equal(frames[0].guardInstalled, true)
  assert.equal(typeof stop, 'function')
  stop()
}

console.log('native panel checks passed')
