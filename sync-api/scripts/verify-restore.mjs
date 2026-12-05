import { readFile, writeFile } from 'node:fs/promises'
import postgres from 'postgres'

const [mode, manifestPath] = process.argv.slice(2)
if (!['capture', 'check'].includes(mode) || !manifestPath || !process.env.DATABASE_URL) {
  throw new Error('Usage: DATABASE_URL=... node scripts/verify-restore.mjs capture|check <manifest.json>')
}

const db = postgres(process.env.DATABASE_URL, { max: 1 })

async function snapshot() {
  return db.begin('isolation level repeatable read read only', async tx => {
    const accounts = await tx`SELECT id, sequence::text FROM accounts ORDER BY id`
    const devices = await tx`SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY id`
    const retired = await tx`
      SELECT account_id AS account, event_id AS event, kind
      FROM sync_events WHERE kind IN ('delete', 'expire')
      ORDER BY account_id, event_id
    `
    return { version: 1, accounts: [...accounts], devices: [...devices], retired: [...retired] }
  })
}

try {
  const actual = await snapshot()
  if (mode === 'capture') {
    await writeFile(manifestPath, JSON.stringify(actual) + '\n', { mode: 0o600, flag: 'wx' })
    console.log('Captured a restore manifest from the authoritative database.')
  } else {
    const expected = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (expected.version !== 1 || !Array.isArray(expected.accounts)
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
    console.log('Restore check passed for account deletion, device revocation, retired events and committed cursors.')
  }
} finally {
  await db.end({ timeout: 5 })
}
