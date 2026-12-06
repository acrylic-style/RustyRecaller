import { aiRoutes } from './ai.ts'
import type { AiConfig } from './ai.ts'
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import { log } from './log.ts'
import type { Sql } from 'postgres'
import { syncRoutes } from './sync.ts'
import { authRoutes } from './auth.ts'

function errorCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error) || typeof error.code !== 'string') return
  const code = error.code
  if (/^[0-9A-Z]{5}$/.test(code) || /^(?:CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_DESTROYED|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE)$/.test(code)) return code
}

export function createApp(db: Sql, cursorSecret: string, opaqueServerSetup: string, ai?: AiConfig, backupRetentionDays: number | null = null) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  app.use('*', async (c, next) => {
    const supplied = c.req.header('X-Request-Id')
    const requestId = supplied && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(supplied)
      ? supplied : crypto.randomUUID()
    const started = Date.now()
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    if (c.req.path === '/v1/sync/changes') {
      log('info', 'sync_request_started', { requestId, method: c.req.method })
    }
    await next()
    if (c.req.path === '/health' && c.res.ok) return
    log(c.res.status >= 500 ? 'error' : c.res.status >= 400 ? 'warn' : 'info', 'http_request', {
      requestId, method: c.req.method, route: routePath(c, -1), status: c.res.status, durationMs: Date.now() - started,
    })
  })
  app.onError((error, c) => {
    const requestId = c.get('requestId')
    log('error', 'http_request_failed', {
      requestId, method: c.req.method, route: routePath(c, -1), code: errorCode(error),
    })
    c.header('Cache-Control', 'no-store')
    return c.json({ error: 'internal_error', requestId }, 500)
  })
  app.get('/health', c => c.json({ ok: true }))
  app.route('/v1/sync', syncRoutes(db, cursorSecret))
  app.route('/v1/auth', authRoutes(db, opaqueServerSetup, backupRetentionDays))
  if (ai) app.route('/v1/ai', aiRoutes(db, ai))
  return app
}
