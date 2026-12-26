import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { Duplex } from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { MedullaClient } from '../src/rpc-client.mjs'
import { MEDULLA_READY, PROTOCOL } from '../src/rpc-protocol.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bundle = path.join(root, 'dist', 'test', 'worker-stdio.bundle')
const packBin = path.join(root, 'node_modules', 'bare-pack', 'bin.js')

const hasBare = spawnSync('bare', ['--version']).status === 0
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-bundle-'))

describe.skipIf(!hasBare)('packed worker bundle under the bare runtime', () => {
  let child
  let client

  beforeAll(() => {
    execFileSync(process.execPath, [packBin, '--host', 'linux-x64', '--offload', '--out', bundle, path.join(root, 'scripts', 'worker-stdio.mjs')], {
      cwd: root,
      stdio: 'inherit'
    })
    child = spawn('bare', [bundle], { stdio: ['pipe', 'pipe', 'inherit'] })
    const ipc = Duplex.from({ readable: child.stdout, writable: child.stdin })
    client = new MedullaClient(ipc, { timeout: 30000 })
  }, 300000)

  afterAll(() => {
    if (child && !child.killed) child.kill()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('boots, answers INIT with MEDULLA_READY and serves HOP list', async () => {
    const ready = await client.init('file://' + path.join(tmp, 'device'))
    expect(ready.type).toBe(MEDULLA_READY)
    expect(ready.protocol).toBe(PROTOCOL)
    expect(ready.publicKey).toMatch(/^[0-9a-f]{64}$/)
    expect(ready.ledgerKey).toMatch(/^[0-9a-f]{64}$/)

    const links = await client.listHopLinks()
    expect(links).toEqual([])

    const status = await client.status()
    expect(status.initialised).toBe(true)
    expect(status.publicKey).toBe(ready.publicKey)
  }, 120000)
})
