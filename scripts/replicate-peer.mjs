#!/usr/bin/env node
// scripts/replicate-peer.mjs — desktop replication peer for a medulla instrument.
//
// Joins the instrument's Hyperswarm topic, replicates its append-only ledger
// read-only and prints every record, then keeps printing new ones live.
//
//   node scripts/replicate-peer.mjs <topicHex> <ledgerKeyHex> [storageDir]
//
// Both values are shown in the radia app after "Join swarm" (SWARM_JOIN reply).
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'

export async function openReplica({ storageDir, ledgerKey, topic, swarmOpts = {} }) {
  const store = new Corestore(storageDir)
  await store.ready()

  const core = store.get({ key: b4a.from(ledgerKey, 'hex') })
  const bee = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.ready()

  const swarm = new Hyperswarm(swarmOpts)
  swarm.on('connection', (conn) => {
    conn.on('error', () => {})
    store.replicate(conn)
  })

  const topicBuf = b4a.from(topic || b4a.toString(core.discoveryKey, 'hex'), 'hex')
  const discovery = swarm.join(topicBuf, { server: false, client: true })
  const done = core.findingPeers()
  swarm.flush().then(done, done)
  await discovery.flushed()

  async function waitForLength(length, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await core.update({ wait: true }).catch(() => {})
      if (core.length >= length) return core.length
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error(`Timed out waiting for ledger length ${length} (have ${core.length})`)
  }

  // Hyperbee's first block is a header, so core length != record count; tests
  // and tools wait for a concrete ledger key instead.
  async function waitForKey(key, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await core.update({ wait: true }).catch(() => {})
      const entry = await bee.get(key, { wait: true, timeout: 2000 }).catch(() => null)
      if (entry) return entry
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error(`Timed out waiting for ledger key ${key}`)
  }

  async function close() {
    await swarm.destroy()
    await bee.close()
    await store.close()
  }

  return { store, core, bee, swarm, waitForLength, waitForKey, close }
}

async function main() {
  const [topic, ledgerKey, dirArg] = process.argv.slice(2)
  if (!topic || !ledgerKey) {
    console.error('usage: node scripts/replicate-peer.mjs <topicHex> <ledgerKeyHex> [storageDir]')
    process.exit(1)
  }
  const storageDir = dirArg || fs.mkdtempSync(path.join(os.tmpdir(), 'medulla-replica-'))
  console.log('[replica] storage:', storageDir)

  const replica = await openReplica({ storageDir, ledgerKey, topic })
  console.log('[replica] joined topic', topic)

  replica.swarm.on('connection', (_conn, info) => {
    console.log('[replica] peer connected', b4a.toString(info.publicKey, 'hex').slice(0, 16) + '…')
  })

  const printed = new Set()
  const printAll = async () => {
    for await (const entry of replica.bee.createReadStream()) {
      if (printed.has(entry.key)) continue
      printed.add(entry.key)
      console.log(JSON.stringify({ key: entry.key, value: entry.value }))
    }
  }

  replica.core.on('append', () => printAll().catch((err) => console.error('[replica]', err.message)))
  await replica.core.update({ wait: true }).catch(() => {})
  await printAll()
  console.log('[replica] ledger length', replica.core.length, '— waiting for new records (Ctrl+C to exit)')

  process.on('SIGINT', async () => {
    await replica.close()
    process.exit(0)
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('[replica] failed:', err)
    process.exit(1)
  })
}
