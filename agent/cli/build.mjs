import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 26) {
  throw new Error('Build the standalone CLI on Linux with Node.js 26 or newer.')
}

const root = fileURLToPath(new URL('../../', import.meta.url))
const dist = join(root, 'dist')
await mkdir(dist, { recursive: true })
const temporary = await mkdtemp(join(dist, '.recall-'))
try {
  const main = join(temporary, 'recall.mjs')
  const output = join(temporary, 'rusty-recaller')
  await build({
    entryPoints: [join(root, 'agent/cli/recall.mjs')],
    outfile: main,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node26',
    mainFields: ['module', 'main'],
  })
  const config = join(temporary, 'sea.json')
  await writeFile(config, JSON.stringify({
    main, mainFormat: 'module', output,
    disableExperimentalSEAWarning: true,
    execArgvExtension: 'none',
  }))
  execFileSync(process.execPath, ['--build-sea', config], { stdio: 'inherit' })
  await rename(output, join(dist, `rusty-recaller-linux-${process.arch}`))
} finally {
  await rm(temporary, { recursive: true, force: true })
}
