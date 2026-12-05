import { serve } from '@hono/node-server'
import postgres from 'postgres'
import { log } from './log.ts'
import { migrate } from './migrate.ts'
import { createApp } from './index.ts'
import { backupRetentionDays, expireHistory, retentionDays } from './retention.ts'

const { PORT = '3000', HISTORY_RETENTION_DAYS, OPENAI_API_KEY, AI_MODEL } = process.env
function requiredEnv(name: string) {
  const value = process.env[name]
  if (!value?.trim()) throw new Error(`Missing ${name}. For Docker, set the values in the repository root .env and start with compose.yaml or compose.dev.yaml.`)
  return value
}

const db = postgres(requiredEnv('DATABASE_URL'))
const cursorSecret = requiredEnv('CURSOR_SECRET')
const opaqueServerSetup = requiredEnv('OPAQUE_SERVER_SETUP')
const backupDays = backupRetentionDays(process.env.BACKUP_RETENTION_DAYS)
await migrate(db)
const days = retentionDays(HISTORY_RETENTION_DAYS, 0)

async function runRetention() {
  try {
    await db`DELETE FROM login_challenges WHERE expires_at <= now()`
    await expireHistory(db, days)
  } catch {
    log('error', 'retention_failed')
  } finally {
    setTimeout(runRetention, 60_000).unref()
  }
}

if (Boolean(OPENAI_API_KEY) !== Boolean(AI_MODEL)) {
  throw new Error('Configure both OPENAI_API_KEY and AI_MODEL to enable standard AI')
}
const ai = OPENAI_API_KEY && AI_MODEL ? { apiKey: OPENAI_API_KEY, model: AI_MODEL } : undefined
void runRetention()
serve({ fetch: createApp(db, cursorSecret, opaqueServerSetup, ai, backupDays).fetch, port: Number(PORT) }, address => {
  log('info', 'server_listening', { port: address.port, standardAiEnabled: Boolean(ai), retentionDays: days })
})
