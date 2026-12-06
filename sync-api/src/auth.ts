import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import * as opaque from '@serenity-kit/opaque'
import type { Sql } from 'postgres'
import { z } from 'zod'
import { deviceAuth, digest } from './device-auth.ts'

import type { DeviceEnv } from './device-auth.ts'

const handle = z.string().regex(/^[a-z0-9_]{1,32}$/)
const encoded = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_+/-]+={0,2}$/)
const registrationStart = z.object({ handle, registrationRequest: encoded })
const registrationFinish = z.object({ handle, registrationRecord: encoded, wrappedKey: encoded })
const loginStart = z.object({ handle, startLoginRequest: encoded })
const loginFinish = z.object({ challengeId: z.uuid(), finishLoginRequest: encoded })

export function authRoutes(db: Sql, serverSetup: string, backupRetentionDays: number | null = null) {
  const app = new Hono<DeviceEnv>()
  const authenticate = deviceAuth(db)
  app.use('*', bodyLimit({ maxSize: 8192 }))
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await opaque.ready
    await next()
  })

  function validRecord(userIdentifier: string, registrationRecord: string) {
    try {
      const { startLoginRequest } = opaque.client.startLogin({ password: 'registration record validation' })
      opaque.server.startLogin({ serverSetup, userIdentifier, registrationRecord, startLoginRequest })
      return true
    } catch {
      return false
    }
  }

  function verifyChallenge(state: string, finishLoginRequest: string) {
    try {
      opaque.server.finishLogin({ serverLoginState: state, finishLoginRequest })
      return true
    } catch {
      return false
    }
  }

  app.post('/register/start', async c => {
    const input = registrationStart.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    try {
      return c.json(opaque.server.createRegistrationResponse({
        serverSetup,
        userIdentifier: input.data.handle,
        registrationRequest: input.data.registrationRequest,
      }))
    } catch {
      return c.json({ error: 'invalid_registration_request' }, 400)
    }
  })

  app.post('/register/finish', async c => {
    const input = registrationFinish.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    const { handle, registrationRecord, wrappedKey } = input.data
    if (!validRecord(handle, registrationRecord)) {
      return c.json({ error: 'invalid_registration_record' }, 400)
    }
    const [account] = await db`
      INSERT INTO accounts (handle, auth_record, wrapped_key)
      VALUES (${handle}, ${registrationRecord}, ${wrappedKey})
      ON CONFLICT (handle) DO NOTHING RETURNING id
    `
    if (!account) return c.json({ error: 'handle_unavailable' }, 409)
    return c.json({ registered: true }, 201)
  })

  app.post('/login/start', async c => {
    const input = loginStart.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    const [account] = await db`SELECT id, auth_record FROM accounts WHERE handle = ${input.data.handle}`
    let challenge
    try {
      challenge = opaque.server.startLogin({
        serverSetup,
        userIdentifier: input.data.handle,
        registrationRecord: account?.auth_record ?? null,
        startLoginRequest: input.data.startLoginRequest,
      })
    } catch {
      return c.json({ error: 'invalid_login_request' }, 400)
    }
    const [{ id }] = await db`
      INSERT INTO login_challenges (account_id, auth_record, state)
      VALUES (${account?.id ?? null}, ${account?.auth_record ?? null}, ${challenge.serverLoginState}) RETURNING id
    `
    return c.json({ challengeId: id, loginResponse: challenge.loginResponse })
  })

  app.post('/login/finish', async c => {
    const input = loginFinish.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    const [challenge] = await db`
      DELETE FROM login_challenges WHERE id = ${input.data.challengeId} AND purpose = 'login'
      RETURNING account_id, auth_record, state, expires_at > now() AS valid
    `
    if (!challenge?.valid || !challenge.account_id || !verifyChallenge(challenge.state, input.data.finishLoginRequest)) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
    const tokenHash = await digest(token)
    const session = await db.begin(async tx => {
      const [account] = await tx`
        SELECT wrapped_key FROM accounts WHERE id = ${challenge.account_id}
          AND auth_record = ${challenge.auth_record} FOR UPDATE
      `
      if (!account) return null
      const [{ id }] = await tx`
        INSERT INTO devices (account_id, token_hash) VALUES (${challenge.account_id}, ${tokenHash}) RETURNING id
      `
      return { deviceId: id, token, wrappedKey: account.wrapped_key }
    })
    if (!session) return c.json({ error: 'unauthorized' }, 401)
    return c.json(session)
  })

  app.get('/deletion-policy', authenticate, c => c.json({ backupRetentionDays }))

  app.get('/devices', authenticate, async c => {
    const devices = await db`
      SELECT id, created_at AS "createdAt", encrypted_label AS "encryptedLabel", (token_hash = ${c.get('tokenHash')}) AS current
      FROM devices WHERE account_id = ${c.get('account')} AND revoked_at IS NULL
      ORDER BY created_at DESC, id
    `
    return c.json({ devices })
  })

  app.post('/devices/current/label', authenticate, async c => {
    const input = z.object({ encryptedLabel: encoded }).safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_device_label' }, 400)
    const rows = await db`
      UPDATE devices SET encrypted_label = ${input.data.encryptedLabel}
      WHERE account_id = ${c.get('account')} AND token_hash = ${c.get('tokenHash')} AND revoked_at IS NULL
      RETURNING id
    `
    return rows.length ? c.json({ ok: true }) : c.json({ error: 'unauthorized' }, 401)
  })

  app.post('/devices/:id/revoke', authenticate, async c => {
    const id = z.uuid().safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'invalid_device' }, 400)
    const found = await db.begin(async tx => {
      const [account] = await tx`SELECT id FROM accounts WHERE id = ${c.get('account')} FOR UPDATE`
      if (!account) return false
      const [current] = await tx`
        SELECT id FROM devices WHERE account_id = ${account.id}
          AND token_hash = ${c.get('tokenHash')} AND revoked_at IS NULL
      `
      if (!current) return false
      const [device] = await tx`
        UPDATE devices SET revoked_at = COALESCE(revoked_at, now())
        WHERE account_id = ${account.id} AND id = ${id.data} RETURNING id
      `
      return Boolean(device)
    })
    return found ? c.json({ revoked: true }) : c.json({ error: 'device_not_found' }, 404)
  })

  const purpose = z.enum(['change_password', 'delete_account'])
  app.post('/reauth/start', authenticate, async c => {
    const input = z.object({ purpose, startLoginRequest: encoded }).safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    const [account] = await db`SELECT handle, auth_record FROM accounts WHERE id = ${c.get('account')}`
    if (!account) return c.json({ error: 'unauthorized' }, 401)
    let challenge
    try {
      challenge = opaque.server.startLogin({
        serverSetup, userIdentifier: account.handle, registrationRecord: account.auth_record,
        startLoginRequest: input.data.startLoginRequest,
      })
    } catch {
      return c.json({ error: 'invalid_login_request' }, 400)
    }
    const [{ id }] = await db`
      INSERT INTO login_challenges (account_id, auth_record, state, purpose, device_token_hash)
      VALUES (${c.get('account')}, ${account.auth_record}, ${challenge.serverLoginState},
        ${input.data.purpose}, ${c.get('tokenHash')}) RETURNING id
    `
    return c.json({ challengeId: id, loginResponse: challenge.loginResponse })
  })

  const change = loginFinish.extend({
    purpose: z.literal('change_password'), registrationRecord: encoded, wrappedKey: encoded,
  })
  const remove = loginFinish.extend({ purpose: z.literal('delete_account') })

  app.post('/reauth/finish', authenticate, async c => {
    const input = z.discriminatedUnion('purpose', [change, remove]).safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_request' }, 400)
    const proof = input.data
    const [challenge] = await db`
      DELETE FROM login_challenges WHERE id = ${proof.challengeId} AND purpose = ${proof.purpose}
        AND account_id = ${c.get('account')} AND device_token_hash = ${c.get('tokenHash')}
      RETURNING auth_record, state, expires_at > now() AS valid
    `
    if (!challenge?.valid || !verifyChallenge(challenge.state, proof.finishLoginRequest)) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    const result = await db.begin(async tx => {
      const [account] = await tx`
        SELECT id, handle FROM accounts WHERE id = ${c.get('account')}
          AND auth_record = ${challenge.auth_record} FOR UPDATE
      `
      if (!account) return 'unauthorized'
      const [device] = await tx`
        SELECT id FROM devices WHERE account_id = ${account.id}
          AND token_hash = ${c.get('tokenHash')} AND revoked_at IS NULL
      `
      if (!device) return 'unauthorized'
      if (proof.purpose === 'delete_account') {
        await tx`DELETE FROM accounts WHERE id = ${account.id}`
      } else {
        if (!validRecord(account.handle, proof.registrationRecord)) return 'invalid_registration_record'
        await tx`
          UPDATE accounts SET auth_record = ${proof.registrationRecord}, wrapped_key = ${proof.wrappedKey}
          WHERE id = ${account.id}
        `
      }
      return 'ok'
    })
    if (result === 'unauthorized') return c.json({ error: result }, 401)
    if (result !== 'ok') return c.json({ error: result }, 400)
    return c.json({ ok: true })
  })

  return app
}
