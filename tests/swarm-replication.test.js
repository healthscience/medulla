import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import createTestnet from 'hyperdht/testnet.js'
import { Medulla } from '../src/index.mjs'
import { openReplica } from '../scripts/replicate-peer.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-swarm-'))

describe('medulla Hyperswarm replication (local DHT testnet)', () => {
  it('a remote peer replicates the ledger read-only and sees new ingress live', async () => {
    const testnet = await createTestnet(3)
    const bootstrap = testnet.bootstrap

    const phone = new Medulla(path.join(tmp, 'phone'), { swarm: { bootstrap } })
    await phone.ready()
    await phone.ingest('radia', { n: 1 }, 'c', 1000)

    const status = await phone.joinSwarm()
    expect(status.joined).toBe(true)
    expect(status.topic).toMatch(/^[0-9a-f]{64}$/)
    expect(status.ledgerKey).toMatch(/^[0-9a-f]{64}$/)

    const replica = await openReplica({
      storageDir: path.join(tmp, 'desktop'),
      ledgerKey: status.ledgerKey,
      topic: status.topic,
      swarmOpts: { bootstrap }
    })

    try {
      const first = await replica.waitForKey('conduction/radia/1000', 20000)
      expect(first.value.payload).toEqual({ n: 1 })
      expect(first.value.sig).toMatch(/^[0-9a-f]+$/)

      // New ingress on the phone reaches the desktop replica live.
      await phone.ingest('radia', { n: 2 }, 'c', 2000)
      const second = await replica.waitForKey('conduction/radia/2000', 20000)
      expect(second.value.payload).toEqual({ n: 2 })

      expect(phone.swarmStatus().peers).toBeGreaterThanOrEqual(1)
    } finally {
      await replica.close()
      await phone.close()
      await testnet.destroy()
    }
  }, 60000)
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})
