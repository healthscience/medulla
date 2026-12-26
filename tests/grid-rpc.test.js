import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createMedullaServer } from '../worker.mjs'
import { MedullaClient } from '../src/rpc-client.mjs'
import { ERROR } from '../src/rpc-protocol.mjs'
import { duplexPair } from './helpers/duplex-pair.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-grid-'))

function setup() {
  const [workerSide, hostSide] = duplexPair()
  const server = createMedullaServer(workerSide)
  const client = new MedullaClient(hostSide, { timeout: 15000 })
  return { server, client, workerSide, hostSide }
}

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

describe('medulla grid profile + revision RPC', () => {
  let ctx
  let dir

  beforeEach(() => {
    ctx = setup()
    dir = path.join(tmp, 'g-' + Math.random().toString(36).slice(2))
  })

  afterEach(async () => {
    try {
      await ctx.client.close()
    } catch (_) {}
    ctx.workerSide.destroy()
    ctx.hostSide.destroy()
  })

  it('saves and reloads a mode-keyed grid profile', async () => {
    await ctx.client.init(dir)
    const saved = await ctx.client.saveGridProfile({
      device: 'radia',
      mode: 'body',
      ratios: BODY,
      isMirrored: true
    })
    expect(saved.mode).toBe('body')
    expect(saved.updatedAt).toBeUndefined()

    const loaded = await ctx.client.getGridProfile('radia', 'body')
    expect(loaded.ratios).toEqual(BODY)
    expect(loaded.ratios.schema).toBe('radia-grid-1.2.0')
    expect(loaded.isMirrored).toBe(true)
    expect(await ctx.client.getGridProfile('radia', 'face')).toBeNull()
  })

  it('appends immutable revisions with distinct ledger-order keys', async () => {
    await ctx.client.init(dir)
    const original = await ctx.client.ingest({
      device: 'radia',
      payload: { kind: 'CAPTURE', photoId: 'p1', contract: 'exoCue-cameraOverlay-v1', grid: { mode: 'body', ratios: BODY } }
    })

    const first = await ctx.client.saveGridRevision({
      originalKey: original.key,
      photoId: 'p1',
      mode: 'body',
      contract: 'exoCue-cameraOverlay-v1',
      conduction: CONDUCTION,
      ratios: { ...BODY, hipFraction: 0.48 },
      isMirrored: false,
      aspect: 0.46,
      grid: { mode: 'body', ratios: { ...BODY, hipFraction: 0.48 }, isMirrored: false, aspect: 0.46 }
    })
    const second = await ctx.client.saveGridRevision({
      originalKey: original.key,
      photoId: 'p1',
      mode: 'body',
      contract: 'exoCue-cameraOverlay-v1',
      conduction: CONDUCTION,
      ratios: { ...BODY, hipFraction: 0.46 },
      isMirrored: false,
      aspect: 0.5,
      grid: { mode: 'body', ratios: { ...BODY, hipFraction: 0.46 }, isMirrored: false, aspect: 0.5 }
    })

    expect(first.key).not.toBe(second.key)
    expect(second.key > first.key).toBe(true)

    const records = await ctx.client.query('radia', 20)
    const originalRecord = records.find((r) => r.key === original.key)
    expect(originalRecord.value.payload.grid.ratios.hipFraction).toBe(BODY.hipFraction)
    const revision = records.find((r) => r.key === second.key)
    expect(revision.value.action).toBe('GRID_REVISION')
    expect(revision.value.payload.originalKey).toBe(original.key)
    expect(revision.value.payload.ratios.hipFraction).toBe(0.46)
    expect(revision.value.payload.aspect).toBe(0.5)
    expect(revision.value.payload.grid.aspect).toBe(0.5)
    expect(revision.value.payload.conduction.version).toBe('1.2.0')
    expect(revision.value.cipher).toBe('heli-phase-active')
    expect(revision.value.instrument).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects revisions from a non-owning instrument', async () => {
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

    const err = await ctx.client
      .saveGridRevision({
        originalKey: key,
        photoId: 'foreign-p1',
        mode: 'body',
        contract: 'exoCue-cameraOverlay-v1',
        ratios: BODY
      })
      .catch((e) => e)
    expect(err.code).toBe(ERROR.FAILED)
    expect(err.message).toMatch(/only the capturing instrument/i)
  })
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})
