import { invoke } from '@tauri-apps/api/core'

const pending = new Set<Promise<unknown>>()

export async function waitForRequests() {
  await Promise.allSettled(pending)
}

export async function apiRequest(url: string, init: RequestInit) {
  init.signal?.throwIfAborted()
  const requestId = crypto.randomUUID()
  const request = invoke<{ status: number; body: string; request_id: string }>('api_request', {
    request: {
      url,
      request_id: requestId,
      method: init.method ?? 'GET',
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body ?? null,
    },
  })
  pending.add(request)
  try {
    const { status, body, request_id } = await request
    init.signal?.throwIfAborted()
    return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers: { 'X-Request-Id': request_id || requestId } })
  } finally {
    pending.delete(request)
  }
}
