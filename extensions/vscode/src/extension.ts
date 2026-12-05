import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { basename, dirname, posix, relative } from 'node:path'
import * as vscode from 'vscode'

const consent = 'rustyrecaller.workspaceConsent'

type FileTracking = {
  relativePath: string
  workspace?: string
  workTarget?: string
  repository?: string
  branch?: string
  detachedHead?: boolean
}

type RepositoryContext = Pick<FileTracking, 'repository' | 'branch' | 'detachedHead'>

function git(cwd: string, args: string[]) {
  return new Promise<{ text: string; exitCode: number | string | undefined }>(resolve => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 1000, maxBuffer: 16 * 1024 }, (error, stdout) => {
      resolve({ text: error ? '' : stdout.trimEnd(), exitCode: error ? error.code : 0 })
    })
  })
}

async function gitContext(file: string): Promise<RepositoryContext> {
  const cwd = dirname(file)
  const [root, head] = await Promise.all([
    git(cwd, ['rev-parse', '--show-toplevel']),
    git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ])
  if (!root.text) return {}
  return {
    repository: basename(root.text),
    branch: head.text || undefined,
    detachedHead: head.exitCode === 1 || undefined,
  }
}

export function activate(context: vscode.ExtensionContext) {
  const username = process.env.USERNAME
  if (process.platform !== 'win32' || !username) return
  const pipeName = '\\\\.\\pipe\\RustyRecaller-IDE-v1-' + Buffer.from(username).toString('hex')
  const sourceId = randomUUID()
  let sending = false
  let supportsRepositoryIntervals = false
  let pending = false
  let pendingFile: FileTracking | undefined
  let recordGeneration = 0
  let stopped = false
  let observing = false
  let activeRepository: RepositoryContext | undefined
  const trackingStatus = vscode.window.createStatusBarItem('rustyrecaller.tracking', vscode.StatusBarAlignment.Right, 10)
  trackingStatus.name = 'RustyRecaller Tracking'

  function isRemoteSsh(uri: vscode.Uri) {
    return vscode.env.remoteName === 'ssh-remote'
      && uri.scheme === 'vscode-remote'
      && uri.authority.startsWith('ssh-remote+')
      && uri.authority.length > 'ssh-remote+'.length
  }

  function canTrackWorkspace() {
    return vscode.workspace.isTrusted
      && (vscode.workspace.workspaceFolders?.some(({ uri }) => uri.scheme === 'file' || isRemoteSsh(uri)) ?? false)
  }

  function trackingEnabled() {
    return canTrackWorkspace() && context.workspaceState.get<boolean>(consent) === true
  }

  function updateTrackingStatus() {
    const enabled = trackingEnabled()
    const label = 'RustyRecaller: Workspace tracking ' + (enabled ? 'enabled' : 'disabled')
    trackingStatus.text = enabled ? '$(history)' : '$(circle-slash)'
    const action = enabled ? 'Disable tracking' : canTrackWorkspace() ? 'Enable tracking' : undefined
    trackingStatus.command = action ? (enabled ? 'rustyrecaller.disable' : 'rustyrecaller.enable') : undefined
    trackingStatus.tooltip = action ? label + '\nClick to ' + action.toLowerCase() : label
    trackingStatus.accessibilityInformation = { label }
  }

  function publish(file?: typeof pendingFile) {
    if (stopped) return
    if (sending) {
      pending = true
      pendingFile = file ?? pendingFile
      return
    }
    const enabled = trackingEnabled()
    const folders = enabled && !vscode.env.remoteName ? (vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath) : []
    const focused = enabled && !vscode.env.remoteName && vscode.window.state.focused
    const message = JSON.stringify({
      sourceId, folders,
      ...(supportsRepositoryIntervals ? { focused, activeRepository: focused ? activeRepository : undefined } : {}),
      ...(enabled ? file : undefined),
    }) + '\n'
    if (Buffer.byteLength(message) > 65536) return

    sending = true
    const pipe = createConnection(pipeName)
    pipe.setTimeout(2_500)
    pipe.once('connect', () => pipe.write(message))
    pipe.once('data', data => {
      const supported = data.toString() === 'repository-interval\n'
      if (supported !== supportsRepositoryIntervals) {
        if (!supported) pendingFile ??= file
        supportsRepositoryIntervals = supported
        pending = true
      }
      pipe.destroy()
    })
    pipe.once('timeout', () => pipe.destroy())
    pipe.once('error', () => pipe.destroy())
    pipe.once('close', () => {
      sending = false
      if (pending) {
        const file = pendingFile
        pending = false
        pendingFile = undefined
        publish(file)
      }
    })
  }

  async function record(editor: vscode.TextEditor | undefined, fileEvent = true) {
    if (!fileEvent && observing) return
    if (fileEvent) activeRepository = undefined
    observing = true
    const generation = ++recordGeneration
    try {
      const file = await describeEditor(editor)
      if (generation !== recordGeneration) return
      activeRepository = file?.repository
        ? { repository: file.repository, branch: file.branch, detachedHead: file.detachedHead }
        : undefined
      publish(fileEvent ? file : undefined)
    } finally {
      if (generation === recordGeneration) observing = false
    }
  }

  async function describeEditor(editor: vscode.TextEditor | undefined): Promise<FileTracking | undefined> {
    if (!editor || !trackingEnabled()) return
    const uri = editor.document.uri
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (!folder || folder.uri.scheme !== uri.scheme || folder.uri.authority !== uri.authority) return
    const remote = isRemoteSsh(uri)
    if (!remote && uri.scheme !== 'file') return
    const relativePath = remote
      ? posix.relative(folder.uri.path, uri.path)
      : relative(folder.uri.fsPath, uri.fsPath).replaceAll('\\', '/')
    if (!relativePath || relativePath.split('/').includes('..') || /[:\\\0]/.test(relativePath)) return
    const folderName = folder.name?.trim() || (remote ? posix.basename(folder.uri.path) : basename(folder.uri.fsPath))
    const workTarget = remote ? uri.authority.slice('ssh-remote+'.length) : 'Local'
    const metadata = remote ? {} : await gitContext(uri.fsPath)
    return { relativePath, workspace: folderName || undefined, workTarget, ...metadata }
  }

  const timer = setInterval(() => {
    if (trackingEnabled() && !vscode.env.remoteName && vscode.window.state.focused) {
      void record(vscode.window.activeTextEditor, false)
    } else publish()
  }, 5000)
  context.subscriptions.push(
    trackingStatus,
    { dispose: () => { stopped = true; clearInterval(timer) } },
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      pendingFile = undefined
      updateTrackingStatus()
      void record(vscode.window.activeTextEditor)
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(updateTrackingStatus),
    vscode.window.onDidChangeActiveTextEditor(editor => { void record(editor) }),
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused && !vscode.env.remoteName) void record(vscode.window.activeTextEditor, false)
      else publish()
    }),
    vscode.commands.registerCommand('rustyrecaller.enable', async () => {
      if (!canTrackWorkspace()) return
      await context.workspaceState.update(consent, true)
      updateTrackingStatus()
      publish()
      record(vscode.window.activeTextEditor)
    }),
    vscode.commands.registerCommand('rustyrecaller.disable', async () => {
      recordGeneration++
      observing = false
      activeRepository = undefined
      await context.workspaceState.update(consent, false)
      updateTrackingStatus()
      pendingFile = undefined
      publish()
    }),
  )
  updateTrackingStatus()
  trackingStatus.show()
  publish()
  record(vscode.window.activeTextEditor)
}
