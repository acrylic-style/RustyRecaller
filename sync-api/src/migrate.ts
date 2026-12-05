import { readdir, readFile } from 'node:fs/promises'
import type { Sql } from 'postgres'

const directory = new URL('../migrations/', import.meta.url)

export async function migrate(db: Sql) {
  const files = (await readdir(directory)).filter(name => /^\d+_[a-z_]+\.sql$/.test(name)).sort()
  await db.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(74589330574903::bigint)`
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `
    for (const name of files) {
      const [applied] = await tx`SELECT filename FROM schema_migrations WHERE filename = ${name}`
      if (applied) continue
      await tx.unsafe(await readFile(new URL(name, directory), 'utf8')).simple()
      await tx`INSERT INTO schema_migrations (filename) VALUES (${name})`
    }
  })
}
