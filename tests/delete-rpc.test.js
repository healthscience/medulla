import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createMedullaServer } from '../worker.mjs'
import { MedullaClient } from '../src/rpc-client.mjs'
import { ERROR } from '../src/rpc-protocol.mjs'
import { duplexPair } from './helpers/duplex-pair.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-delete-'))

const BODY = {
  schema: 'radia-grid-1.2.0',
  mode: 'body',
  crownY: 0.14,
  feetY: 0.88,
  plumbX: 0.5,
  chinFraction: 0.135,
  shoulderFraction: 0.19,
  hipFraction: 0.5,
  waistHalfWidth: 0.08,
  armHalfSpan: 0.2
}

const CONDUCTION = { version: '1.2.0', heliCycle: 'solar-day-pulse-primary' }

function setup() {
  const [workerSide, hostSide] = duplexPair()
  const server = createMedullaServer(workerSide)
  const client = new MedullaClient(hostSide, { timeout: 15000 })
  return { server, client, workerSide, hostSide }
}

async function addCapture(ctx, photoId = 'p1') {
  return ctx.client.ingest({
    device: 'radia',
    payload: {
      kind: 'CAPTURE',
      photoId,
      contract: 'exoCue-cameraOverlay-v1',
      grid: { mode: 'body', ratios: BODY, isMirrored: false, aspect: 0.75 }
    }
  })
}

async function addRevision(ctx, originalKey, photoId = 'p1', hipFraction = 0.48) {
  return ctx.client.saveGridRevision({
    originalKey,
    photoId,
    mode: 'body',
    contract: 'exoCue-cameraOverlay-v1',
    conduction: CONDUCTION,
    ratios: { ...BODY, hipFraction },
    isMirrored: false,
    aspect: 0.75,
    grid: {
      mode: 'body',
      ratios: { ...BODY, hipFraction },
      isMirrored: false,
      aspect: 0.75
    }
  })
}

describe('medulla delete capture RPC', () => {
  let ctx
  let dir

  beforeEach(() => {
    ctx = setup()
    dir = path.join(tmp, 'd-' + Math.random().toString(36).slice(2))
  })

  afterEach(async () => {
    try {
      await ctx.client.close()
    } catch (_) {}
    ctx.workerSide.destroy()
    ctx.hostSide.destroy()
  })

  it('deletes the capture, all matching revisions, and the photo', async () => {
    await ctx.client.init(dir)
    const original = await addCapture(ctx, 'p1')
    await ctx.client.savePhoto('p1', Buffer.from('jpeg-bytes'))
    const first = await addRevision(ctx, original.key, 'p1', 0.48)
    const second = await addRevision(ctx, original.key, 'p1', 0.46)

    const result = await ctx.client.deleteCapture({ originalKey: original.key, photoId: 'p1' })
    expect(result.deleted).toBe(true)
    expect(result.photoId).toBe('p1')
    expect(result.photoDeleted).toBe(true)
    expect(result.keys).toHaveLength(3)
    expect(result.keys).toEqual(expect.arrayContaining([original.key, first.key, second.key]))

    const remaining = await ctx.client.query('radia', 20)
    expect(remaining.find((r) => r.key === original.key)).toBeUndefined()
    expect(remaining.find((r) => r.key === first.key)).toBeUndefined()
    expect(remaining.find((r) => r.key === second.key)).toBeUndefined()

    const photoErr = await ctx.client.getPhoto('p1').catch((e) => e)
    expect(photoErr.code).toBe(ERROR.NOT_FOUND)
    expect(await ctx.client.listPhotos()).toHaveLength(0)
  })

  it('rejects deletion of a foreign capture', async () => {
    await ctx.client.init(dir)
    const key = 'conduction/radia/9999'
    await ctx.server.state.medulla.bee.put(key, {
      id: 'foreign',
      v: 1,
      from: 'radia',
      device: 'radia',
      action: 'INGRESS_TELEMETRY',
      payload: { kind: 'CAPTURE', photoId: 'foreign-p1', contract: 'exoCue-cameraOverlay-v1' },
      instrument: 'deadbeef',
      ts: 9999,
      recordedAt: 9999
    })

    const err = await ctx.client.deleteCapture({ originalKey: key }).catch((e) => e)
    expect(err.code).toBe(ERROR.FAILED)
    expect(err.message).toMatch(/only the capturing instrument/i)
    const records = await ctx.client.query('radia', 20)
    expect(records.find((r) => r.key === key)).toBeTruthy()
  })

  it('rejects a missing key', async () => {
    await ctx.client.init(dir)
    const err = await ctx.client
      .deleteCapture({ originalKey: 'conduction/radia/9999' })
      .catch((e) => e)
    expect(err.code).toBe(ERROR.NOT_FOUND)
  })

  it('rejects deleting a revision key directly', async () => {
    await ctx.client.init(dir)
    const original = await addCapture(ctx, 'p1')
    const revision = await addRevision(ctx, original.key)

    const err = await ctx.client.deleteCapture({ originalKey: revision.key }).catch((e) => e)
    expect(err.code).toBe(ERROR.BAD_REQUEST)

    const records = await ctx.client.query('radia', 20)
    expect(records.find((r) => r.key === original.key)).toBeTruthy()
    expect(records.find((r) => r.key === revision.key)).toBeTruthy()
  })

  it('deletes a capture that has no photo', async () => {
    await ctx.client.init(dir)
    const original = await ctx.client.ingest({
      device: 'radia',
      payload: { kind: 'CAPTURE', contract: 'exoCue-cameraOverlay-v1' }
    })

    const result = await ctx.client.deleteCapture({ originalKey: original.key })
    expect(result.deleted).toBe(true)
    expect(result.photoId).toBeNull()
    expect(result.photoDeleted).toBe(false)
    expect(await ctx.client.query('radia', 20)).toHaveLength(0)
  })

  it('keeps grid profiles after a capture is deleted', async () => {
    await ctx.client.init(dir)
    await ctx.client.saveGridProfile({ device: 'radia', mode: 'body', ratios: BODY, isMirrored: false })
    const original = await addCapture(ctx, 'p1')

    await ctx.client.deleteCapture({ originalKey: original.key })
    const loaded = await ctx.client.getGridProfile('radia', 'body')
    expect(loaded.ratios).toEqual(BODY)
  })
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})
