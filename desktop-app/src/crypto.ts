const utf8 = new TextEncoder()

export function encodeBytes(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function decodeBytes(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
}

export function generateSecretKey() {
  return encodeBytes(crypto.getRandomValues(new Uint8Array(32)))
}

export async function authenticationInput(secretKey: string, password: string) {
  const secret = decodeBytes(secretKey)
  if (secret.length !== 32 || encodeBytes(secret) !== secretKey || password.length === 0) {
    throw new Error('Enter a valid Secret Key and password.')
  }
  try {
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const input = await crypto.subtle.sign('HMAC', key, utf8.encode('RustyRecaller/OPAQUE/v1\0' + password))
    return encodeBytes(new Uint8Array(input))
  } finally {
    secret.fill(0)
  }
}

export async function importHistoryKey(raw: Uint8Array<ArrayBuffer>) {
  if (raw.length !== 32) throw new Error('Invalid history key.')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function deriveWrappingKey(exportKey: string) {
  const bytes = decodeBytes(exportKey)
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey'])
    return crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256',
      salt: utf8.encode('RustyRecaller/v1'),
      info: utf8.encode('history-key wrapping'),
    }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  } finally {
    bytes.fill(0)
  }
}

async function seal(key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>, context: string) {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: utf8.encode(context) }, key, plaintext,
  )
  const output = new Uint8Array(13 + encrypted.byteLength)
  output[0] = 1
  output.set(nonce, 1)
  output.set(new Uint8Array(encrypted), 13)
  return encodeBytes(output)
}

async function open(key: CryptoKey, ciphertext: string, context: string) {
  const bytes = decodeBytes(ciphertext)
  if (bytes.length < 29 || bytes[0] !== 1) throw new Error('Unsupported encrypted data format.')
  return new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: bytes.subarray(1, 13), additionalData: utf8.encode(context),
  }, key, bytes.subarray(13)))
}

export async function wrapHistoryKey(exportKey: string, raw: Uint8Array<ArrayBuffer>) {
  return seal(await deriveWrappingKey(exportKey), raw, 'RustyRecaller/history-key/v1')
}

export async function unwrapHistoryKey(exportKey: string, ciphertext: string) {
  return open(await deriveWrappingKey(exportKey), ciphertext, 'RustyRecaller/history-key/v1')
}

export function encryptEvent(key: CryptoKey, eventId: string, event: unknown) {
  return seal(key, utf8.encode(JSON.stringify(event)), 'RustyRecaller/event/v1/' + eventId)
}

export async function decryptEvent(key: CryptoKey, eventId: string, ciphertext: string): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    await open(key, ciphertext, 'RustyRecaller/event/v1/' + eventId),
  ))
}

export function encryptCollectionSettings(key: CryptoKey, settings: unknown) {
  return seal(key, utf8.encode(JSON.stringify(settings)), 'RustyRecaller/collection-settings/v1')
}

export async function decryptCollectionSettings(key: CryptoKey, ciphertext: string): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    await open(key, ciphertext, 'RustyRecaller/collection-settings/v1'),
  ))
}

export function encryptSummary(key: CryptoKey, id: string, summary: unknown) {
  return seal(key, utf8.encode(JSON.stringify(summary)), 'RustyRecaller/summary/v1/' + id)
}

export async function decryptSummary(key: CryptoKey, id: string, ciphertext: string): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    await open(key, ciphertext, 'RustyRecaller/summary/v1/' + id),
  ))
}

export function encryptScreenshot(key: CryptoKey, id: string, screenshot: unknown) {
  return seal(key, utf8.encode(JSON.stringify(screenshot)), 'RustyRecaller/screenshot/v1/' + id)
}

export async function decryptScreenshot(key: CryptoKey, id: string, ciphertext: string): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    await open(key, ciphertext, 'RustyRecaller/screenshot/v1/' + id),
  ))
}

export function encryptDeviceLabel(key: CryptoKey, id: string, label: string) {
  return seal(key, utf8.encode(label), 'RustyRecaller/device-label/v1/' + id)
}

export async function decryptDeviceLabel(key: CryptoKey, id: string, ciphertext: string) {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    await open(key, ciphertext, 'RustyRecaller/device-label/v1/' + id),
  )
}
