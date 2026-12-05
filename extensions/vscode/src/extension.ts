import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { relative } from 'node:path'
import * as vscode from 'vscode'

const consent = 'rustyrecaller.workspaceConsent'

export function activate(context: vscode.ExtensionContext) {
  const username = process.env.USERNAME
  if (process.platform !== 'win32' || !username) return
  const pipeName = '\\\\.\\pipe\\RustyRecaller-IDE-v1-' + Buffer.from(username).toString('hex')
  const sourceId = randomUUID()
  let sending = false
  let pending = false
  let pendingPath: string | undefined
  let stopped = false

  function publish(relativePath?: string) {
    if (stopped) return
    if (sending) {
      pending = true
      pendingPath = relativePath ?? pendingPath
      return
    }
    const enabled = vscode.workspace.isTrusted && context.workspaceState.get<boolean>(consent)
    const folders = enabled ? (vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath) : []
    const message = JSON.stringify({ sourceId, folders, relativePath: enabled ? relativePath : undefined }) + '\n'
    if (Buffer.byteLength(message) > 65536) return

    sending = true
    const pipe = createConnection(pipeName)
    pipe.setTimeout(2_500)
    pipe.once('connect', () => pipe.write(message))
    pipe.once('data', () => pipe.destroy())
    pipe.once('timeout', () => pipe.destroy())
    pipe.once('error', () => pipe.destroy())
    pipe.once('close', () => {
      sending = false
      if (pending) {
        const path = pendingPath
        pending = false
        pendingPath = undefined
        publish(path)
      }
    })
  }

  function record(editor: vscode.TextEditor | undefined) {
    if (!editor) return
    const uri = editor.document.uri
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (uri.scheme !== 'file' || !folder || folder.uri.scheme !== 'file') return
    const relativePath = relative(folder.uri.fsPath, uri.fsPath).replaceAll('\\', '/')
    if (!relativePath || relativePath.split('/').includes('..') || relativePath.includes(':')) return
    publish(relativePath)
  }

  const timer = setInterval(() => publish(), 5000)
  context.subscriptions.push(
    { dispose: () => { stopped = true; clearInterval(timer) } },
    vscode.workspace.onDidChangeWorkspaceFolders(() => { pendingPath = undefined; publish() }),
    vscode.window.onDidChangeActiveTextEditor(record),
    vscode.commands.registerCommand('rustyrecaller.enable', async () => {
      if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return
      await context.workspaceState.update(consent, true)
      publish()
      record(vscode.window.activeTextEditor)
    }),
    vscode.commands.registerCommand('rustyrecaller.disable', async () => {
      await context.workspaceState.update(consent, false)
      pendingPath = undefined
      publish()
    }),
  )
  publish()
  record(vscode.window.activeTextEditor)
}
