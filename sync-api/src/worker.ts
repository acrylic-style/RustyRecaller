import postgres from 'postgres'
import { log } from './log.ts'
import { createApp } from './index.ts'
import { backupRetentionDays, expireHistory, retentionDays } from './retention.ts'

interface Env {
  HYPERDRIVE: { connectionString: string }
  CURSOR_SECRET: string
  OPAQUE_SERVER_SETUP: string
  HISTORY_RETENTION_DAYS?: string
  BACKUP_RETENTION_DAYS?: string
  OPENAI_API_KEY?: string
  AI_MODEL?: string
}

interface Context {
  waitUntil(promise: Promise<unknown>): void
}

function database(env: Env) {
  return postgres(env.HYPERDRIVE.connectionString, { max: 2, fetch_types: false, prepare: true })
}

export default {
  async fetch(request: Request, env: Env, context: Context) {
    if (Boolean(env.OPENAI_API_KEY) !== Boolean(env.AI_MODEL)) {
      const requestId = crypto.randomUUID()
      log('error', 'invalid_ai_configuration', { requestId, status: 503 })
      return Response.json({ error: 'invalid_ai_configuration', requestId }, {
        status: 503, headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store' },
      })
    }
    const db = database(env)
    const ai = env.OPENAI_API_KEY && env.AI_MODEL ? { apiKey: env.OPENAI_API_KEY, model: env.AI_MODEL } : undefined
    try {
      return await createApp(db, env.CURSOR_SECRET, env.OPAQUE_SERVER_SETUP, ai, backupRetentionDays(env.BACKUP_RETENTION_DAYS)).fetch(request, env)
    } finally {
      context.waitUntil(db.end({ timeout: 5 }))
    }
  },

  async scheduled(_event: unknown, env: Env) {
    const db = database(env)
    try {
      await db`DELETE FROM login_challenges WHERE expires_at <= now()`
      await expireHistory(db, retentionDays(env.HISTORY_RETENTION_DAYS, 1095))
    } finally {
      await db.end({ timeout: 5 })
    }
  },
}
