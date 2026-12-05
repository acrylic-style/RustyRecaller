import type { MiddlewareHandler } from 'hono'
import type { Sql } from 'postgres'

export type DeviceEnv = { Variables: { account: string; tokenHash: string } }

const encoder = new TextEncoder()

export async function digest(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function deviceAuth(db: Sql): MiddlewareHandler<DeviceEnv> {
  return async (c, next) => {
    const token = /^Bearer ([0-9a-f]{64})$/.exec(c.req.header('Authorization') ?? '')?.[1]
    if (!token) return c.json({ error: 'unauthorized' }, 401)
    const tokenHash = await digest(token)
    const [device] = await db`SELECT account_id FROM devices WHERE token_hash = ${tokenHash} AND revoked_at IS NULL`
    if (!device) return c.json({ error: 'unauthorized' }, 401)
    c.set('account', device.account_id)
    c.set('tokenHash', tokenHash)
    await next()
  }
}
