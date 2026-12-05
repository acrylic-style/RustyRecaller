type Fields = Record<string, string | number | boolean | undefined>

export function log(level: 'info' | 'warn' | 'error', event: string, fields: Fields = {}) {
  console[level](JSON.stringify({ level, event, ...fields }))
}
