export function gitHistoryDetails(payload: unknown, includePaths: boolean) {
  const data = payload as Record<string, unknown> | null
  const details: Record<string, string> = {}
  for (const key of ['repository', 'branch', 'previousBranch', 'commit', 'workspace', 'workTarget']) {
    const value = data?.[key]
    if (typeof value === 'string') details[key] = value.slice(0, 512)
  }
  if (data?.detachedHead === true) details.branch = 'Detached HEAD'
  if (includePaths && typeof data?.relativePath === 'string') details.relativePath = data.relativePath.slice(0, 512)
  const filePaths = includePaths && Array.isArray(data?.files)
    ? data.files.flatMap(file => typeof file?.relativePath === 'string' ? [file.relativePath.slice(0, 512)] : []).slice(0, 20)
    : []
  return { details, filePaths }
}
