import { readFile, mkdir, writeFile } from 'node:fs/promises'

const packageEntry = new URL(import.meta.resolve('@serenity-kit/opaque'))
const source = await readFile(new URL('../esm/index.js', packageEntry), 'utf8')
const wasm = source.match(/function wasmData\(imports\)\{return _loadWasmModule\(0, null, '([A-Za-z0-9+/=]+)'/)
const loaderEnd = source.indexOf('/* @ts-self-types=')
const initializer = 'module_or_path: wasmData()'
if (!wasm || loaderEnd < 0 || !source.includes(initializer)) {
  throw new Error('Unsupported OPAQUE build format. Review the Worker WASM adapter.')
}
const output = new URL('../.worker-generated/', import.meta.url)
await mkdir(output, { recursive: true })
await writeFile(new URL('opaque.wasm', output), Buffer.from(wasm[1], 'base64'))
await writeFile(new URL('opaque.js', output), (
  "import compiledWasm from './opaque.wasm';\n" + source.slice(loaderEnd).replace(initializer, 'module_or_path: compiledWasm')
))
