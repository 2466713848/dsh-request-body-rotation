/**
 * DSH Host plugin: rotate a conversation before its model request body would
 * exceed the upload limit.
 *
 * The decisive check runs at the Fetch boundary: after every adapter has
 * serialized the provider-specific JSON body, but before those bytes leave the
 * process. That measures the exact body (including tool schemas, images and
 * provider fields) instead of guessing with a token counter.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import {
  bodyByteLength,
  buildHandoff,
  continuationTitle,
  DEFAULT_CONFIG,
  describeBytes,
  isJsonBodyCandidate,
  isRequestTooLargeFailure,
  parseConfig,
  ROTATION_CANCEL_REASON,
  ROTATION_ROUTE,
  thresholdBytesFor,
} from './lib.js'

const FETCH_HUB_KEY = Symbol.for('@local/dsh-request-body-rotation/fetch-hub')
const RECENT_TTL_MS = 5 * 60 * 1000
const MAX_IDLE_WAIT_MS = 30 * 1000

/**
 * Install one process-wide transparent Fetch observer shared by HMR copies.
 * An observer returns a replacement Response (or a rejected Promise) to veto
 * the request, or undefined to pass through to the original fetch.
 */
function installFetchObserver(observer) {
  let hub = globalThis[FETCH_HUB_KEY]
  if (!hub) {
    const original = globalThis.fetch
    const observers = new Set()
    const wrapped = async function (...args) {
      for (const candidate of Array.from(observers)) {
        const override = await candidate(...args)
        if (override !== undefined) return override
      }
      return original.apply(globalThis, args)
    }
    hub = { observers }
    Object.defineProperty(globalThis, FETCH_HUB_KEY, { value: hub, configurable: true })
    globalThis.fetch = wrapped
  }
  hub.observers.add(observer)
  return () => { hub.observers.delete(observer) }
}

/** Read a header from a Headers instance, tuple list, or plain object. */
function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : ''
  }
  if (Array.isArray(headers)) {
    const found = headers.find(entry => Array.isArray(entry) && String(entry[0]).toLowerCase() === name)
    return found ? String(found[1] ?? '') : ''
  }
  if (typeof headers === 'object') {
    const found = Object.keys(headers).find(key => key.toLowerCase() === name)
    return found ? String(headers[found] ?? '') : ''
  }
  return ''
}

function isRequestLike(value) {
  return value !== null && typeof value === 'object'
    && typeof value.url === 'string' && typeof value.clone === 'function'
    && value.headers !== undefined
}

function abortDuringRotation() {
  const error = new Error('Model request withheld for request-body rotation')
  error.name = 'AbortError'
  return error
}

/**
 * Return the model-request body size. This handles the string JSON bodies both
 * shipped adapters send as well as a Fetch Request object, without consuming
 * the Request that will later be passed to the real fetch.
 */
async function measureFetchRequest(input, init) {
  const initContentType = headerValue(init?.headers, 'content-type')
  const inputHeaders = isRequestLike(input) ? input.headers : undefined
  const contentType = initContentType || headerValue(inputHeaders, 'content-type')
  const contentLengthText = headerValue(init?.headers, 'content-length') || headerValue(inputHeaders, 'content-length')
  const declaredLength = /^\d+$/.test(contentLengthText) ? Number(contentLengthText) : null

  let body
  let hasInitBody = false
  if (init !== null && typeof init === 'object' && Object.prototype.hasOwnProperty.call(init, 'body')) {
    hasInitBody = true
    body = init.body
  }

  if (hasInitBody && body !== null && body !== undefined) {
    const bytes = bodyByteLength(body)
    const bodyText = typeof body === 'string' ? body : undefined
    return { bytes, contentType, bodyText }
  }

  if (isRequestLike(input) && input.body !== null && input.body !== undefined) {
    if (declaredLength !== null) {
      return { bytes: declaredLength, contentType, bodyText: undefined }
    }
    // Reading the clone is only needed when the SDK built a Request without a
    // content-length header. Do not read obviously non-JSON multipart bodies.
    if (contentType && !isJsonBodyCandidate(contentType, '')) return { bytes: null, contentType, bodyText: undefined }
    try {
      const bodyText = await input.clone().text()
      return { bytes: bodyByteLength(bodyText), contentType, bodyText }
    } catch {
      return { bytes: declaredLength, contentType, bodyText: undefined }
    }
  }

  if (declaredLength !== null) return { bytes: declaredLength, contentType, bodyText: undefined }
  return { bytes: null, contentType, bodyText: undefined }
}

function readModelSelection(agent) {
  try {
    const current = agent.model?.current?.()
    if (current !== null && typeof current === 'object' && current.provider && current.model) {
      return {
        provider: current.provider,
        model: current.model,
        ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
      }
    }
  } catch {
    // Fall through to the durable request header.
  }
  try {
    const config = agent.session?.requestHeader?.()?.config
    if (config?.provider && config?.model) {
      return {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      }
    }
  } catch {
    // The caller can use the Session's default model.
  }
  return undefined
}

function waitForIdle(agent, timeoutMs = MAX_IDLE_WAIT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`等待上一会话停止超过 ${timeoutMs}ms`))
    }, timeoutMs)
    agent.whenIdle().then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }, (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Host half of the bundle. The Context has `agents`, `llm`, `sessionController`
 * and `workspaceRegistry`; optional UI-facing services are read per call.
 */
export const inject = ['agents', 'llm', 'sessionController', 'workspaceRegistry']

export function apply(ctx, rawConfig = {}) {
  const config = parseConfig(rawConfig)
  const thresholdBytes = thresholdBytesFor(config)
  const excluded = new Set(config.excludeSessionIds)
  const rotations = new Map()
  const recentRotations = []
  const requestContext = new AsyncLocalStorage()
  let active = true

  const logInfo = (text) => {
    try { ctx.logger.info(`[request-body-rotation] ${text}`) } catch { /* logging must not affect rotation */ }
  }
  const logWarn = (text) => {
    try { ctx.logger.warn(`[request-body-rotation] ${text}`) } catch { /* logging must not affect rotation */ }
  }
  const logError = (text) => {
    try { ctx.logger.error(`[request-body-rotation] ${text}`) } catch { /* logging must not affect rotation */ }
  }

  const isEligible = (agent) => {
    if (!active || !agent || !agent.session) return false
    const sessionId = String(agent.id)
    if (excluded.has(sessionId)) return false
    // Subagent, side and rewind sessions have their own lifecycle and no
    // ordinary workspace conversation to switch to. Leave them untouched.
    if (agent.session.header?.origin !== undefined) return false
    return ctx.agents.get(sessionId) === agent
  }

  const findWorkspace = (sessionId, cwd) => {
    try {
      const workspaces = ctx.workspaceRegistry.list()
      return workspaces.find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
        ?? (typeof cwd === 'string' ? workspaces.find(workspace => workspace.path === cwd) : undefined)
    } catch {
      return undefined
    }
  }

  const getCwd = (session) => {
    try {
      const cwd = ctx.get('workingDirectory')?.get?.(session)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    } catch { /* use the Session header below */ }
    return typeof session.header?.cwd === 'string' ? session.header.cwd : undefined
  }

  const getTitle = (session) => {
    try {
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      if (typeof title === 'string' && title.length > 0) return title
    } catch { /* optional service */ }
    return undefined
  }

  const pruneRecent = () => {
    const cutoff = Date.now() - RECENT_TTL_MS
    while (recentRotations.length > 0 && recentRotations[0].at < cutoff) recentRotations.shift()
  }

  const publishRotation = (record) => {
    recentRotations.push(Object.freeze(record))
    pruneRecent()
  }

  /** Create the successor Session, give it the original model selection and start the handoff turn. */
  const createSuccessor = async (snapshot, handoff) => {
    const oldSession = snapshot.oldSession
    const oldId = snapshot.oldSessionId
    const cwd = getCwd(oldSession)
    const workspace = findWorkspace(oldId, cwd)
    const preset = typeof oldSession.header?.agentPreset === 'string' ? oldSession.header.agentPreset : undefined

    const createRequest = workspace ? { workspaceId: workspace.id } : (cwd ? { cwd } : {})
    if (preset !== undefined) createRequest.agentPreset = preset

    let created
    try {
      created = await ctx.sessionController.create(createRequest)
    } catch (error) {
      if (preset === undefined) throw error
      logWarn(`按原 Agent 预设 "${preset}" 创建续接会话失败，将改用默认预设：${errorMessage(error)}`)
      const fallback = workspace ? { workspaceId: workspace.id } : (cwd ? { cwd } : {})
      created = await ctx.sessionController.create(fallback)
    }

    const newId = created.sessionId
    const newAgent = ctx.agents.get(newId)
    if (!newAgent) throw new Error(`新会话 "${newId}" 创建后没有活动的 Agent`)
    if (!active) throw new Error('插件已停止，放弃创建续接会话')

    if (snapshot.selection !== undefined) {
      try {
        newAgent.model.select(snapshot.selection)
      } catch (error) {
        logWarn(`新会话未能继承模型选择，将使用默认模型：${errorMessage(error)}`)
      }
    }

    const title = continuationTitle(getTitle(oldSession))
    try {
      await ctx.sessionController.rename({ sessionId: newId, title })
    } catch (error) {
      try { ctx.get('sessionTitle')?.rename?.(newAgent.session, title) } catch { /* title is only a visual label */ }
      logWarn(`新会话标题设置失败（不影响轮转）：${errorMessage(error)}`)
    }

    // Construct the durable UserMessage directly so this does not depend on
    // the Web client's upload receipts or Remote admission path.
    const handoffMessage = {
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: handoff }],
      source: { kind: 'user' },
    }
    newAgent.followup(handoffMessage)

    publishRotation({
      from: oldId,
      to: newId,
      at: Date.now(),
      reason: snapshot.reason,
    })

    logInfo(`已将会话 ${oldId} 续接到新会话 ${newId}（${snapshot.reason}；旧请求体 ${snapshot.requestBytes ?? '未知'} 字节，触发阈值 ${thresholdBytes}）。`)
    return newId
  }

  const runRotation = async (snapshot) => {
    try {
      await waitForIdle(snapshot.agent)
      if (!active) return
      const messages = snapshot.oldSession.deriveMessages()
      const handoff = buildHandoff({
        oldSessionId: snapshot.oldSessionId,
        reason: snapshot.reason,
        requestBytes: snapshot.requestBytes,
        thresholdBytes,
        maxRequestBytes: config.maxRequestBytes,
        handoffBytes: config.handoffBytes,
        messages,
        pendingNextTurn: snapshot.pendingNextTurn,
        pendingNextStep: snapshot.pendingNextStep,
      })
      await createSuccessor(snapshot, handoff)
    } catch (error) {
      const message = `会话请求体接近上限时自动轮转失败：${errorMessage(error)}`
      logError(`${message}（会话 ${snapshot.oldSessionId}）`)
      try { ctx.emit('api-session/error', snapshot.oldSessionId, message) } catch { /* best-effort user notice */ }
    } finally {
      rotations.delete(snapshot.oldSessionId)
    }
  }

  /**
   * Stop the current turn, capture pending work, wait for quiescence, then
   * create and seed the successor. Returns whether this call owns a rotation.
   */
  const beginRotation = (agent, detail) => {
    if (!isEligible(agent)) return false
    const oldId = String(agent.id)
    if (rotations.has(oldId)) return false

    const snapshot = {
      agent,
      oldSession: agent.session,
      oldSessionId: oldId,
      pendingNextTurn: Array.from(agent.inbox?.nextTurn ?? []),
      pendingNextStep: Array.from(agent.inbox?.nextStep ?? []),
      selection: readModelSelection(agent),
      reason: detail.reason,
      requestBytes: detail.requestBytes ?? null,
    }
    rotations.set(oldId, snapshot)

    try {
      // Default cancellation also clears the inbox. The snapshot still owns
      // those messages and includes them in the handoff prompt.
      agent.cancel({ kind: 'hook', reason: ROTATION_CANCEL_REASON })
    } catch (error) {
      rotations.delete(oldId)
      logError(`取消旧会话失败：${errorMessage(error)}`)
      return false
    }

    void runRotation(snapshot)
    return true
  }

  // The exact serialized model request is checked here, just before fetch.
  const observeFetch = async (input, init) => {
    const store = requestContext.getStore()
    if (!active || !store || !store.active || !store.main || store.triggered) return undefined
    if (init?.signal?.aborted) return undefined

    let measured
    try {
      measured = await measureFetchRequest(input, init)
    } catch {
      return undefined
    }
    const bytes = measured.bytes
    if (bytes === null || bytes === undefined || bytes < thresholdBytes) return undefined
    if (!isJsonBodyCandidate(measured.contentType, measured.bodyText)) return undefined
    if (!isEligible(store.agent) || rotations.has(store.sessionId)) return undefined

    store.triggered = true
    const started = beginRotation(store.agent, { reason: 'threshold', requestBytes: bytes })
    if (!started) return undefined
    // Withhold the bytes. agent.cancel() aborted the caller's signal as well;
    // rejecting here also covers adapters whose signal wiring differs.
    return Promise.reject(abortDuringRotation())
  }

  // The fallback runs only if a provider somehow returns the exact refusal
  // despite the pre-send measurement (for example, an SDK hiding its body).
  ctx.on('agent/request-error', (payload, next) => {
    if (!active || !isEligible(payload?.agent) || !isRequestTooLargeFailure(payload?.failure)) return next()
    if (rotations.has(String(payload.agent.id))) return next()
    const started = beginRotation(payload.agent, { reason: 'server-error', requestBytes: null })
    if (!started) return next()
    return undefined
  })

  ctx.on('llm/stream', (options, next) => {
    if (!active) return next()
    if (options?.purpose !== undefined) return next()
    const sessionId = options?.sessionId === undefined || options?.sessionId === null ? undefined : String(options.sessionId)
    if (sessionId === undefined) return next()
    const agent = ctx.agents.get(sessionId)
    if (!agent || !isEligible(agent) || rotations.has(sessionId)) return next()

    const store = {
      active: true,
      main: true,
      triggered: false,
      sessionId,
      agent,
    }
    return requestContext.run(store, () => {
      const iterable = next()
      const iterator = iterable[Symbol.asyncIterator]()
      return {
        [Symbol.asyncIterator]() { return this },
        next(...args) { return requestContext.run(store, () => iterator.next(...args)) },
        ...(typeof iterator.return === 'function'
          ? { return(...args) { return requestContext.run(store, () => iterator.return(...args)) } }
          : {}),
        ...(typeof iterator.throw === 'function'
          ? { throw(...args) { return requestContext.run(store, () => iterator.throw(...args)) } }
          : {}),
      }
    })
  })

  const uninstallFetch = installFetchObserver(observeFetch)
  ctx.effect(() => () => {
    active = false
    uninstallFetch()
    for (const snapshot of rotations.values()) snapshot.agent?.cancel?.({ kind: 'disposed' })
  })

  // The Web client polls this tiny read-only inventory to find the successor
  // that belongs to the Session it is displaying. The route is admitted
  // anonymously because the inventory carries only random Session ids and a
  // static unique path; no Session content is exposed.
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: ROTATION_ROUTE,
      auth: 'anonymous',
      resource: async () => {
        pruneRecent()
        return new Response(JSON.stringify({
          rotations: recentRotations,
          triggerBytes: thresholdBytes,
          maxRequestBytes: config.maxRequestBytes,
        }), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      },
    }), 'request-body-rotation: pending rotations route')
  })

  logInfo(`已启用：请求体上限 ${config.maxRequestBytes} 字节，触发比例 ${config.triggerRatio}，触发阈值 ${thresholdBytes} 字节，交接预算 ${config.handoffBytes} 字节。`)
}
