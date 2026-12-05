import postgres from 'postgres'
import { migrate } from './migrate.ts'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const db = postgres(process.env.DATABASE_URL, { max: 1 })
try {
  await migrate(db)
} finally {
  await db.end({ timeout: 5 })
}
