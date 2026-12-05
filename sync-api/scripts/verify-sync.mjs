import assert from 'node:assert/strict'
import { createSyncClient } from '../../desktop-app/src/sync.ts'
import { authClient } from '../../desktop-app/src/auth.ts'
import { decryptEvent, encryptEvent, generateSecretKey, importHistoryKey } from '../../desktop-app/src/crypto.ts'

const server = process.env.SYNC_TEST_URL
if (!server) throw new Error('Set SYNC_TEST_URL to an isolated test server.')
const client = authClient(server)
const endpoint = new URL('v1/sync/changes', server.replace(/\/?$/, '/'))
const handle = 'test_' + crypto.randomUUID().replaceAll('-', '').slice(0, 24)
const password = generateSecretKey()
const secretKey = generateSecretKey()
const auth = token => ({ authorization: 'Bearer ' + token })
const post = (token, ...changes) => fetch(endpoint, {
  method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
  body: JSON.stringify({ changes }),
})
const get = async (token, cursor) => {
  const url = new URL(endpoint)
  if (cursor) url.searchParams.set('cursor', cursor)
  const response = await fetch(url, { headers: auth(token) })
  if (!response.ok) throw new Error(`Sync download failed (HTTP ${response.status}): ${await response.text()}`)
  return response.json()
}

await client.register(handle, password, secretKey)
const first = await client.login(handle, password, secretKey)
try {
  const second = await client.login(handle, password, secretKey)
  await assert.rejects(client.login(handle, password, generateSecretKey()))
  const eventId = crypto.randomUUID()
  const event = { schemaVersion: 1, eventId, type: 'ide.file_activated', occurredAt: '2026-12-05T08:00:00Z', payload: { relativePath: 'src/main.rs' } }
  const firstKey = await importHistoryKey(first.rawHistoryKey)
  const secondKey = await importHistoryKey(second.rawHistoryKey)
  const operation = { kind: 'add', eventId, operationId: crypto.randomUUID(), ciphertext: await encryptEvent(firstKey, eventId, event) }
  assert.equal((await post(first.token, operation)).status, 200)
  assert.equal((await post(first.token, operation)).status, 200)
  const initial = await get(second.token)
  assert.equal(initial.changes.length, 1)
  assert.deepEqual(await decryptEvent(secondKey, eventId, initial.changes[0].ciphertext), event)
  const another = { ...operation, eventId: crypto.randomUUID(), operationId: crypto.randomUUID() }
  assert.equal((await post(first.token, another, { ...operation, ciphertext: 'conflict' })).status, 409)
  assert.deepEqual((await get(second.token, initial.nextCursor)).changes, [])
  assert.equal((await post(first.token, { kind: 'delete', eventId, operationId: crypto.randomUUID() })).status, 200)
  assert.equal((await post(first.token, { ...operation, operationId: crypto.randomUUID() })).status, 409)
  const deleted = await get(second.token, initial.nextCursor)
  assert.deepEqual(deleted.changes, [{ kind: 'delete', eventId }])

  const oversized = 'a'.repeat(950_000)
  let queue = Array.from({ length: 5 }, () => ({
    kind: 'add', eventId: crypto.randomUUID(), operationId: crypto.randomUUID(), ciphertext: oversized,
  }))
  let cursor = deleted.nextCursor
  let disconnected = true
  const bodies = []
  const reconnecting = createSyncClient(server, first.token, {
    pending: async limit => queue.slice(0, limit),
    acknowledge: async ids => { queue = queue.filter(record => !ids.includes(record.operationId)) },
    cursor: async () => cursor,
    apply: async page => { cursor = page.nextCursor },
  }, async (url, options) => {
    const response = await fetch(url, options)
    if (options.method === 'POST') {
      bodies.push(options.body)
      if (disconnected) {
        disconnected = false
        assert.equal(response.status, 200)
        await response.arrayBuffer()
        throw new Error('Connection dropped after server commit.')
      }
    }
    return response
  })
  await assert.rejects(reconnecting.sync(), /Connection dropped/)
  assert.equal(queue.length, 5)
  await reconnecting.sync()
  assert.equal(queue.length, 0)
  assert.equal(bodies.length, 6)
  assert.equal(bodies[0], bodies[1])
  const full = await get(second.token, deleted.nextCursor)
  assert.equal(full.changes.length, 4)
  assert.equal(full.hasMore, true)
  const last = await get(second.token, full.nextCursor)
  assert.equal(last.changes.length, 1)
  assert.equal(last.hasMore, false)

  await client.revokeDevice(first.token, second.deviceId)
  assert.equal((await fetch(endpoint, { headers: auth(second.token) })).status, 401)
} finally {
  await client.deleteAccount(first.token, password, secretKey)
}
assert.equal((await fetch(endpoint, { headers: auth(first.token) })).status, 401)
console.log('Encrypted sync, retry, rollback, deletion, pagination, and revocation passed.')
