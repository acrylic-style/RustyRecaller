import { createConnection } from 'node:net'
import { relative } from 'node:path'
import * as vscode from 'vscode'

const consent = 'rustyrecaller.workspaceConsent'

export function activate(context: vscode.ExtensionContext) {
  function record(editor: vscode.TextEditor | undefined) {
    if (process.platform !== 'win32' || !process.env.USERNAME || !vscode.workspace.isTrusted
      || !context.workspaceState.get<boolean>(consent) || !editor) return
    const uri = editor.document.uri
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (uri.scheme !== 'file' || !folder || folder.uri.scheme !== 'file') return
    const relativePath = relative(folder.uri.fsPath, uri.fsPath).replaceAll('\\', '/')
    if (!relativePath || relativePath.split('/').includes('..') || relativePath.includes(':')) return
    const suffix = Buffer.from(process.env.USERNAME).toString('hex')
    const pipe = createConnection('\\\\.\\pipe\\RustyRecaller-IDE-v1-' + suffix)
    pipe.setTimeout(2_500)
    pipe.once('connect', () => pipe.write(JSON.stringify({ relativePath }) + '\n'))
    pipe.once('data', () => pipe.end())
    pipe.once('timeout', () => pipe.destroy())
    pipe.once('error', () => pipe.destroy())
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(record),
    vscode.commands.registerCommand('rustyrecaller.enable', async () => {
      if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return
      await context.workspaceState.update(consent, true)
      record(vscode.window.activeTextEditor)
    }),
    vscode.commands.registerCommand('rustyrecaller.disable', async () => {
      await context.workspaceState.update(consent, false)
    }),
  )
  record(vscode.window.activeTextEditor)
}
