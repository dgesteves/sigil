import pc from 'picocolors'
import { fetchOf, findProjectRoot } from '../../compile/context.js'
import { inspect } from '../../compile/install.js'
import { LOCKFILE, LockfileError, readLock } from '../../compile/lockfile.js'
import { type RegistryState, recheck } from '../../compile/recheck.js'
import { Workspace } from '../../compile/workspace.js'
import { type Command, fmt } from '../command.js'

const STATE = {
  ok: pc.green('ok'),
  modified: pc.yellow('modified'),
  missing: pc.red('missing'),
  preexisting: pc.dim('kept'),
}

export const list: Command = {
  name: 'list',
  summary: 'Show installed capabilities, any drift since install, and any revoked since',
  usage: 'sigil list [--json] [--offline]',
  options: { json: { type: 'boolean' }, offline: { type: 'boolean' } },
  async run({ values }, ctx) {
    const root = await findProjectRoot(ctx.cwd)
    const ws = new Workspace(root)
    let lock: Awaited<ReturnType<typeof readLock>>
    try {
      lock = await readLock(ws)
    } catch (e) {
      if (e instanceof LockfileError) {
        ctx.err(fmt.fail(e.message))
        return 1
      }
      throw e
    }
    const statuses = lock ? await inspect(ws, lock) : []
    const registry: Map<string, RegistryState> =
      lock && !values.offline ? await recheck(lock, root, fetchOf(ctx)) : new Map()
    const revoked = statuses.filter((s) => registry.get(s.id)?.state === 'revoked')
    const code = revoked.length ? 1 : 0
    if (values.json) {
      ctx.out(
        JSON.stringify(
          statuses.map((s) => ({
            id: s.id,
            version: s.entry.version,
            digest: s.entry.digest,
            agents: s.entry.agents,
            level: s.entry.level ?? null,
            uplift: s.entry.uplift ?? null,
            registry: registry.get(s.id) ?? null,
            drift: s.items.filter((i) => i.state === 'modified' || i.state === 'missing'),
          })),
          null,
          2,
        ),
      )
      return code
    }
    if (statuses.length === 0) {
      ctx.out(`Nothing installed${lock ? '' : ` (no ${LOCKFILE})`}.`)
      return 0
    }
    /** Why a registry could not be read, and the installs that leaves unchecked. */
    const unchecked = new Map<string, string[]>()
    for (const s of statuses) {
      const now = registry.get(s.id)
      const drift = s.items.filter((i) => i.state === 'modified' || i.state === 'missing')
      const head = `${pc.bold(`${s.id}@${s.entry.version}`)}  ${pc.dim(s.entry.digest.slice(0, 19))}  ${s.entry.agents.join(', ')}`
      const line = drift.length
        ? `${head}  ${pc.yellow(`${drift.length} changed since install`)}`
        : head
      const mark = now?.state === 'revoked' ? fmt.fail : drift.length ? fmt.warn : fmt.ok
      ctx.out(mark(line))
      if (now?.state === 'revoked')
        ctx.out(`    ${pc.red('revoked')}  ${now.reason ?? 'no reason published'}`)
      if (now?.state === 'outdated')
        ctx.out(
          `    ${pc.yellow('outdated')}  the registry now has ${now.version}  ${pc.dim(now.digest.slice(0, 19))}`,
        )
      if (now?.state === 'unlisted' && s.entry.source.kind === 'registry')
        ctx.out(`    ${pc.yellow('unlisted')}  no longer in ${s.entry.source.registry}`)
      if (now?.state === 'unchecked')
        unchecked.set(now.reason, [...(unchecked.get(now.reason) ?? []), s.id])
      for (const i of s.items) {
        if (i.state === 'ok') continue
        ctx.out(`    ${STATE[i.state]}  ${i.path}${i.what === 'file' ? '' : pc.dim(`  ${i.what}`)}`)
      }
    }
    for (const [reason, ids] of unchecked)
      ctx.err(fmt.warn(`not checked for revocation: ${ids.join(', ')} (${reason})`))
    if (revoked.length) {
      const ids = revoked.map((s) => s.id).join(' ')
      ctx.err(fmt.fail(`Revoked capabilities are installed. Remove them with: sigil remove ${ids}`))
    }
    return code
  },
}
