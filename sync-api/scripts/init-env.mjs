import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { ready, server } from '@serenity-kit/opaque'

const root = new URL('../../', import.meta.url)
const template = await readFile(new URL('.env.example', root), 'utf8')
await ready
const values = {
  POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
  CURSOR_SECRET: randomBytes(32).toString('hex'),
  OPAQUE_SERVER_SETUP: server.createSetup(),
}
const contents = template.replace(/^(POSTGRES_PASSWORD|CURSOR_SECRET|OPAQUE_SERVER_SETUP)=$/gm,
  (_, name) => name + '=' + values[name])

try {
  await writeFile(new URL('.env', root), contents, { flag: 'wx', mode: 0o600 })
  console.log('Created .env. Start development with docker compose -f compose.dev.yaml up --build -d --wait')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.error('.env already exists. Keep your existing secrets and fill in any missing values using .env.example.')
  process.exitCode = 1
}
