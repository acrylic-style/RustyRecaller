import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import postgres from 'postgres'

const [mode, manifestPath] = process.argv.slice(2)
if (!['capture', 'check'].includes(mode) || !manifestPath || !process.env.DATABASE_URL) {
  throw new Error('Usage: DATABASE_URL=... node scripts/verify-restore.mjs capture|check <manifest.json>')
}

const db = postgres(process.env.DATABASE_URL, { max: 1 })

async function fingerprint(query) {
  const hash = createHash('sha256')
  for await (const batch of query.cursor(1000)) {
    for (const { row } of batch) hash.update(row + '\n')
  }
  return hash.digest('hex')
}

async function snapshot() {
  return db.begin('isolation level repeatable read read only', async tx => {
    const accounts = await tx`SELECT id, sequence::text FROM accounts ORDER BY id`
    const devices = await tx`SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY id`
    const retired = await tx`
      SELECT account_id AS account, event_id AS event, kind
      FROM sync_events WHERE kind IN ('delete', 'expire')
      ORDER BY account_id, event_id
    `
    const fingerprints = {
      accounts: await fingerprint(tx`
        SELECT jsonb_build_array(id, handle, sequence,
          encode(sha256(convert_to(auth_record, 'UTF8')), 'hex'),
          encode(sha256(convert_to(wrapped_key, 'UTF8')), 'hex'))::text AS row
        FROM accounts ORDER BY id
      `),
      devices: await fingerprint(tx`
        SELECT jsonb_build_array(id, account_id, token_hash, revoked_at IS NOT NULL)::text AS row
        FROM devices ORDER BY id
      `),
      events: await fingerprint(tx`
        SELECT jsonb_build_array(account_id, event_id, sequence, kind, extract(epoch from received_at),
          encode(sha256(convert_to(ciphertext, 'UTF8')), 'hex'))::text AS row
        FROM sync_events ORDER BY account_id, event_id
      `),
      operations: await fingerprint(tx`
        SELECT jsonb_build_array(account_id, operation_id, digest)::text AS row
        FROM sync_operations ORDER BY account_id, operation_id
      `),
    }
    return { version: 2, accounts: [...accounts], devices: [...devices], retired: [...retired], fingerprints }
  })
}

try {
  const actual = await snapshot()
  if (mode === 'capture') {
    await writeFile(manifestPath, JSON.stringify(actual) + '\n', { mode: 0o600, flag: 'wx' })
    console.log('Captured a restore manifest from the authoritative database.')
  } else {
    const expected = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (expected.version !== 2 || !expected.fingerprints || !Array.isArray(expected.accounts)
      || !Array.isArray(expected.devices) || !Array.isArray(expected.retired)) {
      throw new Error('Invalid restore manifest.')
    }
    const accounts = new Map(expected.accounts.map(row => [row.id, BigInt(row.sequence)]))
    const observedAccounts = new Set(actual.accounts.map(row => row.id))
    const devices = new Set(expected.devices.map(row => row.id))
    const markerKey = row => row.account + '/' + row.event
    const retired = new Map(actual.retired.map(row => [markerKey(row), row.kind]))
    const unexpectedAccounts = actual.accounts.filter(row => !accounts.has(row.id)).length
    const olderSequences = actual.accounts.filter(row => accounts.has(row.id) && BigInt(row.sequence) < accounts.get(row.id)).length
    const unexpectedDevices = actual.devices.filter(row => !devices.has(row.id)).length
    const missingMarkers = expected.retired.filter(row => {
      if (!observedAccounts.has(row.account)) return false
      const restoredKind = retired.get(markerKey(row))
      return restoredKind !== 'delete' && restoredKind !== row.kind
    }).length
    if (unexpectedAccounts || olderSequences || unexpectedDevices || missingMarkers) {
      throw new Error(`Unsafe restore point: unexpected accounts=${unexpectedAccounts}, older cursors=${olderSequences}, unexpected active devices=${unexpectedDevices}, missing deletion markers=${missingMarkers}`)
    }
    const mismatches = Object.entries(actual.fingerprints)
      .filter(([name, value]) => expected.fingerprints[name] !== value)
      .map(([name]) => name)
    if (mismatches.length) {
      throw new Error('Restore differs from the frozen authoritative snapshot: ' + mismatches.join(', '))
    }
    console.log('Restore matches the frozen authoritative snapshot, including credentials and sync state.')
  }
} finally {
  await db.end({ timeout: 5 })
}
