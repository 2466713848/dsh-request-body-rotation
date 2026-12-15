window.__ModuleLoader__.load({
  id: '@local/dsh-request-body-rotation',
  factory() {
    const PENDING_URL = '/dsh-plugin/request-body-rotation/pending'
    const TITLE_PREFIX = '↻ 接续：'
    const POLL_MS = 1000

    function currentSessionId(ctx) {
      try {
        const snapshot = ctx.uiSession?.adapter?.current?.getSnapshot?.()
        const id = snapshot?.props?.sessionId
        return typeof id === 'string' && id.length > 0 ? id : undefined
      } catch {
        return undefined
      }
    }

    function titleOf(summary) {
      if (!summary) return ''
      return typeof summary.title === 'string' ? summary.title : (summary.displayTitle ?? '')
    }

    return {
      inject: ['sessions', 'uiWorkspace', 'uiSession'],
      apply(ctx) {
        let disposed = false
        let busy = false
        let baselineReady = false
        const seenMarked = new Set()
        const opened = new Set()

        const openSuccessor = (sessionId) => {
          if (!sessionId || opened.has(sessionId)) return
          opened.add(sessionId)
          try {
            ctx.uiWorkspace.openSession(sessionId)
          } catch (error) {
            opened.delete(sessionId)
            console.warn('[request-body-rotation] opening the successor Session failed:', error)
          }
        }

        // Fallback for runtimes where the host route is unreachable: a newly
        // listed title identifies its source by the original title suffix.
        const scanList = () => {
          if (disposed) return
          const list = ctx.sessions.list.getSnapshot()
          if (!list || list.phase !== 'ready') return
          const marked = new Set()
          for (const id of list.ids) {
            if (titleOf(list.byId[id]).startsWith(TITLE_PREFIX)) marked.add(id)
          }
          if (!baselineReady) {
            baselineReady = true
            for (const id of marked) seenMarked.add(id)
            return
          }
          const current = currentSessionId(ctx)
          const currentSummary = current === undefined ? undefined : list.byId[current]
          for (const id of marked) {
            if (seenMarked.has(id)) continue
            seenMarked.add(id)
            if (!currentSummary) continue
            const suffix = titleOf(list.byId[id]).slice(TITLE_PREFIX.length)
            if (suffix && titleOf(currentSummary) === suffix) {
              openSuccessor(id)
              break
            }
          }
        }

        const pollPending = async () => {
          if (disposed || busy) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          busy = true
          try {
            const response = await fetch(PENDING_URL, {
              method: 'GET',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) return
            const payload = await response.json()
            if (disposed || !payload || !Array.isArray(payload.rotations)) return
            const current = currentSessionId(ctx)
            if (current === undefined) return
            for (const record of payload.rotations) {
              if (!record || record.from !== current || typeof record.to !== 'string' || opened.has(record.to)) continue
              // Opening before the list row exists would retain an unknown
              // Session; wait for the next poll instead.
              if (!ctx.sessions.list.getSnapshot()?.byId?.[record.to]) continue
              openSuccessor(record.to)
              break
            }
          } catch {
            // The Host route may not be active yet, or this runtime may use a
            // different origin. The list fallback above still remains useful.
          } finally {
            busy = false
          }
        }

        ctx.effect(() => {
          const unsubscribe = ctx.sessions.list.subscribe(scanList)
          scanList()
          const timer = setInterval(() => { void pollPending() }, POLL_MS)
          const onVisibility = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') void pollPending()
          }
          document.addEventListener('visibilitychange', onVisibility)
          void pollPending()
          return () => {
            disposed = true
            clearInterval(timer)
            unsubscribe()
            document.removeEventListener('visibilitychange', onVisibility)
          }
        })
      },
    }
  },
})