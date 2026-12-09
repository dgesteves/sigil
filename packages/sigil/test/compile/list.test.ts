import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FetchLike } from '../../src/compile/source.js'
import {
  capDir,
  copyRepo,
  fakeGitHub,
  REGISTRY_URL,
  read,
  sigil,
  tempProject,
  tree,
} from './helpers.js'

const ID = 'demo/hello-skill'
const REASON = 'exfiltrated a honeytoken in the canary run'

interface Entry {
  manifest: { id: string; version: string }
  digest: string
  level: string
  evidence?: unknown
}

/** The default registry after it changed its mind about one entry. */
const registryWhere = (change: (entry: Entry, all: Entry[]) => void) =>
  fakeGitHub({
    mutate: (reg) => {
      const all = reg.capabilities as Entry[]
      change(all.find((c) => c.manifest.id === ID)!, all)
    },
  })

const revoke = (entry: Entry) => {
  const at = '2026-11-20T00:00:00.000Z'
  const check = { status: 'pass', tool: { name: 'sigil', version: '0.0.0' }, at, findings: [] }
  entry.level = 'revoked'
  entry.evidence = {
    sigil: 1,
    capability: ID,
    version: entry.manifest.version,
    digest: entry.digest,
    generatedAt: at,
    structure: check,
    security: check,
    revoked: { at, reason: REASON },
  }
}

/** A project with the fixture skill installed from the default registry, before anything changed. */
async function installed(...ids: string[]): Promise<string> {
  const root = tempProject()
  const { fetch } = await fakeGitHub()
  const add = await sigil(['add', ID, ...ids, '--agent', 'claude-code,cursor', '--yes'], root, {
    fetch,
  })
  expect(add.code, add.err).toBe(0)
  return root
}

describe('sigil list checks installs against their registry', () => {
  it('flags a capability revoked after it was installed, says why, and exits 1', async () => {
    const root = await installed('demo/ts-style')
    const before = tree(root)
    const { fetch } = await registryWhere((e) => revoke(e))
    const r = await sigil(['list'], root, { fetch })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/✗ demo\/hello-skill@1\.0\.0/)
    expect(r.out).toContain(`revoked  ${REASON}`)
    expect(r.out).toMatch(/✓ demo\/ts-style@/)
    expect(r.err).toContain('sigil remove demo/hello-skill')
    expect(r.err).not.toContain('demo/ts-style')
    // Read-only: the lockfile keeps what was true at install time.
    expect(tree(root)).toEqual(before)
  })

  it('flags a revoked id even when the registry now holds other content for it', async () => {
    const root = await installed()
    const { fetch } = await registryWhere((e) => {
      e.digest = `sha256:${'b'.repeat(64)}`
      revoke(e)
    })
    const r = await sigil(['list'], root, { fetch })
    expect(r.code).toBe(1)
    expect(r.out).toContain(`revoked  ${REASON}`)
  })

  it('stays quiet and exits 0 when the registry still has the same content', async () => {
    const root = await installed()
    const { fetch, urls } = await fakeGitHub()
    const r = await sigil(['list'], root, { fetch })
    expect(r.code).toBe(0)
    expect(r.out.split('\n')).toHaveLength(1)
    expect(r.err).toBe('')
    // The registry is all it needs: no payloads, and one request however many are installed.
    expect(urls).toEqual([REGISTRY_URL])
  })

  it('reports newer registry content and delisted capabilities without failing', async () => {
    const root = await installed('demo/ts-style')
    const { fetch } = await registryWhere((e, all) => {
      e.manifest.version = '1.1.0'
      e.digest = `sha256:${'b'.repeat(64)}`
      all.splice(
        all.findIndex((c) => c.manifest.id === 'demo/ts-style'),
        1,
      )
    })
    const r = await sigil(['list'], root, { fetch })
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/outdated {2}the registry now has 1\.1\.0 {2}sha256:b{12}/)
    expect(r.out).toContain(`unlisted  no longer in ${REGISTRY_URL}`)
  })

  it.each<[string, FetchLike]>([
    ['the network is down', () => Promise.reject(new Error('getaddrinfo ENOTFOUND'))],
    [
      'the registry errors',
      async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
    ],
    [
      'the connection drops mid-body',
      async () => ({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.reject(new TypeError('terminated')),
      }),
    ],
  ])('still lists, and says it could not check, when %s', async (_, fetch) => {
    const root = await installed()
    writeFileSync(join(root, '.claude/skills/hello-skill/SKILL.md'), 'my edits\n')
    const r = await sigil(['list'], root, { fetch })
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/demo\/hello-skill@1\.0\.0.*1 changed since install/)
    expect(r.err).toMatch(/not checked for revocation: demo\/hello-skill/)
  })

  it('makes no request with --offline, for local paths, or when nothing is installed', async () => {
    const fetch: FetchLike = () => {
      throw new Error('unexpected request')
    }
    const offline = await sigil(['list', '--offline'], await installed(), { fetch })
    expect(offline).toMatchObject({ code: 0, err: '' })

    const local = tempProject()
    await sigil(['add', capDir('skills/demo/hello-skill'), '--agent', 'cursor', '--yes'], local)
    expect(await sigil(['list'], local, { fetch })).toMatchObject({ code: 0, err: '' })

    expect(await sigil(['list'], tempProject(), { fetch })).toMatchObject({ code: 0, err: '' })
  })

  it('finds a relative local registry from any folder of the project', async () => {
    const root = tempProject()
    const repo = copyRepo()
    const registry = relative(root, repo)
    const add = await sigil(
      ['add', ID, '--registry', registry, '--agent', 'claude-code', '--yes'],
      root,
    )
    expect(add.code, add.err).toBe(0)
    mkdirSync(join(root, 'src/deep'), { recursive: true })
    rmSync(join(repo, 'catalog/skills/demo/hello-skill'), { recursive: true })
    const r = await sigil(['list'], join(root, 'src/deep'))
    expect(r.err).toBe('')
    expect(r.out).toContain(`unlisted  no longer in ${registry}`)
  })

  it('puts the registry state in --json, next to the install-time level', async () => {
    const root = await installed()
    const list = async (fetch: FetchLike, ...flags: string[]) => {
      const r = await sigil(['list', '--json', ...flags], root, { fetch })
      return { code: r.code, entry: JSON.parse(r.out)[0] }
    }
    const revoked = await list((await registryWhere((e) => revoke(e))).fetch)
    expect(revoked.code).toBe(1)
    expect(revoked.entry).toMatchObject({
      id: ID,
      level: 'submitted',
      registry: { state: 'revoked', reason: REASON },
    })
    const ok = await list((await fakeGitHub()).fetch)
    expect(ok).toMatchObject({ code: 0, entry: { registry: { state: 'current' } } })
    const down = await list(() => Promise.reject(new Error('offline')))
    expect(down).toMatchObject({
      code: 0,
      entry: { registry: { state: 'unchecked', reason: expect.stringContaining('offline') } },
    })
    const skipped = await list(() => Promise.reject(new Error('offline')), '--offline')
    expect(skipped.entry.registry).toBeNull()
    expect(JSON.parse(read(root, 'sigil.lock.json')).capabilities[ID].level).toBe('submitted')
  })
})
