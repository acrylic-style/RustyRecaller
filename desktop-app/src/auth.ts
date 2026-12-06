import * as opaque from '@serenity-kit/opaque'
import { authenticationInput, unwrapHistoryKey, wrapHistoryKey } from './crypto.ts'

export function parseServerUrl(value: string) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.search || url.hash || url.username || url.password) {
    throw new Error('Use an HTTPS server URL. HTTP is available only on localhost.')
  }
  return url.href.replace(/\/+$/, '')
}

type Transport = (url: string, init: RequestInit) => Promise<Response>

export function authClient(address: string, request: Transport = fetch) {
  const server = parseServerUrl(address)

  async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
    const response = await request(server + '/v1/auth/' + path, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`Authentication request failed (HTTP ${response.status}).`)
    return response.json()
  }

  async function registration(handle: string, password: string, secretKey: string) {
    await opaque.ready
    const input = await authenticationInput(secretKey, password)
    const { registrationRequest, clientRegistrationState } = opaque.client.startRegistration({ password: input })
    const { registrationResponse } = await post<{ registrationResponse: string }>('register/start', { handle, registrationRequest })
    return opaque.client.finishRegistration({ password: input, clientRegistrationState, registrationResponse })
  }

  async function prove(purpose: 'change_password' | 'delete_account', token: string, password: string, secretKey: string) {
    await opaque.ready
    const input = await authenticationInput(secretKey, password)
    const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password: input })
    const { challengeId, loginResponse } = await post<{ challengeId: string; loginResponse: string }>(
      'reauth/start', { purpose, startLoginRequest }, token,
    )
    const result = opaque.client.finishLogin({ password: input, clientLoginState, loginResponse })
    if (!result) throw new Error('Check your current password and Secret Key.')
    return { purpose, challengeId, finishLoginRequest: result.finishLoginRequest }
  }

  return {
    async register(handle: string, password: string, secretKey: string) {
      const { registrationRecord, exportKey } = await registration(handle, password, secretKey)
      const rawHistoryKey = crypto.getRandomValues(new Uint8Array(32))
      try {
        const wrappedKey = await wrapHistoryKey(exportKey, rawHistoryKey)
        await post('register/finish', { handle, registrationRecord, wrappedKey })
      } finally {
        rawHistoryKey.fill(0)
      }
    },

    async listDevices(token: string) {
      const response = await request(server + '/v1/auth/devices', {
        headers: { authorization: 'Bearer ' + token }, redirect: 'error',
      })
      if (!response.ok) throw new Error(`Device list failed (HTTP ${response.status}).`)
      return response.json() as Promise<{ devices: { id: string; createdAt: string; current: boolean; encryptedLabel?: string | null }[] }>
    },

    async setDeviceLabel(token: string, encryptedLabel: string) {
      await post('devices/current/label', { encryptedLabel }, token)
    },

    async revokeDevice(token: string, id: string) {
      await post('devices/' + encodeURIComponent(id) + '/revoke', {}, token)
    },

    async changePassword(handle: string, token: string, currentPassword: string, nextPassword: string, secretKey: string, historyKey: Uint8Array<ArrayBuffer>) {
      const { registrationRecord, exportKey } = await registration(handle, nextPassword, secretKey)
      const wrappedKey = await wrapHistoryKey(exportKey, historyKey)
      const proof = await prove('change_password', token, currentPassword, secretKey)
      await post('reauth/finish', { ...proof, registrationRecord, wrappedKey }, token)
    },

    async deleteAccount(token: string, password: string, secretKey: string) {
      const proof = await prove('delete_account', token, password, secretKey)
      await post('reauth/finish', proof, token)
    },

    async login(handle: string, password: string, secretKey: string) {
      await opaque.ready
      const input = await authenticationInput(secretKey, password)
      const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password: input })
      const { challengeId, loginResponse } = await post<{ challengeId: string; loginResponse: string }>(
        'login/start', { handle, startLoginRequest },
      )
      const result = opaque.client.finishLogin({ password: input, clientLoginState, loginResponse })
      if (!result) throw new Error('Check your handle, password and Secret Key.')
      const { deviceId, token, wrappedKey } = await post<{ deviceId: string; token: string; wrappedKey: string }>(
        'login/finish', { challengeId, finishLoginRequest: result.finishLoginRequest },
      )
      const rawHistoryKey = await unwrapHistoryKey(result.exportKey, wrappedKey)
      return { server, handle, deviceId, token, rawHistoryKey }
    },
  }
}
