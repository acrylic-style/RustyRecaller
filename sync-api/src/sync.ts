import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Sql } from 'postgres'
import { z } from 'zod'
import { log } from './log.ts'
import { deviceAuth, digest } from './device-auth.ts'
import type { DeviceEnv } from './device-auth.ts'

const id = z.uuid().transform(value => value.toLowerCase())
const operation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('add'), operationId: id, eventId: id, ciphertext: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/) }),
  z.object({ kind: z.literal('delete'), operationId: id, eventId: id }),
])
const batch = z.object({ changes: z.array(operation).min(1).max(200) })
const encoder = new TextEncoder()

class Conflict extends Error {}

export function syncRoutes(db: Sql, cursorSecret: string) {
  if (encoder.encode(cursorSecret).length < 32) throw new Error('Cursor secret must be at least 32 bytes')
  const app = new Hono<DeviceEnv & { Variables: { requestId: string } }>()
  const cursorKey = crypto.subtle.importKey(
    'raw', encoder.encode(cursorSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  )

  async function encodeCursor(account: string, sequence: string) {
    const tag = new Uint8Array(await crypto.subtle.sign('HMAC', await cursorKey, encoder.encode(account + ':' + sequence)))
    return btoa(sequence + ':' + btoa(String.fromCharCode(...tag))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  }

  async function decodeCursor(account: string, cursor: string) {
    if (cursor.length > 128 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null
    try {
      const [sequence, tag, extra] = atob(cursor.replaceAll('-', '+').replaceAll('_', '/')).split(':')
      if (!sequence || !tag || extra !== undefined || !/^\d{1,19}$/.test(sequence) || BigInt(sequence) > 9223372036854775807n) return null
      const valid = await crypto.subtle.verify('HMAC', await cursorKey, Uint8Array.from(atob(tag), char => char.charCodeAt(0)), encoder.encode(account + ':' + sequence))
      return valid ? sequence : null
    } catch {
      return null
    }
  }

  app.use('*', deviceAuth(db))

  app.get('/changes', async c => {
    const account = c.get('account')
    const cursor = c.req.query('cursor')
    const sequence = cursor === undefined ? '0' : await decodeCursor(account, cursor)
    const limit = Number(c.req.query('limit') ?? 100)
    if (sequence === null || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'invalid_pagination' }, 400)
    }
    const page = await db`
      WITH candidates AS (
        SELECT sequence, COALESCE(octet_length(ciphertext), 0) + 128 AS size
        FROM sync_events WHERE account_id = ${account} AND sequence > ${sequence}
        ORDER BY sequence LIMIT ${limit + 1}
      ), measured AS (
        SELECT *, count(*) OVER ()::int AS total,
          sum(size) OVER (ORDER BY sequence) AS bytes
        FROM candidates
      )
      SELECT event.sequence::text, event.event_id AS "eventId", event.kind, event.ciphertext, measured.total
      FROM measured JOIN sync_events AS event ON event.account_id = ${account} AND event.sequence = measured.sequence
      WHERE measured.bytes <= ${4 * 1024 * 1024}
      ORDER BY measured.sequence LIMIT ${limit}
    `
    return c.json({
      changes: page.map(({ eventId, kind, ciphertext }) => ({ eventId, kind, ...(ciphertext === null ? {} : { ciphertext }) })),
      nextCursor: await encodeCursor(account, page.at(-1)?.sequence ?? sequence),
      hasMore: (page[0]?.total ?? 0) > page.length,
    })
  })

  app.post('/changes', bodyLimit({ maxSize: 1024 * 1024 }), async c => {
    const input = batch.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_batch' }, 400)
    const account = c.get('account')
    const operations = await Promise.all(input.data.changes.map(async change => ({ change, hash: await digest(JSON.stringify(change)) })))
    const requestId = c.get('requestId')
    const started = Date.now()
    const operationsCount = operations.length
    log('info', 'sync_upload_waiting_for_lock', { requestId, operationsCount })
    try {
      const accepted = await db.begin(async tx => {
        // Serialize writes per account so readers cannot advance past an uncommitted sequence.
        const [locked] = await tx<{ sequence: string }[]>`
          SELECT sequence::text FROM accounts WHERE id = ${account} FOR UPDATE
        `
        if (!locked) return false
        log('info', 'sync_upload_lock_acquired', { requestId, operationsCount, durationMs: Date.now() - started })
        const [device] = await tx`SELECT id FROM devices WHERE token_hash = ${c.get('tokenHash')} AND revoked_at IS NULL`
        if (!device) return false

        const operationIds = [...new Set(operations.map(({ change }) => change.operationId))]
        const eventIds = [...new Set(operations.map(({ change }) => change.eventId))]
        const storedOperations = await tx<{ operation_id: string; digest: string }[]>`
          SELECT operation_id, digest FROM sync_operations
          WHERE account_id = ${account} AND operation_id IN ${tx(operationIds)}
        `
        type EventState = { event_id: string; kind: string; ciphertext: string | null }
        const storedEvents = await tx<EventState[]>`
          SELECT event_id, kind, ciphertext FROM sync_events
          WHERE account_id = ${account} AND event_id IN ${tx(eventIds)}
        `
        const digests = new Map(storedOperations.map(row => [row.operation_id, row.digest]))
        const events = new Map(storedEvents.map(row => [row.event_id, row]))
        const newOperations: { account_id: string; operation_id: string; digest: string }[] = []
        const changedEvents = new Map<string, EventState & { account_id: string; sequence: string }>()
        let sequence = BigInt(locked.sequence)

        // Replay in request order, including operations targeting the same event.
        // Only the final state of each event is visible after the transaction commits.
        for (const { change, hash } of operations) {
          const previous = digests.get(change.operationId)
          if (previous !== undefined) {
            if (previous !== hash) throw new Conflict()
            continue
          }
          const event = events.get(change.eventId)
          if (change.kind === 'add' && event && (event.kind !== 'add' || event.ciphertext !== change.ciphertext)) throw new Conflict()
          if (!event || (change.kind === 'delete' && event.kind !== 'delete')) {
            sequence += 1n
            const next = {
              account_id: account, event_id: change.eventId, sequence: sequence.toString(),
              kind: change.kind, ciphertext: change.kind === 'add' ? change.ciphertext : null,
            }
            events.set(change.eventId, next)
            changedEvents.set(change.eventId, next)
          }
          digests.set(change.operationId, hash)
          newOperations.push({ account_id: account, operation_id: change.operationId, digest: hash })
        }
        if (changedEvents.size) {
          await tx`UPDATE accounts SET sequence = ${sequence.toString()} WHERE id = ${account}`
          await tx`
            INSERT INTO sync_events ${tx([...changedEvents.values()], 'account_id', 'event_id', 'sequence', 'kind', 'ciphertext')}
            ON CONFLICT (account_id, event_id) DO UPDATE
            SET sequence = EXCLUDED.sequence, kind = EXCLUDED.kind, ciphertext = EXCLUDED.ciphertext
          `
        }
        if (newOperations.length) {
          await tx`INSERT INTO sync_operations ${tx(newOperations, 'account_id', 'operation_id', 'digest')}`
        }
        return true
      })
      if (!accepted) return c.json({ error: 'unauthorized' }, 401)
    } catch (error) {
      if (error instanceof Conflict) return c.json({ error: 'operation_conflict' }, 409)
      throw error
    }
    log('info', 'sync_upload_committed', { requestId, operationsCount, durationMs: Date.now() - started })
    return c.json({ accepted: input.data.changes.map(change => change.operationId) })
  })

  return app
}
