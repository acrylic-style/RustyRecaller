import { aiRoutes } from './ai.ts'
import type { AiConfig } from './ai.ts'
import { Hono } from 'hono'
import type { Sql } from 'postgres'
import { syncRoutes } from './sync.ts'
import { authRoutes } from './auth.ts'

export function createApp(db: Sql, cursorSecret: string, opaqueServerSetup: string, ai?: AiConfig) {
  const app = new Hono()
  app.get('/health', c => c.json({ ok: true }))
  app.route('/v1/sync', syncRoutes(db, cursorSecret))
  app.route('/v1/auth', authRoutes(db, opaqueServerSetup))
  if (ai) app.route('/v1/ai', aiRoutes(db, ai))
  return app
}
