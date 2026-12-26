import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { Medulla } from '../src/index.mjs'
import { attachHopChannel } from '../src/hop-protocol.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-hop-'))

// Minimal stand-in for holepunch-hop's side of the handshake.
async function fakeHop(bootstrap, { codename, topic, topicDelayMs = 0, conduction = false }) {
  const swarm = new Hyperswarm({ bootstrap })
  const inbox = []
  const timers = new Set()
  const state = { rejectResume: false }
  swarm.on('connection', (conn) => {
    conn.on('error', () => {})
    let session = null
    session = attachHopChannel(conn, {
      onControl: (msg) => {
        inbox.push(msg)
        if (msg.type === 'peer-codename-inform' && msg.data.inviteCode === codename) {
          const reply = () => {
            session.send({
              type: 'topic-reconnect-id',
              data: { topic, peerKey: b4a.toString(swarm.keyPair.publicKey, 'hex'), codename, conductID: msg.data.conductID }
            })
            swarm.join(b4a.from(topic, 'hex'), { server: true, client: true })
          }
          if (topicDelayMs > 0) {
            const timer = setTimeout(() => {
              timers.delete(timer)
              reply()
            }, topicDelayMs)
            timers.add(timer)
          } else {
            reply()
          }
        }
        if (msg.type === 'peer-reconnect-resume') {
          if (state.rejectResume) session.send({ type: 'peer-reconnect-rejected', data: { topic: msg.data.topic } })
          else session.send({ type: 'peer-reconnect-accepted', data: { topic: msg.data.topic } })
        }
        if (conduction && msg.type === 'conduction-osmosis-request') {
          session.send({
            type: 'conduction-osmosis-complete',
            data: {
              id: msg.data.id,
              codename: msg.data.codename,
              conductID: msg.data.conductID,
              ledgerKey: msg.data.ledgerKey,
              driveKey: msg.data.driveKey,
              count: msg.data.count,
              photoCount: msg.data.photoCount,
              bytes: msg.data.bytes,
              latestKey: msg.data.latestKey,
              sinkLedgerKey: '11'.repeat(32),
              sinkDriveKey: '22'.repeat(32),
              syncedAt: Date.now()
            }
          })
        }
      }
    })
    if (conduction && session) {
      session.send({
        type: 'conduction-osmosis-capability',
        data: { capabilities: ['conduction-osmosis-v1'] }
      })
    }
  })
  swarm.join(b4a.from(topic, 'hex'), { server: true, client: true })
  await swarm.flush()
  return {
    publicKeyHex: b4a.toString(swarm.keyPair.publicKey, 'hex'),
    inbox,
    state,
    async destroy() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      await swarm.destroy()
    }
  }
}

async function waitFor(fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

describe('medulla HOP instrument link (local DHT testnet)', () => {
  let testnet
  const cleanups = []
  afterAll(async () => {
    for (const fn of cleanups.reverse()) await fn().catch(() => {})
    if (testnet) await testnet.destroy()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('couples on first scan, then reconnects by topic after restart with stable conductID', async () => {
    testnet = await createTestnet(3)
    const bootstrap = testnet.bootstrap
    const codename = 'codename-' + Date.now()
    const topic = 'ab'.repeat(32)
    const hop = await fakeHop(bootstrap, { codename, topic })
    cleanups.push(() => hop.destroy())

    const storage = path.join(tmp, 'radia')
    let radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    const conductID = radia.publicKeyHex

    const link = await radia.linkHop({ hopAddress: `hop:${hop.publicKeyHex}${codename}`, timeoutMs: 20000 })
    expect(link.status).toBe('listening')
    expect(link.topic).toBe(topic)
    expect(link.conductID).toBe(conductID)
    const firstEvents = link.events.map((e) => e.event)
    expect(firstEvents).toEqual(expect.arrayContaining(['created', 'dial', 'channel-open', 'inform', 'topic']))

    const inform = hop.inbox.find((m) => m.type === 'peer-codename-inform')
    expect(inform.data).toMatchObject({ inviteCode: codename, publickey: conductID, conductID, role: 'instrument', instrument: 'radia' })

    await radia.close()

    radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    expect(radia.publicKeyHex).toBe(conductID)
    await radia.joinSwarm()

    const resume = await waitFor(() => hop.inbox.find((m) => m.type === 'peer-reconnect-resume'))
    expect(resume).toBeTruthy()
    expect(resume.data).toMatchObject({ topic, conductID, role: 'instrument' })

    const after = await waitFor(async () => {
      const s = await radia.hopStatus(codename)
      return s.status === 'listening' && s.peers === 1 ? s : null
    })
    expect(after.conductID).toBe(conductID)
    expect(after.events.map((e) => e.event)).toEqual(expect.arrayContaining(['channel-open', 'resume']))

    await radia.close()
  }, 120000)

  it('couples from a BentoBoxDS hop-conduction invite', async () => {
    const bootstrap = testnet.bootstrap
    const storage = path.join(tmp, 'radia-conduction')
    const codename = 'conduction-' + Date.now()
    const topic = 'ef'.repeat(32)
    const hop = await fakeHop(bootstrap, { codename, topic })
    cleanups.push(() => hop.destroy())

    const radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    const address = 'hop-conduction:' + Buffer.from(JSON.stringify({
      v: 1,
      type: 'conduction-invite',
      name: 'radia',
      accountId: 'acct-1',
      codename,
      hopPublicKey: hop.publicKeyHex,
      expiresAt: Date.now() + 60000
    })).toString('base64url')

    const link = await radia.linkHop({ hopAddress: address, timeoutMs: 20000 })
    expect(link.status).toBe('listening')
    expect(link.topic).toBe(topic)
    expect(link.name).toBe('radia')
    expect(link.events.map((e) => e.event)).toContain('topic')
    await radia.close()
  }, 120000)

  it('keeps a pending link visible with a timeout trace when HOP is silent', async () => {
    const bootstrap = testnet.bootstrap
    const storage = path.join(tmp, 'radia-pending')
    const codename = 'pending-' + Date.now()
    const topic = '12'.repeat(32)
    const hop = await fakeHop(bootstrap, { codename, topic, topicDelayMs: 10000 })
    cleanups.push(() => hop.destroy())

    const radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    const pendingPromise = radia.linkHop({ hopAddress: `hop:${hop.publicKeyHex}${codename}`, timeoutMs: 3000 })
    const inform = await waitFor(() => hop.inbox.find((m) => m.type === 'peer-codename-inform'))
    expect(inform).toBeTruthy()
    const link = await pendingPromise
    expect(link.status).toBe('pending')
    expect(link.lastError).toMatch(/No topic from HOP/)
    expect(link.events.map((e) => e.event)).toEqual(expect.arrayContaining(['created', 'dial', 'channel-open', 'inform', 'timeout']))
    await radia.close()
  }, 120000)

  it('marks the link unbound when HOP rejects the saved topic', async () => {
    const bootstrap = testnet.bootstrap
    const storage = path.join(tmp, 'radia-unbound')
    const codename = 'unbound-' + Date.now()
    const topic = 'cd'.repeat(32)
    const hop = await fakeHop(bootstrap, { codename, topic })
    cleanups.push(() => hop.destroy())

    let radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    const link = await radia.linkHop({ hopAddress: `hop:${hop.publicKeyHex}${codename}`, timeoutMs: 20000 })
    expect(link.status).toBe('listening')
    await radia.close()

    hop.state.rejectResume = true

    radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    await radia.joinSwarm()

    const unbound = await waitFor(async () => {
      const s = await radia.hopStatus(codename)
      return s.status === 'unbound' ? s : null
    })
    expect(unbound).toBeTruthy()
    expect(unbound.topic).toBeNull()
    await radia.close()
  }, 120000)

  it('arms conduction sync and marks committed ledger keys as synced', async () => {
    const bootstrap = testnet.bootstrap
    const storage = path.join(tmp, 'radia-conduction-sync')
    const codename = 'sync-' + Date.now()
    const topic = '9a'.repeat(32)
    const hop = await fakeHop(bootstrap, { codename, topic, conduction: true })
    cleanups.push(() => hop.destroy())

    const radia = new Medulla(storage, { swarm: { bootstrap } })
    await radia.ready()
    const link = await radia.linkHop({ hopAddress: `hop:${hop.publicKeyHex}${codename}`, timeoutMs: 20000 })
    expect(link.status).toBe('listening')

    const capable = await waitFor(async () => {
      const s = await radia.hopStatus(codename)
      return s.capabilities && s.capabilities.includes('conduction-osmosis-v1') ? s : null
    })
    expect(capable).toBeTruthy()

    const first = await radia.conductionStart(codename)
    expect(first.status).toBe('synced')
    expect(first.enabled).toBe(true)
    expect(first.lastSyncedAt).toBeTruthy()

    await radia.ingest('radia', { kind: 'CAPTURE', id: 'cap-sync' }, 'heli-phase-active', Date.now())
    const request = await waitFor(() => hop.inbox.find((m) => m.type === 'conduction-osmosis-request' && m.data.count === 1))
    expect(request).toBeTruthy()
    expect(request.data.photoPaths).toEqual(expect.any(Array))

    const after = await waitFor(async () => {
      const s = await radia.conductionStatus(codename)
      return s.status === 'synced' && s.syncedCount === 1 ? s : null
    })
    expect(after).toBeTruthy()
    expect(after.syncedKeys).toHaveLength(1)
    expect(after.sinkLedgerKey).toBe('11'.repeat(32))

    const stopped = await radia.conductionStop(codename)
    expect(stopped.enabled).toBe(false)
    await radia.close()
  }, 120000)

  it('rejects a malformed HOP address before touching the swarm', async () => {
    const radia = new Medulla(path.join(tmp, 'radia-bad'), { swarm: {} })
    await radia.ready()
    await expect(radia.linkHop({ hopAddress: 'hop:short' })).rejects.toThrow(/64 hex/)
    await radia.close()
  }, 30000)
})
