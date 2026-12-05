import { invoke } from '@tauri-apps/api/core'

const pending = new Set<Promise<unknown>>()

export async function waitForRequests() {
  await Promise.allSettled(pending)
}

export async function apiRequest(url: string, init: RequestInit) {
  init.signal?.throwIfAborted()
  const request = invoke<{ status: number; body: string }>('api_request', {
    request: {
      url,
      method: init.method ?? 'GET',
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body ?? null,
    },
  })
  pending.add(request)
  try {
    const { status, body } = await request
    init.signal?.throwIfAborted()
    return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status })
  } finally {
    pending.delete(request)
  }
}
