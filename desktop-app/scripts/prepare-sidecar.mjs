import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const target = process.env.TAURI_ENV_TARGET_TRIPLE
  || execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim()
if (target.includes('-windows-')) {
  const output = execFileSync('cargo', [
    'build', '--locked', '--release', '--target', target, '-p', 'rusty-recaller-agent', '--message-format=json',
  ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const artifact = output.trim().split('\n').map(line => JSON.parse(line))
    .find(message => message.reason === 'compiler-artifact'
      && message.target.name === 'rusty-recaller-agent' && message.executable)
  if (!artifact) throw new Error('Cargo did not report an agent executable.')
  const directory = new URL('../src-tauri/binaries/', import.meta.url)
  mkdirSync(directory, { recursive: true })
  copyFileSync(artifact.executable, new URL(`rusty-recaller-agent-${target}.exe`, directory))
}
