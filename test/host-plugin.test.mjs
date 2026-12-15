import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject } from '../index.js'

const OLD_ID = 'session-old'
const NEW_ID = 'session-new'
const CWD = 'E:\\work'
const CONFIG = { maxRequestBytes: 4096, triggerRatio: 0.5, handoffBytes: 2048 }

let mockFetchCalls = 0
const originalFetch = globalThis.fetch
globalThis.fetch = async () => {
  mockFetchCalls += 1
  return new Response('{}', { status: 200 })
}
test.after(() => { globalThis.fetch = originalFetch })

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for rotation side effect')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function createHarness(options = {}) {
  const cleanup = []
  const listeners = new Map()
  const routes = []
  const createCalls = []
  const renameCalls = []
  const followups = []
  const cancels = []
  const selects = []
  const events = []
  const oldMessages = options.messages ?? [
    { role: 'user', content: [{ type: 'text', text: '请继续完成任务 alpha' }] },
    { role: 'assistant', content: [{ type: 'text', text: '正在处理' }] },
  ]
  const selection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }

  const oldAgent = {
    id: OLD_ID,
    session: {
      header: { cwd: CWD, agentPreset: 'standard', ...(options.origin === undefined ? {} : { origin: options.origin }) },
      deriveMessages: () => oldMessages,
      requestHeader: () => undefined,
    },
    inbox: {
      nextTurn: options.nextTurn ?? [],
      nextStep: options.nextStep ?? [],
    },
    model: { current: () => selection, select: value => selects.push(value) },
    cancel: cause => cancels.push(cause),
    whenIdle: async () => {},
  }
  const newAgent = {
    id: NEW_ID,
    session: { header: { cwd: CWD } },
    model: { select: value => selects.push(value) },
    followup: message => followups.push(message),
  }
  const agents = new Map([[OLD_ID, oldAgent], [NEW_ID, newAgent]])

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { get: id => agents.get(String(id)) },
    sessionController: {
      create: async (request) => {
        createCalls.push(request)
        return { sessionId: NEW_ID, agentPreset: request.agentPreset }
      },
      rename: async (request) => {
        renameCalls.push(request)
        return { title: request.title, seq: 1 }
      },
    },
    workspaceRegistry: {
      list: () => options.noWorkspace
        ? []
        : [{ id: 'workspace-1', path: CWD, sessionIds: [OLD_ID] }],
    },
    get(name) {
      if (name === 'workingDirectory') return { get: () => CWD }
      if (name === 'sessionTitle') return { get: () => ({ title: '原任务' }), rename() {} }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanup.push(dispose)
      return dispose
    },
    on(name, fn) {
      const list = listeners.get(name) ?? []
      listeners.set(name, list)
      list.push(fn)
      const off = () => {
        const index = list.indexOf(fn)
        if (index >= 0) list.splice(index, 1)
      }
      cleanup.push(off)
      return off
    },
    emit(name, ...args) { events.push([name, ...args]) },
    inject(deps, callback) {
      if (!deps.includes('webServer')) return
      callback({
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') cleanup.push(dispose)
          return dispose
        },
      })
    },
  }

  const config = options.config ?? CONFIG
  apply(ctx, config)

  return {
    ctx, listeners, routes, createCalls, renameCalls, followups, cancels, selects, events, oldAgent, newAgent,
    dispose() {
      while (cleanup.length > 0) cleanup.pop()()
    },
  }
}

function requestStream(harness, { sessionId = OLD_ID, purpose, fetchArgs, body } = {}) {
  const listener = harness.listeners.get('llm/stream')[0]
  const next = () => (async function* () {
    const response = await fetch('https://api.example.test/v1/messages', fetchArgs ?? {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body ?? JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'x'.repeat(3000) }] }),
    })
    yield { type: 'finish', reason: { kind: 'stop' }, response }
  })()
  const options = {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionId,
    messages: [],
    ...(purpose === undefined ? {} : { purpose }),
  }
  const stream = listener(options, next)
  return async () => {
    for await (const _chunk of stream) { /* consume */ }
  }
}

test('a model body at the threshold stops the turn, rotates and publishes the successor', async () => {
  const before = mockFetchCalls
  const harness = createHarness()
  const consume = requestStream(harness)
  await assert.rejects(consume, /withheld for request-body rotation/)
  await waitFor(() => harness.followups.length === 1)

  assert.equal(mockFetchCalls, before, 'the over-threshold request never reached the network')
  assert.equal(harness.cancels.length, 1)
  assert.equal(harness.cancels[0].kind, 'hook')
  assert.equal(harness.cancels[0].reason, 'request-body-rotation')
  assert.deepEqual(harness.createCalls, [{ workspaceId: 'workspace-1', agentPreset: 'standard' }])
  assert.deepEqual(harness.selects, [{ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }])
  assert.equal(harness.renameCalls[0].sessionId, NEW_ID)
  assert.equal(harness.renameCalls[0].title, '↻ 接续：原任务')

  const message = harness.followups[0]
  assert.equal(message.role, 'user')
  assert.ok(typeof message.id === 'string' && message.id.length > 0)
  const handoff = message.content[0].text
  assert.match(handoff, /DSH 会话轮转/)
  assert.match(handoff, /session-old/)
  assert.match(handoff, /请继续完成任务 alpha/)
  assert.match(handoff, /正在处理/)
  assert.ok(Buffer.byteLength(handoff, 'utf8') <= CONFIG.handoffBytes)

  const route = harness.routes[0]
  assert.equal(route.path, '/dsh-plugin/request-body-rotation/pending')
  assert.equal(route.auth, 'anonymous')
  const payload = await (await route.resource()).json()
  assert.equal(payload.rotations.length, 1)
  assert.equal(payload.rotations[0].from, OLD_ID)
  assert.equal(payload.rotations[0].to, NEW_ID)
  assert.equal(payload.rotations[0].reason, 'threshold')

  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(harness.followups.length, 1, 'one trigger creates exactly one successor')
  harness.dispose()
})

test('pending inbox input is captured into the handoff before cancellation clears it', async () => {
  const harness = createHarness({
    nextTurn: [{ role: 'user', content: [{ type: 'text', text: '排队的下一条消息' }] }],
    nextStep: [{ role: 'user', content: [{ type: 'text', text: '下一步的补充信息' }] }],
  })
  const consume = requestStream(harness)
  await assert.rejects(consume, /withheld for request-body rotation/)
  await waitFor(() => harness.followups.length === 1)
  const handoff = harness.followups[0].content[0].text
  assert.match(handoff, /排队的下一条消息/)
  assert.match(handoff, /下一步的补充信息/)
  harness.dispose()
})

test('below-threshold JSON bodies still reach fetch and create no successor', async () => {
  const harness = createHarness()
  const before = mockFetchCalls
  const consume = requestStream(harness, {
    body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'small' }] }),
  })
  await consume()
  assert.equal(mockFetchCalls, before + 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(harness.createCalls.length, 0)
  assert.equal(harness.cancels.length, 0)
  harness.dispose()
})

test('large multipart bodies are not mistaken for model requests', async () => {
  const harness = createHarness()
  const before = mockFetchCalls
  const consume = requestStream(harness, {
    fetchArgs: {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: 'multipart boundary text '.repeat(200),
    },
  })
  await consume()
  assert.equal(mockFetchCalls, before + 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(harness.createCalls.length, 0)
  harness.dispose()
})

test('the exact upstream refusal triggers the same rotation before the loop retries', async () => {
  const harness = createHarness()
  const listener = harness.listeners.get('agent/request-error')[0]
  let nextCalled = false
  const result = listener({
    agent: harness.oldAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek-official',
    failure: {
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Exceeded limit on max bytes to request body : 16777216',
    },
    signal: new AbortController().signal,
  }, () => {
    nextCalled = true
    return Promise.resolve(undefined)
  })
  assert.equal(nextCalled, false)
  assert.equal(result, undefined)
  await waitFor(() => harness.followups.length === 1)
  assert.equal(harness.createCalls.length, 1)
  const handoff = harness.followups[0].content[0].text
  assert.match(handoff, /请求体过大/)
  assert.match(handoff, /自动轮转/)
  harness.dispose()
})

test('excluded sessions, subagent sessions and auxiliary LLM purposes are left alone', async () => {
  const excluded = createHarness({ config: { ...CONFIG, excludeSessionIds: [OLD_ID] } })
  const excludedListener = excluded.listeners.get('llm/stream')[0]
  const excludedSentinel = {}
  assert.equal(excludedListener({ provider: 'p', model: 'm', sessionId: OLD_ID, messages: [] }, () => excludedSentinel), excludedSentinel)
  assert.equal(excluded.cancels.length, 0)
  excluded.dispose()

  const subagent = createHarness({ origin: 'subagent' })
  const subagentListener = subagent.listeners.get('llm/stream')[0]
  const subagentSentinel = {}
  assert.equal(subagentListener({ provider: 'p', model: 'm', sessionId: OLD_ID, messages: [] }, () => subagentSentinel), subagentSentinel)
  assert.equal(subagent.cancels.length, 0)
  subagent.dispose()

  const auxiliary = createHarness()
  const auxiliaryListener = auxiliary.listeners.get('llm/stream')[0]
  const auxiliarySentinel = {}
  assert.equal(auxiliaryListener({ provider: 'p', model: 'm', sessionId: OLD_ID, messages: [], purpose: 'compaction' }, () => auxiliarySentinel), auxiliarySentinel)
  assert.equal(auxiliary.cancels.length, 0)
  auxiliary.dispose()
})

test('the plugin exports the required Host injection list', () => {
  assert.deepEqual(inject, ['agents', 'llm', 'sessionController', 'workspaceRegistry'])
})