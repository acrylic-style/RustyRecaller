import { aiRoutes } from './ai.ts'
import type { AiConfig } from './ai.ts'
import { Hono } from 'hono'
import { routePath } from 'hono/route'
import { log } from './log.ts'
import type { Sql } from 'postgres'
import { syncRoutes } from './sync.ts'
import { authRoutes } from './auth.ts'

export function createApp(db: Sql, cursorSecret: string, opaqueServerSetup: string, ai?: AiConfig, backupRetentionDays: number | null = null) {
  const app = new Hono<{ Variables: { requestId: string } }>()
  app.use('*', async (c, next) => {
    const requestId = crypto.randomUUID()
    const started = Date.now()
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    await next()
    if (c.req.path === '/health' && c.res.ok) return
    log(c.res.status >= 500 ? 'error' : c.res.status >= 400 ? 'warn' : 'info', 'http_request', {
      requestId, method: c.req.method, route: routePath(c, -1), status: c.res.status, durationMs: Date.now() - started,
    })
  })
  app.onError((_, c) => {
    const requestId = c.get('requestId')
    c.header('Cache-Control', 'no-store')
    return c.json({ error: 'internal_error', requestId }, 500)
  })
  app.get('/health', c => c.json({ ok: true }))
  app.route('/v1/sync', syncRoutes(db, cursorSecret))
  app.route('/v1/auth', authRoutes(db, opaqueServerSetup, backupRetentionDays))
  if (ai) app.route('/v1/ai', aiRoutes(db, ai))
  return app
}
