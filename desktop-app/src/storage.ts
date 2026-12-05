import { invoke } from '@tauri-apps/api/core'
import type { Change, Operation, SyncStore } from './sync.ts'

export interface StoredSession {
  server: string
  handle: string
  deviceId: string
  token: string
  historyKey: string
  secretKey: string
}

export const storage = {
  restore: () => invoke<StoredSession | null>('restore_session'),
  save: (session: StoredSession) => invoke<void>('save_session', { session }),
  logout: () => invoke<void>('logout'),
  enqueue: (operation: Operation) => invoke<void>('enqueue', { operation }),
  events: () => invoke<Extract<Change, { kind: 'add' }>[]>('history_events'),
  pending: (limit: number) => invoke<Operation[]>('pending', { limit }),
  acknowledge: (operationIds: string[]) => invoke<void>('acknowledge', { operationIds }),
  cursor: () => invoke<string | null>('cursor'),
  apply: (page: Parameters<SyncStore['apply']>[0]) => invoke<void>('apply_page', { page }),
}
