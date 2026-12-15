/**
 * Pure helpers shared by the request-body rotation Host plugin and its tests.
 *
 * This file deliberately uses only Node built-ins and has no DSH runtime
 * dependency, so the safety rules can be unit-tested in isolation.
 */

export const DEFAULT_CONFIG = Object.freeze({
  maxRequestBytes: 16 * 1024 * 1024,
  triggerRatio: 0.85,
  handoffBytes: 64 * 1024,
  excludeSessionIds: Object.freeze([]),
})

export const ROTATION_TITLE_PREFIX = '↻ 接续：'
export const ROTATION_CANCEL_REASON = 'request-body-rotation'
export const ROTATION_ROUTE = '/dsh-plugin/request-body-rotation/pending'
const EPHEMERAL_CONTEXT_KINDS = new Set(['runtime-context', 'skill-catalog', 'time-context'])

/** Validate the plain object supplied by a cordis.patch.yml row. */
export function parseConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const maxRequestBytes = source.maxRequestBytes ?? DEFAULT_CONFIG.maxRequestBytes
  const triggerRatio = source.triggerRatio ?? DEFAULT_CONFIG.triggerRatio
  const handoffBytes = source.handoffBytes ?? DEFAULT_CONFIG.handoffBytes
  const excludeSessionIds = source.excludeSessionIds ?? []

  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1024) {
    throw new TypeError('maxRequestBytes 必须是大于等于 1024 的安全整数')
  }
  if (typeof triggerRatio !== 'number' || !Number.isFinite(triggerRatio) || triggerRatio <= 0 || triggerRatio > 1) {
    throw new TypeError('triggerRatio 必须是大于 0 且不大于 1 的数字')
  }
  if (!Number.isSafeInteger(handoffBytes) || handoffBytes < 2048) {
    throw new TypeError('handoffBytes 必须是大于等于 2048 的安全整数')
  }
  if (!Array.isArray(excludeSessionIds) || excludeSessionIds.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new TypeError('excludeSessionIds 必须是会话 ID 字符串数组')
  }
  if (handoffBytes >= maxRequestBytes) {
    throw new RangeError('handoffBytes 必须小于 maxRequestBytes，交接摘要本身不能触及请求体上限')
  }

  return Object.freeze({
    maxRequestBytes,
    triggerRatio,
    handoffBytes,
    excludeSessionIds: Object.freeze([...new Set(excludeSessionIds)]),
  })
}

/** The byte count at which a model request starts a rotation. */
export function thresholdBytesFor(config) {
  const raw = Math.ceil(config.maxRequestBytes * config.triggerRatio)
  return Math.max(1, Math.min(config.maxRequestBytes, raw))
}

/** Human-readable byte count that always retains the exact integer. */
export function describeBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '未知大小'
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB（${bytes} 字节）`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB（${bytes} 字节）`
}

/**
 * Recognize the upstream's request-body size refusal. Both HTTP 400 and 413
 * are accepted because compatible gateways classify the same refusal
 * differently; a matching message is the load-bearing signal.
 */
export function isRequestTooLargeFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (!message) return false
  if (typeof failure.status === 'number' && ![400, 413].includes(failure.status)) return false
  return /Exceeded limit on max bytes to request body/i.test(message)
    || /BadRequest\.TooLarge/i.test(message)
    || /request body too large|payload too large|failed to buffer the request body:\s*length limit exceeded/i.test(message)
}

/** Return the UTF-8 byte length of a Fetch body when it can be read synchronously. */
export function bodyByteLength(body) {
  if (body === null || body === undefined) return null
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8')
  if (Buffer.isBuffer(body) || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.byteLength(body.toString(), 'utf8')
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size
  return null
}

/** A cheap JSON-body candidate check; avoids treating multipart uploads as model requests. */
export function isJsonBodyCandidate(contentType, bodyText) {
  const type = typeof contentType === 'string' ? contentType.toLowerCase() : ''
  if (type.includes('application/json') || type.includes('+json')) return true
  if (typeof bodyText === 'string') return bodyText.trimStart().startsWith('{')
  return false
}

/** Cut a UTF-8 string at a code-point boundary, never past the byte budget. */
export function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text), 'utf8')
  if (buffer.length <= maxBytes) return buffer.toString('utf8')
  let end = Math.max(0, Math.floor(maxBytes))
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/**
 * Keep the beginning and the newest part of a long digest, because the first
 * message usually names the task while the tail contains its live state.
 */
export function truncateMiddleUtf8(text, maxBytes, marker = '\n…[中间部分因摘要预算省略]…\n') {
  const buffer = Buffer.from(String(text), 'utf8')
  if (buffer.length <= maxBytes) return buffer.toString('utf8')
  const markerBuffer = Buffer.from(marker, 'utf8')
  if (maxBytes <= markerBuffer.length + 8) return truncateUtf8(text, maxBytes)

  const budget = maxBytes - markerBuffer.length
  let headEnd = Math.floor(budget * 0.35)
  while (headEnd > 0 && (buffer[headEnd] & 0xc0) === 0x80) headEnd -= 1
  let tailStart = buffer.length - (budget - headEnd)
  while (tailStart < buffer.length && (buffer[tailStart] & 0xc0) === 0x80) tailStart += 1

  return `${buffer.subarray(0, headEnd).toString('utf8')}${marker}${buffer.subarray(tailStart).toString('utf8')}`
}

function blockText(block) {
  if (block === null || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : ''
    case 'image':
      return `[图片：${block.attachment?.name || block.attachment?.attachmentId || '未命名'}]`
    case 'file':
      return `[文件：${block.attachment?.name || block.attachment?.attachmentId || '未命名'}]`
    case 'tool-call':
      return `[工具调用：${block.name || '?'}] ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')}`
    case 'tool-addition':
      return `[新增工具：${block.toolName || '?'}]`
    case 'tool-removal':
      return `[移除工具：${block.toolName || '?'}]`
    // Reasoning is transcript-internal and can dominate a large request. The
    // old session keeps it; the compact handoff intentionally omits it.
    case 'reasoning':
      return ''
    default:
      return ''
  }
}

/** Convert one durable message's visible content into a plain-text digest entry. */
export function messagePlainText(message, toolNames = new Map()) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  const text = message.content.map(blockText).filter(Boolean).join('\n').trim()
  return text
}

function renderMessage(message, toolNames) {
  const text = messagePlainText(message, toolNames)
  if (!text) return ''
  let label = message.role === 'user' ? '用户'
    : message.role === 'assistant' ? '助手'
      : message.role === 'tool'
        ? `工具结果${toolNames.get(message.toolCallId) ? `（${toolNames.get(message.toolCallId)}）` : ''}`
        : String(message.role ?? '消息')
  return `### ${label}\n${text}`
}

function isEphemeralContext(message) {
  return message?.role === 'user'
    && typeof message.source?.kind === 'string'
    && EPHEMERAL_CONTEXT_KINDS.has(message.source.kind)
}

/**
 * Build the first user prompt of the successor session.
 *
 * The result is a plain user message (not a synthetic role) that gives the
 * next model enough of the prior dialogue to resume. The total string is kept
 * within `handoffBytes`, including the explanatory header and footer.
 */
export function buildHandoff(input) {
  const {
    oldSessionId = '未知会话',
    reason = 'threshold',
    requestBytes = null,
    thresholdBytes = null,
    maxRequestBytes = DEFAULT_CONFIG.maxRequestBytes,
    handoffBytes = DEFAULT_CONFIG.handoffBytes,
    messages = [],
    pendingNextTurn = [],
    pendingNextStep = [],
  } = input ?? {}

  const toolNames = new Map()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && block.id && block.name) toolNames.set(block.id, block.name)
    }
  }

  const blocks = []
  for (const message of messages) {
    if (message?.role === 'system' || message?.role === 'developer') continue
    // These snapshots are rebuilt by the new Session's own prompt assembly.
    // Keeping the old copies would spend the handoff budget on stale clocks,
    // skill catalogues, and runtime context that no longer applies.
    if (isEphemeralContext(message)) continue
    const rendered = renderMessage(message, toolNames)
    if (rendered) blocks.push(rendered)
  }
  for (const message of pendingNextStep) {
    if (isEphemeralContext(message)) continue
    const text = messagePlainText(message, toolNames)
    if (text) blocks.push(`### 待处理输入（下一步）\n${text}`)
  }
  for (const message of pendingNextTurn) {
    if (isEphemeralContext(message)) continue
    const text = messagePlainText(message, toolNames)
    if (text) blocks.push(`### 待处理输入（排队）\n${text}`)
  }

  const triggerLine = reason === 'server-error'
    ? `上一会话的一次模型请求被服务端以“请求体过大”拒绝（服务端上限 ${describeBytes(maxRequestBytes)}）。系统已在该错误后自动轮转会话。`
    : `上一会话的模型请求正文已达到 ${describeBytes(requestBytes)}，触发阈值为 ${describeBytes(thresholdBytes)}（服务端上限 ${describeBytes(maxRequestBytes)}）。为避免请求被拒绝，系统已自动轮转会话。`

  const header = `[DSH 会话轮转]\n${triggerLine}\n旧会话 ID：${oldSessionId}\n旧会话的完整记录仍保留在历史会话中。\n\n下面是旧会话最近的对话摘录和尚未处理的输入；较早或过长的内容可能已按大小预算省略。\n\n`
  const footer = `\n\n---\n【自动续接】本会话由旧会话（${oldSessionId}）的请求体上限轮转自动创建；旧轮次已停止，旧会话的历史记录仍然保留。请接着上面的对话继续完成用户的任务，不要重做已经完成的步骤。这段文字是自动生成的会话交接，不是新的用户请求；如果摘要不足以判断下一步，先向用户确认。`

  const fixedBytes = Buffer.byteLength(header + footer, 'utf8')
  if (fixedBytes >= handoffBytes) return truncateUtf8(`${header}${footer}`, handoffBytes)

  const digest = blocks.join('\n\n') || '（没有可用的对话摘要）'
  const digestBudget = handoffBytes - fixedBytes
  const fitted = Buffer.byteLength(digest, 'utf8') <= digestBudget
    ? digest
    : truncateMiddleUtf8(digest, digestBudget)

  return `${header}${fitted}${footer}`
}

/** A recognizable human title; the "↻" prefix and wording are kept by normalization limits. */
export function continuationTitle(oldTitle) {
  let base = typeof oldTitle === 'string' ? oldTitle.replace(/\s+/g, ' ').trim() : ''
  base = base.replace(/^(?:↻\s*接续[：:]\s*)+/u, '')
  if (!base) base = '会话'
  return `${ROTATION_TITLE_PREFIX}${Array.from(base).slice(0, 72).join('')}`
}
