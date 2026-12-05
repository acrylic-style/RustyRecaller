import type { Sql } from 'postgres'

export function retentionDays(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || Number(value) > 365_000) {
    throw new Error('HISTORY_RETENTION_DAYS must be an integer between 0 and 365000')
  }
  return Number(value)
}

export function backupRetentionDays(value: string | undefined) {
  if (!value) return null
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 365_000) {
    throw new Error('BACKUP_RETENTION_DAYS must be a positive integer no greater than 365000')
  }
  return Number(value)
}

export async function expireHistory(db: Sql, days: number) {
  if (days === 0) return
  const candidates = await db`
    SELECT DISTINCT account_id FROM sync_events
    WHERE kind = 'add' AND received_at < now() - make_interval(days => ${days})
  `
  for (const { account_id: account } of candidates) {
    await db.begin(async tx => {
      const [locked] = await tx`SELECT id FROM accounts WHERE id = ${account} FOR UPDATE`
      if (!locked) return
      const expired = await tx`
        SELECT event_id FROM sync_events
        WHERE account_id = ${account} AND kind = 'add'
          AND received_at < now() - make_interval(days => ${days})
        ORDER BY sequence LIMIT 1000
      `
      if (!expired.length) return
      const [counter] = await tx`
        UPDATE accounts SET sequence = sequence + ${expired.length}
        WHERE id = ${account} RETURNING (sequence - ${expired.length})::text AS base
      `
      await tx`
        UPDATE sync_events AS event
        SET kind = 'expire', ciphertext = NULL, sequence = ${counter.base}::bigint + expired.position
        FROM unnest(${expired.map(row => row.event_id)}::uuid[]) WITH ORDINALITY AS expired(id, position)
        WHERE event.account_id = ${account} AND event.event_id = expired.id
      `
    })
  }
}
