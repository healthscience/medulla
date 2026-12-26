import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import b4a from 'b4a'
import { createMedullaServer } from '../worker.mjs'
import { MedullaClient } from '../src/rpc-client.mjs'
import { COMMAND, ERROR, MEDULLA_READY, INGRESS_COMMITTED, PROTOCOL, MedullaRPCError } from '../src/rpc-protocol.mjs'
import { duplexPair } from './helpers/duplex-pair.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-worker-'))

function setup() {
  const [workerSide, hostSide] = duplexPair()
  const server = createMedullaServer(workerSide)
  const client = new MedullaClient(hostSide, { timeout: 10000 })
  return { server, client, workerSide, hostSide }
}

describe('medulla worker over bare-rpc', () => {
  let ctx
  let dir

  beforeEach(() => {
    ctx = setup()
    dir = path.join(tmp, 'w-' + Math.random().toString(36).slice(2))
  })

  afterEach(async () => {
    try {
      await ctx.client.close()
    } catch (_) {}
    ctx.workerSide.destroy()
    ctx.hostSide.destroy()
  })

  it('rejects requests before INIT with NOT_INITIALISED', async () => {
    await expect(ctx.client.query('radia')).rejects.toMatchObject({ code: ERROR.NOT_INITIALISED })
  })

  it('INIT opens medulla and returns MEDULLA_READY info', async () => {
    const ready = await ctx.client.init('file://' + dir)
    expect(ready.type).toBe(MEDULLA_READY)
    expect(ready.protocol).toBe(PROTOCOL)
    expect(ready.path).toBe(path.join(dir, 'medulla'))
    expect(ready.publicKey).toMatch(/^[0-9a-f]{64}$/)
    expect(ready.ledgerKey).toMatch(/^[0-9a-f]{64}$/)
    // Idempotent: a second INIT returns the same identity.
    const again = await ctx.client.init('file://' + dir)
    expect(again.publicKey).toBe(ready.publicKey)
    expect(await ctx.client.listHopLinks()).toEqual([])
    expect(await ctx.client.hopConductionStatus()).toEqual([])
  })

  it('INIT without a path is a BAD_REQUEST', async () => {
    await expect(ctx.client.request(COMMAND.INIT, {})).rejects.toMatchObject({ code: ERROR.BAD_REQUEST })
  })

  it('INGEST commits and QUERY reads it back', async () => {
    await ctx.client.init(dir)
    const res = await ctx.client.ingest({ device: 'radia', payload: { cranialAngle: 12.5 }, cipher: 'heli-phase-active' })
    expect(res.type).toBe(INGRESS_COMMITTED)
    expect(res.key).toMatch(/^conduction\/radia\/\d+$/)
    const records = await ctx.client.query('radia', 10)
    expect(records).toHaveLength(1)
    expect(records[0].key).toBe(res.key)
    expect(records[0].value.payload.cranialAngle).toBe(12.5)
    expect(records[0].value.sig).toMatch(/^[0-9a-f]+$/)
  })

  it('COUPLE + VERIFY round-trip', async () => {
    const ready = await ctx.client.init(dir)
    const coupled = await ctx.client.couple('acct-1', ready.publicKey, { coupledVia: 'qr' })
    expect(coupled.instrument).toBe(ready.publicKey)
    const list = await ctx.client.listCouplings()
    expect(list).toHaveLength(1)
    const signed = await ctx.client.verify('challenge-1')
    expect(signed.publicKey).toBe(ready.publicKey)
    expect(signed.signature).toMatch(/^[0-9a-f]{128}$/)
  })

  it('UNCOUPLE removes a coupled account', async () => {
    await ctx.client.init(dir)
    await ctx.client.couple('acct-2', undefined, { coupledVia: 'qr' })
    const removed = await ctx.client.uncouple('acct-2')
    expect(removed).toEqual({ accountId: 'acct-2', removed: true })
    expect(await ctx.client.listCouplings()).toEqual([])
  })

  it('photo SAVE/LIST/GET round-trip preserves bytes', async () => {
    await ctx.client.init(dir)
    const bytes = b4a.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02, 0xfe])
    const saved = await ctx.client.savePhoto('p1', bytes, { contract: 'exoCue-cameraOverlay-v1' })
    expect(saved.bytes).toBe(bytes.byteLength)
    const listed = await ctx.client.listPhotos()
    expect(listed.map((e) => e.name)).toContain('photos/p1.jpg')
    const got = await ctx.client.getPhoto('p1')
    expect(b4a.equals(b4a.from(got.data, 'base64'), bytes)).toBe(true)
  })

  it('GET_PHOTO for a missing id is NOT_FOUND', async () => {
    await ctx.client.init(dir)
    await expect(ctx.client.getPhoto('missing')).rejects.toMatchObject({ code: ERROR.NOT_FOUND })
  })

  it('handler errors are returned, not thrown (ACL violation)', async () => {
    await ctx.client.init(dir)
    const err = await ctx.client.ingest({ device: 'radia', from: 'wearable-x', payload: {} }).catch((e) => e)
    expect(err).toBeInstanceOf(MedullaRPCError)
    expect(err.message).toMatch(/ACL denied/)
    // Session still alive after an error.
    const status = await ctx.client.status()
    expect(status.initialised).toBe(true)
  })

  it('unknown command is UNKNOWN_COMMAND', async () => {
    await expect(ctx.client.request(999, {})).rejects.toMatchObject({ code: ERROR.UNKNOWN_COMMAND })
  })

  it('SUSPEND/RESUME are idempotent and data survives', async () => {
    await ctx.client.init(dir)
    await ctx.client.ingest({ device: 'radia', payload: { n: 1 } })
    await ctx.client.suspend()
    await ctx.client.suspend()
    await ctx.client.resume()
    await ctx.client.resume()
    const records = await ctx.client.query('radia')
    expect(records).toHaveLength(1)
  })

  it('identity and records persist across a worker restart', async () => {
    const first = await ctx.client.init(dir)
    await ctx.client.ingest({ device: 'radia', payload: { n: 42 } })
    await ctx.client.close()
    ctx.workerSide.destroy()
    ctx.hostSide.destroy()

    ctx = setup()
    const second = await ctx.client.init(dir)
    expect(second.publicKey).toBe(first.publicKey)
    expect(second.ledgerKey).toBe(first.ledgerKey)
    const records = await ctx.client.query('radia')
    expect(records[0].value.payload.n).toBe(42)
  })
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})
