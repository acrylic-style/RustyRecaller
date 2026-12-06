import { parseServerUrl } from './auth.ts'

export type Change =
  | { kind: 'add'; eventId: string; ciphertext: string }
  | { kind: 'delete' | 'expire'; eventId: string }

export type Operation = (Extract<Change, { kind: 'add' }> | { kind: 'delete'; eventId: string }) & {
  operationId: string
}

type Page = { changes: Change[]; nextCursor: string; hasMore: boolean }
type Transport = (url: string, init: RequestInit) => Promise<Response>

export interface SyncStore {
  pending(limit: number): Promise<Operation[]>
  acknowledge(operationIds: string[]): Promise<void>
  cursor(): Promise<string | null>
  // Apply the changes and replace the cursor in one transaction.
  apply(page: Page): Promise<void>
}

const maxCount = 200
const maxBytes = 1024 * 1024
const encoder = new TextEncoder()

function uploadBatch(pending: Operation[]) {
  const selected: Operation[] = []
  const fragments: string[] = []
  let bytes = encoder.encode('{"changes":[]}').length
  for (const operation of pending.slice(0, maxCount)) {
    const fragment = JSON.stringify(operation)
    const size = encoder.encode(fragment).length + (selected.length ? 1 : 0)
    if (bytes + size > maxBytes) break
    selected.push(operation)
    fragments.push(fragment)
    bytes += size
  }
  if (!selected.length) throw new Error('A queued change exceeds the sync upload limit.')
  return { selected, body: '{"changes":[' + fragments.join(',') + ']}' }
}

function parsePage(value: unknown): Page {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid sync response.')
  const { changes, nextCursor, hasMore } = value as Record<string, unknown>
  if (typeof nextCursor !== 'string' || !nextCursor || typeof hasMore !== 'boolean' || !Array.isArray(changes)
    || changes.length > maxCount || (hasMore && changes.length === 0)) {
    throw new Error('Invalid sync response.')
  }
  for (const change of changes) {
    if (!change || typeof change.eventId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(change.eventId)
      || (change.kind === 'add'
        ? typeof change.ciphertext !== 'string' || !change.ciphertext
        : change.kind !== 'delete' && change.kind !== 'expire')) {
      throw new Error('Invalid sync change.')
    }
  }
  return { changes, nextCursor, hasMore }
}

function syncError(response: Response, message: string) {
  const id = response.headers.get('X-Request-Id')
  return new Error(id && /^[0-9a-f-]{36}$/i.test(id) ? `${message} (request ${id})` : message)
}

async function syncJson(response: Response, operation: 'upload' | 'download') {
  try {
    return await response.json()
  } catch {
    throw syncError(response, `Unable to read sync ${operation} response (HTTP ${response.status}).`)
  }
}

export async function uploadPendingChanges(
  address: string,
  token: string,
  store: Pick<SyncStore, 'pending' | 'acknowledge'>,
  request: Transport = fetch,
  signal?: AbortSignal,
) {
  const endpoint = parseServerUrl(address) + '/v1/sync/changes'
  const authorization = 'Bearer ' + token
  let uploaded = false
  for (;;) {
    signal?.throwIfAborted()
    const pending = await store.pending(maxCount)
    if (!pending.length) return uploaded
    const { selected, body } = uploadBatch(pending)
    const response = await request(endpoint, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      redirect: 'error', body, signal,
    })
    if (!response.ok) throw syncError(response, `Sync upload failed (HTTP ${response.status}, ${selected.length} operations).`)
    const result = await syncJson(response, 'upload')
    const expected = selected.map(operation => operation.operationId)
    if (!Array.isArray(result?.accepted) || result.accepted.length !== expected.length
      || !expected.every((id, index) => id === result.accepted[index])) {
      throw syncError(response, 'Invalid sync acknowledgment.')
    }
    await store.acknowledge(expected)
    uploaded = true
  }
}

export async function* readSyncPages(
  address: string, token: string, cursor: string | null, request: Transport, signal?: AbortSignal,
) {
  const endpoint = parseServerUrl(address) + '/v1/sync/changes'
  const headers = { authorization: 'Bearer ' + token }
  for (;;) {
    signal?.throwIfAborted()
    const query = new URLSearchParams({ limit: String(maxCount) })
    if (cursor !== null) query.set('cursor', cursor)
    const response = await request(endpoint + '?' + query, { headers, redirect: 'error', signal })
    if (!response.ok) throw syncError(response, `Sync download failed (HTTP ${response.status}).`)
    const page = parsePage(await syncJson(response, 'download'))
    if (page.hasMore && cursor === page.nextCursor) throw new Error('Sync cursor did not advance.')
    yield page
    if (!page.hasMore) return
    cursor = page.nextCursor
  }
}

export function createSyncClient(
  address: string,
  token: string,
  store: SyncStore,
  request: Transport = fetch,
) {
  let inFlight: Promise<void> | undefined

  async function download(signal?: AbortSignal) {
    for await (const page of readSyncPages(address, token, await store.cursor(), request, signal)) {
      await store.apply(page)
    }
  }

  async function run(signal?: AbortSignal) {
    signal?.throwIfAborted()
    // Learn about retired events before replaying queued changes.
    await download(signal)
    const uploaded = await uploadPendingChanges(address, token, store, request, signal)
    if (uploaded) await download(signal)
  }

  return {
    sync(signal?: AbortSignal) {
      inFlight ??= run(signal).finally(() => { inFlight = undefined })
      return inFlight
    },
  }
}
