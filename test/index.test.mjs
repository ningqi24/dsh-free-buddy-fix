import assert from 'node:assert/strict'
import { apply } from '../index.js'

function freezeDeep(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) freezeDeep(value[key])
    Object.freeze(value)
  }
  return value
}

function harness(config = {}) {
  const listeners = []
  const dispatched = []
  const effects = []
  const injected = []
  const ctx = {
    logger: { debug() {}, info() {}, warn() {} },
    effect(cleanup) {
      effects.push(cleanup)
    },
    inject(_services, fn) {
      // The test harness has no dsh-go bridge; the panel is exercised in
      // native-panel.test.mjs instead.
      injected.push(fn)
    },
    llm: {
      stream(request) {
        dispatched.push(request)
        return 'inner-stream'
      },
    },
    get(name) {
      assert.equal(name, 'llm')
      return this.llm
    },
    on(name, listener) {
      if (name === 'llm/stream') listeners.push(listener)
    },
  }
  apply(ctx, config)
  assert.equal(listeners.length, 1, 'plugin registers exactly one llm/stream listener')
  return { listener: listeners[0], dispatched }
}

const SYSTEM =
  'You are an AI agent powered by DeepSeek Harness.\n\n' +
  'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter.\n\n' +
  'Be concise.'

// The agent loop freezes its request; the plugin must never mutate it.
const loopRequest = () =>
  freezeDeep({
    provider: 'buddy',
    model: 'deepseek-v4.1-flash',
    system: SYSTEM,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }] },
    ],
  })

// 1. buddy: a rebuilt request is dispatched back through llm.stream.
{
  const { listener, dispatched } = harness()
  const original = loopRequest()
  let nextCalls = 0
  const result = listener(original, () => {
    nextCalls += 1
    return 'downstream'
  })
  assert.equal(result, 'inner-stream')
  assert.equal(nextCalls, 0, 'the frozen request is not handed to the vendor adapter')
  assert.equal(dispatched.length, 1)
  const request = dispatched[0]
  assert.equal(request.system, 'You are a helpful assistant.')
  assert.equal(request.messages.length, 3)
  const instructions = request.messages[0]
  assert.equal(instructions.role, 'user')
  assert.match(instructions.content[0].text, /<instructions>/)
  assert.match(instructions.content[0].text, /You are an AI agent powered by DeepSeek Harness\./)
  assert.equal(request.messages[1].content[0].text, 'hi')
  assert.match(request.messages[2].content[0].text, /You are an AI agent\./)
  assert.doesNotMatch(request.messages[2].content[0].text, /DeepSeek Harness/)
  // The original stays exactly as the loop built it.
  assert.equal(original.system, SYSTEM)
  assert.equal(original.messages.length, 2)
}

// 2. The rebuilt request is not rebuilt again (no recursion).
{
  const { listener, dispatched } = harness()
  listener(loopRequest(), () => 'downstream')
  const rebuiltRequest = dispatched[0]
  let nextCalls = 0
  const result = listener(rebuiltRequest, () => {
    nextCalls += 1
    return 'downstream'
  })
  assert.equal(result, 'downstream')
  assert.equal(nextCalls, 1)
  assert.equal(dispatched.length, 1, 'no second dispatch')
}

// 3. Other providers pass straight through.
{
  const { listener, dispatched } = harness()
  const options = freezeDeep({ provider: 'deepseek-account', model: 'deepseek-flash', system: SYSTEM, messages: [] })
  let nextCalls = 0
  listener(options, () => {
    nextCalls += 1
    return 'downstream'
  })
  assert.equal(nextCalls, 1)
  assert.equal(dispatched.length, 0)
}

// 4. workbuddy is NOT rewritten by default: the international gateway needs
//    channel-identity headers, not prompt rewriting (handled at fetch layer).
{
  const { listener, dispatched } = harness()
  let nextCalls = 0
  listener(freezeDeep({ provider: 'workbuddy', model: 'glm-5.3', system: SYSTEM, messages: [] }), () => {
    nextCalls += 1
    return 'downstream'
  })
  assert.equal(nextCalls, 1)
  assert.equal(dispatched.length, 0)
}

// 5. A provider list override is honored (workbuddy can be opted in).
{
  const { listener, dispatched } = harness({ providers: ['workbuddy'] })
  listener(freezeDeep({ provider: 'workbuddy', model: 'glm-5.3', system: SYSTEM, messages: [] }), () => 'downstream')
  assert.equal(dispatched.length, 1)
}

// 6. A request without a system prompt needs no rewrite.
{
  const { listener, dispatched } = harness()
  listener(freezeDeep({ provider: 'buddy', model: 'x', messages: [] }), () => 'downstream')
  assert.equal(dispatched.length, 0)
}

// 7. `enabled: false` registers nothing.
{
  apply(
    {
      logger: { info() {} },
      effect() {},
      on() {
        throw new Error('must not register')
      },
    },
    { enabled: false, wbIntl: { enabled: false } },
  )
}

// 8. When the waterfall supplies the LlmRuntime as `this`, re-dispatch uses it.
{
  const { listener } = harness()
  const dispatched = []
  const runtime = {
    stream(request) {
      dispatched.push(request)
      return 'runtime-stream'
    },
  }
  const result = listener.call(runtime, loopRequest(), () => 'downstream')
  assert.equal(result, 'runtime-stream')
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].system, 'You are a helpful assistant.')
}

console.log('all checks passed')
