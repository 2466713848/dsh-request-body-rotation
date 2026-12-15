import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bodyByteLength,
  buildHandoff,
  continuationTitle,
  DEFAULT_CONFIG,
  describeBytes,
  isJsonBodyCandidate,
  isRequestTooLargeFailure,
  parseConfig,
  ROTATION_TITLE_PREFIX,
  thresholdBytesFor,
  truncateMiddleUtf8,
  truncateUtf8,
} from '../lib.js'

const textBlock = text => ({ type: 'text', text })

test('defaults are the 16 MiB server limit with an 85 percent trigger', () => {
  const config = parseConfig({})
  assert.equal(config.maxRequestBytes, 16 * 1024 * 1024)
  assert.equal(config.triggerRatio, 0.85)
  assert.equal(config.handoffBytes, 65536)
  assert.equal(thresholdBytesFor(config), 14260634)
})

test('config validation rejects values that could silently disable the guard', () => {
  assert.throws(() => parseConfig({ maxRequestBytes: 0 }), /maxRequestBytes/)
  assert.throws(() => parseConfig({ maxRequestBytes: 1000 }), /maxRequestBytes/)
  assert.throws(() => parseConfig({ triggerRatio: 0 }), /triggerRatio/)
  assert.throws(() => parseConfig({ triggerRatio: 1.1 }), /triggerRatio/)
  assert.throws(() => parseConfig({ handoffBytes: 1 }), /handoffBytes/)
  assert.throws(() => parseConfig({ excludeSessionIds: [42] }), /excludeSessionIds/)
  assert.throws(() => parseConfig({ maxRequestBytes: 4096, handoffBytes: 4096 }), /handoffBytes/)
})

test('the exact user-reported upstream refusal is recognized', () => {
  const raw = '{"error":{"message":"Exceeded limit on max bytes to request body : 16777216","type":"BadRequest.TooLarge","param":null,"code":null}}'
  const body = JSON.parse(raw)
  const failure = { status: 400, code: 'INVALID_REQUEST', message: body.error.message }
  assert.equal(isRequestTooLargeFailure(failure), true)
  assert.equal(isRequestTooLargeFailure({ status: 413, message: 'Payload too large' }), true)
  assert.equal(isRequestTooLargeFailure({ message: 'BadRequest.TooLarge' }), true)
})

test('unrelated failures are not mistaken for the request-body limit', () => {
  assert.equal(isRequestTooLargeFailure({ status: 400, message: 'invalid tool arguments' }), false)
  assert.equal(isRequestTooLargeFailure({ status: 429, message: 'Exceeded limit on max bytes to request body' }), false)
  assert.equal(isRequestTooLargeFailure(null), false)
  assert.equal(isRequestTooLargeFailure({ message: 'context window exceeded' }), false)
})

test('body size counts UTF-8 bytes rather than characters', () => {
  const value = '你好 world 🌍'
  assert.equal(bodyByteLength(value), Buffer.byteLength(value, 'utf8'))
  assert.equal(bodyByteLength(new TextEncoder().encode(value)), Buffer.byteLength(value, 'utf8'))
  assert.equal(bodyByteLength(new Blob([value])), Buffer.byteLength(value, 'utf8'))
  assert.equal(bodyByteLength(null), null)
  assert.equal(bodyByteLength({ not: 'a body' }), null)
})

test('only JSON-looking POST bodies are candidates for model requests', () => {
  assert.equal(isJsonBodyCandidate('application/json; charset=utf-8', undefined), true)
  assert.equal(isJsonBodyCandidate('application/problem+json', undefined), true)
  assert.equal(isJsonBodyCandidate('', '  {"model":"x"}'), true)
  assert.equal(isJsonBodyCandidate('multipart/form-data; boundary=x', undefined), false)
  assert.equal(isJsonBodyCandidate('text/plain', 'hello'), false)
})

test('UTF-8 truncation never splits a code point or exceeds the byte budget', () => {
  const input = 'a你🌍b'.repeat(50)
  for (const limit of [0, 1, 2, 3, 4, 17, 80, 103]) {
    const out = truncateUtf8(input, limit)
    assert.ok(Buffer.byteLength(out, 'utf8') <= limit)
    assert.ok(!out.includes('\uFFFD'))
  }
})

test('middle truncation keeps the beginning and newest tail inside the budget', () => {
  const input = 'START-' + '中间内容'.repeat(500) + '-TAIL'
  const out = truncateMiddleUtf8(input, 600)
  assert.ok(Buffer.byteLength(out, 'utf8') <= 600)
  assert.ok(out.startsWith('START-'))
  assert.ok(out.endsWith('-TAIL'))
  assert.match(out, /中间部分因摘要预算省略/)
})

test('handoff contains the trigger facts, recent conversation, tool name and pending input', () => {
  const messages = [
    { role: 'system', content: [textBlock('YOU MUST NEVER SEE THIS')] },
    { role: 'user', content: [textBlock('请修复登录问题')] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hidden reasoning' },
        { type: 'tool-call', id: 'call-1', name: 'pwsh', arguments: '{"command":"npm test"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call-1', content: [textBlock('测试结果：3 失败')] },
  ]
  const out = buildHandoff({
    oldSessionId: 'session-old-123',
    requestBytes: 14260634,
    thresholdBytes: 14260634,
    maxRequestBytes: 16777216,
    handoffBytes: 65536,
    messages,
    pendingNextStep: [{ role: 'user', content: [textBlock('下一步：查看失败日志')] }],
    pendingNextTurn: [{ role: 'user', content: [textBlock('然后重新运行测试')] }],
  })

  assert.match(out, /DSH 会话轮转/)
  assert.match(out, /session-old-123/)
  assert.match(out, /13\.60 MiB/)
  assert.match(out, /请修复登录问题/)
  assert.match(out, /工具结果（pwsh）/)
  assert.match(out, /测试结果：3 失败/)
  assert.match(out, /下一步：查看失败日志/)
  assert.match(out, /然后重新运行测试/)
  assert.doesNotMatch(out, /YOU MUST NEVER SEE THIS/)
  assert.doesNotMatch(out, /hidden reasoning/)
  assert.ok(Buffer.byteLength(out, 'utf8') <= 65536)
})

test('stale prompt-time context snapshots are omitted while real user text remains', () => {
  const messages = [
    { role: 'user', content: [textBlock('真正的用户请求')], source: { kind: 'user' } },
    { role: 'user', content: [textBlock('STALE-TIME-CONTEXT')], source: { kind: 'time-context' } },
    { role: 'user', content: [textBlock('STALE-SKILL-CATALOG')], source: { kind: 'skill-catalog' } },
    { role: 'user', content: [textBlock('STALE-RUNTIME-CONTEXT')], source: { kind: 'runtime-context' } },
  ]
  const out = buildHandoff({
    oldSessionId: 'session-context-filter',
    requestBytes: 1,
    thresholdBytes: 1,
    handoffBytes: 8192,
    messages,
  })
  assert.match(out, /真正的用户请求/)
  assert.doesNotMatch(out, /STALE-TIME-CONTEXT/)
  assert.doesNotMatch(out, /STALE-SKILL-CATALOG/)
  assert.doesNotMatch(out, /STALE-RUNTIME-CONTEXT/)
  assert.match(out, /【自动续接】本会话由旧会话（session-context-filter）/)
})

test('a huge transcript respects handoffBytes and retains both ends', () => {
  const messages = [
    { role: 'user', content: [textBlock('EARLIEST-INSTRUCTION')] },
    ...Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'assistant' : 'user',
      content: [textBlock('BULK-' + i + ' ' + '长内容'.repeat(3000))],
    })),
    { role: 'user', content: [textBlock('NEWEST-STATE')] },
  ]
  const out = buildHandoff({
    oldSessionId: 'session-large',
    requestBytes: 16700000,
    thresholdBytes: 14260634,
    maxRequestBytes: 16777216,
    handoffBytes: 4096,
    messages,
  })
  assert.ok(Buffer.byteLength(out, 'utf8') <= 4096)
  assert.match(out, /EARLIEST-INSTRUCTION/)
  assert.match(out, /NEWEST-STATE/)
  assert.match(out, /摘要预算省略/)
})

test('server-error fallback wording does not claim a pre-send measurement', () => {
  const out = buildHandoff({
    oldSessionId: 's1',
    reason: 'server-error',
    maxRequestBytes: 16777216,
    handoffBytes: 8192,
    messages: [],
  })
  assert.match(out, /请求体过大/)
  assert.match(out, /自动轮转/)
  assert.match(out, /16\.00 MiB/)
})

test('handoff without messages is still valid and bounded', () => {
  const out = buildHandoff({ oldSessionId: 's2', requestBytes: 1, thresholdBytes: 1, handoffBytes: 2048 })
  assert.match(out, /没有可用的对话摘要/)
  assert.ok(Buffer.byteLength(out, 'utf8') <= 2048)
})

test('continuation titles get one recognizable prefix and a bounded length', () => {
  assert.equal(continuationTitle('修复登录'), '↻ 接续：修复登录')
  assert.equal(continuationTitle('↻ 接续：修复登录'), '↻ 接续：修复登录')
  assert.equal(continuationTitle(undefined), '↻ 接续：会话')
  const long = continuationTitle('长'.repeat(200))
  assert.ok(long.startsWith(ROTATION_TITLE_PREFIX))
  assert.ok(long.length <= ROTATION_TITLE_PREFIX.length + 72)
})

test('byte description keeps the exact integer alongside a readable size', () => {
  assert.match(describeBytes(16777216), /16\.00 MiB/)
  assert.match(describeBytes(16777216), /16777216 字节/)
  assert.match(describeBytes(512), /512 字节/)
  assert.equal(typeof DEFAULT_CONFIG, 'object')
})
