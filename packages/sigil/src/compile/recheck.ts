import type { LockFile } from './lockfile.js'
import { type FetchLike, openRegistry, type RegistryHandle } from './source.js'

/** What a registry says today about something installed from it earlier. */
export type RegistryState =
  | { state: 'current' }
  | { state: 'revoked'; reason?: string }
  /** The registry holds other content for this id now. */
  | { state: 'outdated'; version: string; digest: string }
  | { state: 'unlisted' }
  | { state: 'unchecked'; reason: string }

/**
 * Looks up every capability installed from a registry in that same registry. `sigil add` can only
 * refuse what is already revoked; this is how an existing install finds out. Local paths have no
 * registry to ask, so they are left out of the result.
 */
export async function recheck(
  lock: LockFile,
  root: string,
  fetchFn: FetchLike,
): Promise<Map<string, RegistryState>> {
  const handles = new Map<string, Promise<RegistryHandle | { reason: string }>>()
  const open = (label: string) => {
    let handle = handles.get(label)
    if (!handle) {
      // Any failure, not only a SourceError: a dropped connection must not stop a local listing.
      handle = openRegistry(label, root, fetchFn).catch((e: unknown) => ({
        reason: e instanceof Error ? e.message : String(e),
      }))
      handles.set(label, handle)
    }
    return handle
  }
  const out = new Map<string, RegistryState>()
  await Promise.all(
    Object.entries(lock.capabilities).map(async ([id, { source, digest }]) => {
      if (source.kind !== 'registry') return
      const handle = await open(source.registry)
      out.set(
        id,
        'reason' in handle
          ? { state: 'unchecked', reason: handle.reason }
          : compare(handle, id, digest),
      )
    }),
  )
  return out
}

function compare({ registry }: RegistryHandle, id: string, digest: string): RegistryState {
  const entry = registry.capabilities.find((c) => c.manifest.id === id)
  if (!entry) return { state: 'unlisted' }
  // Before the digest, like `levelOf` and `sigil add`: a revocation covers the id, so other content
  // in the registry never clears an older install.
  if (entry.level === 'revoked') {
    const reason = entry.evidence?.revoked?.reason
    return { state: 'revoked', ...(reason ? { reason } : {}) }
  }
  if (entry.digest !== digest)
    return { state: 'outdated', version: entry.manifest.version, digest: entry.digest }
  return { state: 'current' }
}
