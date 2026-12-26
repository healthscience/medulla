// src/medulla-core.mjs
// Host-agnostic conduction core: identity, append-only ledger, ingress/egress,
// device coupling and self-verification for BentoBoxDS HOP prime account sync,
// Hyperdrive photo store and Hyperswarm replication.
// No `bare` globals, no React Native, no Node `Buffer` global (use b4a): runs in
// a Bare Kit worker *or* under plain `node` for unit tests.
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import Hyperdrive from 'hyperdrive'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import sodium from 'sodium-native'
import { parseHopAddress } from './hop-address.mjs'
import {
  attachHopChannel,
  coupleInformMessage,
  reconnectResumeMessage,
  conductionRequestMessage,
  parseHopControl
} from './hop-protocol.mjs'
import {
  PROTOCOL,
  INGRESS_TELEMETRY,
  EGRESS_TELEMETRY,
  COUPLE,
  VERIFY,
  COUPLED,
  VERIFIED,
  MEDULLA_READY,
  MEDULLA_ERROR,
  INGRESS_COMMITTED,
  SAVE_PHOTO,
  GET_PHOTO,
  LIST_PHOTOS,
  PHOTO_SAVED,
  PHOTO_LIST,
  PHOTO_RETRIEVED,
  GRID_REVISION,
  buildDbKey,
  parsePacket,
  commitResponse,
  egressResponse,
  signEnvelope,
  verifyEnvelope,
  createNonce,
  buildEnvelope,
  buildSignedEnvelope,
  signableBytes
} from './ingress.mjs'

export {
  PROTOCOL,
  INGRESS_TELEMETRY,
  EGRESS_TELEMETRY,
  COUPLE,
  VERIFY,
  COUPLED,
  VERIFIED,
  MEDULLA_READY,
  MEDULLA_ERROR,
  INGRESS_COMMITTED,
  SAVE_PHOTO,
  GET_PHOTO,
  LIST_PHOTOS,
  PHOTO_SAVED,
  PHOTO_LIST,
  PHOTO_RETRIEVED,
  GRID_REVISION
}

const IDENTITY_KEY = 'identity'
const IDENTITY_STORE = 'medulla-identity'
const LEDGER_STORE = 'medulla-conduction-index'
const COUPLE_STORE = 'medulla-couplings'
const NONCE_STORE = 'medulla-nonces'
const GRID_PROFILE_STORE = 'grid-profiles'
const HOP_STORE = 'medulla-hop-links'
const HOP_SYNC_STORE = 'medulla-hop-sync'
const CONDUCTION_CAPABILITY = 'conduction-osmosis-v1'
const SYNC_KEY_LIMIT = 1000
const NONCE_TTL_MS = 5 * 60 * 1000
const HOP_POLL_MS = 250
const HOP_DEFAULT_TIMEOUT_MS = 20000
const CONDUCTION_DEFAULT_TIMEOUT_MS = 60000

export class Medulla {
  constructor(storageDir, opts = {}) {
    this.storageDir = storageDir
    this.store = new Corestore(storageDir)
    this.bee = null
    this.identity = null // { publicKey, secretKey } as Buffers
    this.coupleBee = null // account/device -> coupling record
    this.nonceBee = null // nonce -> expiresAt
    this.gridProfileBee = null // device/mode -> tuned proportional grid
    this.hopBee = null // HOP codename -> instrument link record
    this.hopSyncBee = null // HOP codename -> conduction sync state
    this.hopSessions = new Map() // remote swarm key hex -> { session, topics }
    this.hopPending = new Map() // HOP public key hex -> codename awaiting topic
    this._hopWriteChain = Promise.resolve()
    this._conductionSyncChain = Promise.resolve()
    this.photos = null // Hyperdrive holding captured frames (radia units)
    this.swarm = null // Hyperswarm, created lazily by ensureSwarm()
    this.swarmTopic = null
    this.suspended = false
    this.opts = opts
    this._ledgerWriteChain = Promise.resolve()
  }

  async ready() {
    await this.store.ready()
    this.identity = await this._loadOrCreateIdentity()
    this.bee = new Hyperbee(this.store.get({ name: LEDGER_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.coupleBee = new Hyperbee(this.store.get({ name: COUPLE_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.nonceBee = new Hyperbee(this.store.get({ name: NONCE_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.gridProfileBee = new Hyperbee(this.store.get({ name: GRID_PROFILE_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.hopBee = new Hyperbee(this.store.get({ name: HOP_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.hopSyncBee = new Hyperbee(this.store.get({ name: HOP_SYNC_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    // Hyperdrive image store. The captured frame bytes live here so a peer can
    // move the ratio lines; the overlay-data contract is saved separately to
    // the ledger and references this path by id. Pass the raw Corestore
    // (not a namespace) — hyperdrive 11 expects a corestore-like object.
    this.photos = new Hyperdrive(this.store)
    await this.photos.ready()
    await this.bee.ready()
    await this.coupleBee.ready()
    await this.nonceBee.ready()
    await this.gridProfileBee.ready()
    await this.hopBee.ready()
    await this.hopSyncBee.ready()
    await this._purgeExpiredNonces()
  }

  async _loadOrCreateIdentity() {
    const idBee = new Hyperbee(this.store.get({ name: IDENTITY_STORE }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    await idBee.ready()
    let rec = await idBee.get(IDENTITY_KEY)
    if (!rec || !rec.value || !rec.value.publicKey || !rec.value.secretKey) {
      const pk = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
      const sk = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
      sodium.crypto_sign_keypair(pk, sk)
      await idBee.put(IDENTITY_KEY, {
        publicKey: b4a.toString(pk, 'hex'),
        secretKey: b4a.toString(sk, 'hex'),
        createdAt: Date.now()
      })
      rec = await idBee.get(IDENTITY_KEY)
    }
    return {
      publicKey: b4a.from(rec.value.publicKey, 'hex'),
      secretKey: b4a.from(rec.value.secretKey, 'hex')
    }
  }

  get publicKey() {
    return this.identity ? this.identity.publicKey : null
  }

  get publicKeyHex() {
    return this.identity ? b4a.toString(this.identity.publicKey, 'hex') : null
  }

  // --- Coupling (BentoBoxDS HOP prime account) -----------------------------

  // Record that an external account has coupled this instrument. The account
  // supplies the instrument's public key (from the QR). Idempotent.
  async couple(accountId, publicKeyHex, meta = {}) {
    if (!this.coupleBee) throw new Error('Medulla not ready — call ready() first')
    if (!accountId) throw new Error('accountId required')
    const rec = {
      accountId: String(accountId),
      publicKey: publicKeyHex || this.publicKeyHex,
      instrument: this.publicKeyHex,
      coupledAt: Date.now(),
      ...meta
    }
    await this.coupleBee.put(String(accountId), rec)
    return rec
  }

  async getCoupling(accountId) {
    if (!this.coupleBee) throw new Error('Medulla not ready — call ready() first')
    const rec = await this.coupleBee.get(String(accountId))
    return rec ? rec.value : null
  }

  async listCouplings() {
    if (!this.coupleBee) throw new Error('Medulla not ready — call ready() first')
    const out = []
    for await (const entry of this.coupleBee.createReadStream()) out.push(entry.value)
    return out
  }

  async removeCoupling(accountId) {
    if (!this.coupleBee) throw new Error('Medulla not ready — call ready() first')
    if (!accountId) throw new Error('accountId required')
    await this.coupleBee.del(String(accountId))
    return { accountId: String(accountId), removed: true }
  }

  // --- Proportional grid profiles ------------------------------------------
  _gridProfileKey(device, mode) {
    return `${String(device)}/${String(mode)}`
  }

  async saveGridProfile(device, mode, profile = {}) {
    if (!this.gridProfileBee) throw new Error('Medulla not ready — call ready() first')
    if (!device) throw new Error('device required')
    if (mode !== 'body' && mode !== 'face') throw new Error("mode must be 'body' or 'face'")
    if (!profile.ratios || typeof profile.ratios !== 'object') throw new Error('ratios required')
    const value = {
      device: String(device),
      mode,
      ratios: profile.ratios,
      isMirrored: !!profile.isMirrored
    }
    await this.gridProfileBee.put(this._gridProfileKey(device, mode), value)
    return value
  }

  async getGridProfile(device, mode) {
    if (!this.gridProfileBee) throw new Error('Medulla not ready — call ready() first')
    if (!device) throw new Error('device required')
    if (mode !== 'body' && mode !== 'face') throw new Error("mode must be 'body' or 'face'")
    const entry = await this.gridProfileBee.get(this._gridProfileKey(device, mode))
    return entry ? entry.value : null
  }

  // Sign a challenge nonce with the instrument's private key. The host sends
  // the signed result to its BentoBoxDS account to self-verify coupling.
  // The private key never leaves the worklet.
  async signChallenge(challenge) {
    if (!this.identity) throw new Error('Medulla not ready — call ready() first')
    const msg = b4a.from(String(challenge), 'utf-8')
    const sig = b4a.alloc(sodium.crypto_sign_BYTES)
    sodium.crypto_sign_detached(sig, msg, this.identity.secretKey)
    return {
      publicKey: this.publicKeyHex,
      signature: b4a.toString(sig, 'hex'),
      challenge: String(challenge),
      signedAt: Date.now()
    }
  }

  // Verify a challenge signature (used on the account/BentoBoxDS side or in tests).
  static verifyChallenge(challenge, signatureHex, publicKeyHex) {
    try {
      const msg = b4a.from(String(challenge), 'utf-8')
      const sig = b4a.from(String(signatureHex), 'hex')
      const pk = b4a.from(String(publicKeyHex), 'hex')
      return sodium.crypto_sign_verify_detached(sig, msg, pk)
    } catch (_) {
      return false
    }
  }

  // --- Ingress / Egress ----------------------------------------------------

  // Persist one ingress telemetry envelope for a device. For first-party device
  // telemetry (from === device, e.g. radia/cale host) the worklet accepts the
  // packet and attaches a signature; for external devices (BLE/wearables) the
  // packet must carry a valid sig from the device's coupled key.
  async ingest(input, payload, cipher, timestamp) {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')

    // Back-compat: allow legacy ingest(device, payload, cipher, timestamp)
    let envelope
    if (input && typeof input === 'object' && input.action) {
      envelope = { ...input }
    } else {
      envelope = buildEnvelope({
        id: `legacy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: String(input),
        device: String(input),
        action: INGRESS_TELEMETRY,
        payload,
        ts: timestamp || Date.now(),
        cipher
      })
    }

    return this._commitEnvelope(envelope, { ordered: false })
  }

  // Append a record to the device ledger using ledger order (last key + 1)
  // rather than wall-clock time. Used for immutable grid revisions.
  async append(envelope) {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')
    if (!envelope || typeof envelope !== 'object') throw new Error('append requires an envelope')
    return this._commitEnvelope({ ...envelope }, { ordered: true })
  }

  async _commitEnvelope(envelope, { ordered }) {
    await this._authorize(envelope)

    // Attach instrument signature for auditability (private key stays in worklet).
    if (!envelope.sig) {
      envelope.sig = signEnvelope(envelope, this.identity.secretKey)
    }

    return this._withLedgerLock(async () => {
      const ts = envelope.ts || Date.now()
      const key = ordered
        ? await this._nextLedgerKey(envelope.device)
        : await this._uniqueLedgerKey(envelope.device, ts)
      await this.bee.put(key, {
        id: envelope.id,
        v: envelope.v ?? 1,
        from: envelope.from,
        device: envelope.device,
        action: envelope.action,
        payload: envelope.payload,
        cipher: envelope.cipher,
        nonce: envelope.nonce,
        sig: envelope.sig,
        instrument: this.publicKeyHex,
        accountId: envelope.accountId || null,
        ts,
        recordedAt: ts
      })
      this._queueConductionSync().catch(noop)
      return commitResponse(envelope.id, key, envelope.device, { recordedAt: ts })
    })
  }

  // Read a single ledger record by key. Returns { key, value } or null.
  async getRecord(key) {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')
    const entry = await this.bee.get(String(key))
    return entry || null
  }

  // True when this instrument wrote the record. New records carry `instrument`;
  // legacy records are checked by verifying the stored signature against this
  // instrument's public key.
  ownsRecord(value) {
    if (!value || !this.identity) return false
    if (value.instrument) return value.instrument === this.publicKeyHex
    if (!value.sig) return false
    const envelope = {
      id: value.id,
      v: value.v ?? 1,
      from: value.from,
      device: value.device,
      action: value.action,
      payload: value.payload,
      ts: value.ts,
      nonce: value.nonce,
      sig: value.sig
    }
    return verifyEnvelope(envelope, this.identity.publicKey)
  }

  async _withLedgerLock(fn) {
    const run = this._ledgerWriteChain.then(fn, fn)
    this._ledgerWriteChain = run.catch(() => {})
    return run
  }

  // Hard-delete an owned capture: the capture record, every matching grid
  // revision, and the Hyperdrive photo blob. Returns the deleted keys.
  async deleteCapture(key, originalValue = null) {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')
    const targetKey = String(key)
    const record = originalValue
      ? { key: targetKey, value: originalValue }
      : await this.getRecord(targetKey)
    if (!record || !record.value) {
      const err = new Error(`Record not found: ${targetKey}`)
      err.code = 'NOT_FOUND'
      throw err
    }
    const value = record.value
    if (!this.ownsRecord(value)) {
      const err = new Error('ACL denied: only the capturing instrument may delete this record')
      err.code = 'FAILED'
      throw err
    }

    const payload = value.payload || {}
    if (payload.kind === 'GRID_REVISION' || payload.originalKey) {
      const err = new Error('Only capture records can be deleted')
      err.code = 'BAD_REQUEST'
      throw err
    }
    if (payload.kind !== 'CAPTURE' && !payload.photoId) {
      const err = new Error('Only capture records can be deleted')
      err.code = 'BAD_REQUEST'
      throw err
    }
    const photoId = payload.photoId || null
    const device = value.device || 'radia'
    const keys = new Set([targetKey])

    if (photoId || payload.kind === 'CAPTURE') {
      for await (const entry of this.bee.createReadStream({
        gt: `conduction/${device}/`,
        lte: `conduction/${device}/\uFFFF`
      })) {
        const entryValue = entry.value || {}
        const entryPayload = entryValue.payload || {}
        if (entryValue.action !== GRID_REVISION) continue
        if (entryPayload.originalKey === targetKey || (photoId && entryPayload.photoId === photoId)) {
          keys.add(String(entry.key))
        }
      }
    }

    return this._withLedgerLock(async () => {
      const batch = this.bee.batch()
      for (const k of keys) await batch.del(k)
      await batch.flush()

      let photoDeleted = false
      if (photoId && this.photos) {
        try {
          await this.photos.del(this._photoPath(photoId))
          photoDeleted = true
        } catch (_) {
          // Photo removal is best-effort; the ledger delete still stands.
        }
      }
      return { deleted: true, keys: [...keys], photoId, photoDeleted }
    })
  }

  async _uniqueLedgerKey(device, ts) {
    let candidate = Number(ts)
    if (!Number.isFinite(candidate)) candidate = Date.now()
    for (;;) {
      const key = buildDbKey(device, candidate)
      if (!(await this.bee.get(key))) return key
      candidate += 1
    }
  }

  async _nextLedgerKey(device) {
    let last = null
    for await (const entry of this.bee.createReadStream({
      gt: `conduction/${device}/`,
      lte: `conduction/${device}/\uFFFF`,
      reverse: true,
      limit: 1
    })) {
      last = entry
      break
    }
    let suffix = 0
    if (last && typeof last.key === 'string') {
      const tail = last.key.slice(last.key.lastIndexOf('/') + 1)
      const parsed = Number(tail)
      if (Number.isFinite(parsed)) suffix = parsed
    }
    return buildDbKey(device, suffix + 1)
  }

  // Read back committed ingress records for a device, newest-first.
  async query(device, limit = 100) {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')
    const results = []
    const stream = this.bee.createReadStream({
      gt: `conduction/${device}/`,
      lte: `conduction/${device}/\uFFFF`,
      reverse: true,
      limit
    })
    for await (const entry of stream) results.push(entry)
    return results
  }

  // --- Internals -----------------------------------------------------------

  async _authorize(envelope) {
    if (!this.identity) throw new Error('Medulla not ready — call ready() first')

    const { from, device, nonce, sig } = envelope
    if (!device) throw new Error('device required')
    if (!from) throw new Error('from required')

    // ACL: first-party device writes must come from their owning app/device.
    // External devices (BLE) may write only if they have a coupling record.
    if (from !== device) {
      const coupled = await this._devicePublicKey(from)
      if (!coupled) {
        throw new Error(`ACL denied: '${from}' may not write device '${device}'`)
      }
    }

    // Replay protection: nonce must be fresh.
    if (!nonce) throw new Error('Missing nonce')
    const existing = await this.nonceBee.get(String(nonce))
    if (existing && existing.value && existing.value.expiresAt > Date.now()) {
      throw new Error('Replay detected: nonce already used')
    }
    await this.nonceBee.put(String(nonce), { usedAt: Date.now(), expiresAt: Date.now() + NONCE_TTL_MS })

    // Signature verification when provided. First-party host→worklet IPC may be
    // unsigned (private key never leaves worklet); external device packets must
    // be signed by their coupled key.
    if (sig) {
      const pkHex = await this._devicePublicKey(from)
      const pk = pkHex ? b4a.from(pkHex, 'hex') : this.identity.publicKey
      if (!verifyEnvelope(envelope, pk)) {
        throw new Error('Signature verification failed')
      }
    } else if (from !== device) {
      throw new Error('External device packets must be signed')
    }
  }

  async _devicePublicKey(deviceOrFrom) {
    // External devices (BLE/wearable) couple their own public key under their id.
    // Phone-owned devices (radia/cale) use the instrument keypair.
    // Unknown devices return null so the ACL check denies them (no silent fallback
    // to the instrument key — that would let any `from` write as the instrument).
    if (deviceOrFrom === this.publicKeyHex) return this.publicKeyHex
    const rec = await this.coupleBee.get(String(deviceOrFrom))
    if (rec && rec.value && rec.value.publicKey) return rec.value.publicKey
    return null
  }

  async _purgeExpiredNonces() {
    try {
      const now = Date.now()
      const toDelete = []
      for await (const entry of this.nonceBee.createReadStream({ reverse: false })) {
        if (entry.value && entry.value.expiresAt < now) toDelete.push(entry.key)
      }
      for (const key of toDelete) await this.nonceBee.del(key)
    } catch (_) {
      // non-fatal: best-effort cleanup
    }
  }

  // --- Photo capture (Hyperdrive image store) -------------------------------
  // Save a captured frame's bytes to the Hyperdrive photo store. The overlay-data
  // contract (radia units) is committed to the ledger separately and references
  // this path by id, so a peer can move the ratio lines against the image.
  _photoPath(id) {
    return `photos/${id}.jpg`
  }

  async savePhoto(id, buffer, meta = {}) {
    if (!this.photos) throw new Error('Medulla not ready — call ready() first')
    if (!id) throw new Error('photo id required')
    const buf = toBuffer(buffer)
    const path = this._photoPath(id)
    await this.photos.put(path, buf)
    return {
      id,
      path,
      bytes: buf.length,
      driveKey: this.photos.key ? b4a.toString(this.photos.key, 'hex') : null,
      savedAt: Date.now(),
      ...meta
    }
  }

  async getPhoto(id) {
    if (!this.photos) throw new Error('Medulla not ready — call ready() first')
    const entry = await this.photos.get(this._photoPath(id))
    if (!entry) return null
    const rs = this.photos.createReadStream(this._photoPath(id))
    const chunks = []
    for await (const chunk of rs) chunks.push(toBuffer(chunk))
    const buf = b4a.concat(chunks)
    return { id, path: this._photoPath(id), entry, bytes: buf.byteLength, buffer: buf }
  }

  async listPhotos(limit = 100) {
    if (!this.photos) throw new Error('Medulla not ready — call ready() first')
    const out = []
    for await (const entry of this.photos.entries({ limit })) {
      // hyperdrive entries() yields { seq, key, value }; the value is only
      // populated for some entry types, so derive the name from the key and
      // fetch the length via get() when available.
      const key = entry.key
      const rawName = typeof key === 'string' ? key : (key ? b4a.toString(key, 'utf-8') : null)
      // hyperdrive normalizes keys with a leading slash; strip it for a clean name.
      const name = rawName ? rawName.replace(/^\/+/, '') : null
      let length = null
      try {
        const e = await this.photos.get(name)
        if (e) length = e.length != null ? e.length : (e.size != null ? e.size : null)
      } catch (_) { /* best-effort */ }
      out.push({ seq: entry.seq, key, name, path: name, length, size: length })
    }
    return out
  }

  // --- Hyperswarm replication ----------------------------------------------
  // Announce on a topic derived from the ledger's discovery key and replicate
  // the Corestore with every peer. A remote peer that knows the ledger key can
  // then read the append-only ledger (see scripts/replicate-peer.mjs).
  async joinSwarm() {
    if (!this.bee) throw new Error('Medulla not ready — call ready() first')
    this.ensureSwarm()
    if (!this.swarmTopic) {
      this.swarmTopic = this.bee.core.discoveryKey
      const discovery = this.swarm.join(this.swarmTopic, { server: true, client: true })
      await discovery.flushed()
    }
    await this.resumeHopLinks()
    return this.swarmStatus()
  }

  // Create the Hyperswarm instance once. HOP-only connections get a protomux
  // channel but no ledger replication; ledger replication requires the ledger topic.
  ensureSwarm() {
    if (this.swarm) return this.swarm
    const swarmOpts = this.opts.swarm || {}
    this.swarm = new Hyperswarm(swarmOpts)
    this.swarm.on('connection', (conn, info) => this._onSwarmConnection(conn, info))
    return this.swarm
  }

  _onSwarmConnection(conn, info) {
    conn.on('error', noop)
    const remoteHex = b4a.toString(info.publicKey, 'hex')
    const topics = (info.topics || []).map((t) => b4a.toString(t, 'hex'))
    this.store.replicate(conn)

    const entry = { session: null, topics }
    entry.session = attachHopChannel(conn, {
      onOpen: () => this._onHopOpen(remoteHex, entry),
      onControl: (msg) => this._onHopControl(remoteHex, msg).catch(noop),
      onClose: () => {
        if (this.hopSessions.get(remoteHex) === entry) this.hopSessions.delete(remoteHex)
      }
    })
    this.hopSessions.set(remoteHex, entry)
    conn.on('close', () => {
      if (this.hopSessions.get(remoteHex) === entry) this.hopSessions.delete(remoteHex)
    })
  }

  // Channel is open on both sides: send the first-coupling inform, or resume any
  // saved topic this connection was found on.
  async _onHopOpen(remoteHex, entry) {
    const pendingCodename = this.hopPending.get(remoteHex)
    if (pendingCodename) {
      const link = await this._getLink(pendingCodename)
      if (link && link.status === 'pending') {
        entry.session.send(coupleInformMessage({
          codename: pendingCodename,
          conductID: link.conductID,
          hopPublicKey: remoteHex
        }))
        await this._updateLink(pendingCodename, (current) => {
          if (!current || current.status !== 'pending') return null
          const events = appendHopEvent(appendHopEvent(current.events, 'channel-open', remoteHex), 'inform')
          return { ...current, lastSeenAt: Date.now(), events }
        })
      }
      return
    }
    for (const topicHex of entry.topics) {
      const link = await this._linkByTopic(topicHex)
      if (link && link.hopPublicKey === remoteHex) {
        entry.session.send(reconnectResumeMessage({
          topic: topicHex,
          conductID: link.conductID,
          hopPublicKey: link.hopPublicKey
        }))
        await this._updateLink(link.codename, (current) => {
          if (!current || current.topic !== topicHex || current.hopPublicKey !== remoteHex) return null
          const events = appendHopEvent(appendHopEvent(current.events, 'channel-open', remoteHex), 'resume')
          return { ...current, status: 'listening', lastError: null, lastSeenAt: Date.now(), events }
        })
      }
    }
    const liveLink = await this._linkByHopKey(remoteHex)
    if (liveLink) this._drainConductionSync(liveLink.codename).catch(noop)
  }

  async _onHopControl(remoteHex, msg) {
    const event = parseHopControl(msg)
    if (!event) return
    if (event.kind === 'conduction-capability') {
      const link = await this._linkByHopKey(remoteHex)
      if (link) {
        await this._updateLink(link.codename, (current) => ({
          ...current,
          capabilities: event.capabilities
        }))
        await this._updateSync(link.codename, (current) => ({
          ...current,
          capabilities: event.capabilities
        }))
        if (event.capabilities.includes(CONDUCTION_CAPABILITY)) {
          this._drainConductionSync(link.codename).catch(noop)
        }
      }
      return
    }
    if (event.kind === 'conduction-complete') {
      await this._handleConductionComplete(remoteHex, event.data)
      return
    }
    if (event.kind === 'conduction-failed') {
      await this._handleConductionFailed(remoteHex, event.data)
      return
    }
    if (event.kind === 'topic') {
      const pendingCodename = this.hopPending.get(remoteHex)
      if (!pendingCodename) return
      const link = await this._getLink(pendingCodename)
      if (!link || link.hopPublicKey !== remoteHex) return
      if (!/^[0-9a-f]{64}$/i.test(event.topic)) return
      const topicHex = event.topic.toLowerCase()
      const ledgerHex = this.bee ? b4a.toString(this.bee.core.discoveryKey, 'hex') : null
      if (topicHex === ledgerHex) return
      this.hopPending.delete(remoteHex)
      await this._updateLink(pendingCodename, (current) => {
        if (!current || current.hopPublicKey !== remoteHex) return null
        const events = appendHopEvent(current.events, 'topic', topicHex)
        return { ...current, topic: topicHex, status: 'listening', lastError: null, lastSeenAt: Date.now(), events }
      })
      this.swarm.join(b4a.from(topicHex, 'hex'), { server: true, client: true })
      return
    }
    if (event.kind === 'accepted') {
      const link = await this._linkByTopic(event.topic)
      if (link) {
        await this._updateLink(link.codename, (current) => {
          if (!current || current.topic !== event.topic) return null
          const events = appendHopEvent(current.events, 'accepted', event.topic)
          return { ...current, status: 'listening', lastError: null, lastSeenAt: Date.now(), events }
        })
      }
      return
    }
    if (event.kind === 'rejected') {
      const link = await this._linkByTopic(event.topic)
      if (!link) return
      if (this.swarm) await this.swarm.leave(b4a.from(event.topic, 'hex')).catch(noop)
      await this._updateLink(link.codename, (current) => {
        if (!current || current.topic !== event.topic) return null
        const events = appendHopEvent(current.events, 'rejected', event.topic)
        return { ...current, topic: null, status: 'unbound', lastError: 'HOP no longer recognises this link', events }
      })
    }
  }

  // --- HOP instrument links --------------------------------------------------

  async _getLink(codename) {
    const rec = await this.hopBee.get(String(codename))
    return rec ? rec.value : null
  }

  async _putLink(rec) {
    rec.updatedAt = Date.now()
    await this.hopBee.put(rec.codename, rec)
    return rec
  }

  async _updateLink(codename, fn) {
    const run = async () => {
      const current = await this._getLink(codename)
      if (!current) return null
      const next = fn(current)
      if (!next) return current
      return this._putLink(next)
    }
    const result = this._hopWriteChain.then(run, run)
    this._hopWriteChain = result.then(noop, noop)
    return result
  }

  async _linkByTopic(topicHex) {
    for await (const entry of this.hopBee.createReadStream()) {
      if (entry.value && entry.value.topic === topicHex) return entry.value
    }
    return null
  }

  async _linkByHopKey(hopPublicKey) {
    for await (const entry of this.hopBee.createReadStream()) {
      if (entry.value && entry.value.hopPublicKey === hopPublicKey) return entry.value
    }
    return null
  }

  async _getSync(codename) {
    const rec = await this.hopSyncBee.get(String(codename))
    return rec ? rec.value : null
  }

  async _putSync(rec) {
    rec.updatedAt = Date.now()
    await this.hopSyncBee.put(rec.codename, rec)
    return rec
  }

  async _updateSync(codename, fn) {
    const run = async () => {
      const current = await this._getSync(codename)
      if (!current) return null
      const next = fn(current)
      if (!next) return current
      return this._putSync(next)
    }
    const result = this._conductionSyncChain.then(run, run)
    this._conductionSyncChain = result.then(noop, noop)
    return result
  }

  // Start a new instrument link from a scanned HOP address. Resolves with the
  // link record once HOP answers with a topic, or with status 'pending' on timeout.
  async linkHop({ hopAddress, conductID, name = null, timeoutMs = HOP_DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.hopBee) throw new Error('Medulla not ready — call ready() first')
    const parsed = parseHopAddress(hopAddress)
    const existing = await this._getLink(parsed.codename)
    if (existing && existing.status === 'listening') return existing

    const rec = {
      codename: parsed.codename,
      hopPublicKey: parsed.hopPublicKey,
      conductID: conductID || this.publicKeyHex,
      name: name || parsed.invite?.name || null,
      topic: null,
      status: 'pending',
      activeNetworkKey: null,
      createdAt: Date.now(),
      lastError: null,
      events: appendHopEvent(null, 'created', parsed.hopPublicKey)
    }
    await this._putLink(rec)
    this.ensureSwarm()
    this.hopPending.set(parsed.hopPublicKey, parsed.codename)

    const live = this.hopSessions.get(parsed.hopPublicKey)
    if (live) {
      live.session.send(coupleInformMessage({
        codename: parsed.codename,
        conductID: rec.conductID,
        hopPublicKey: parsed.hopPublicKey
      }))
      await this._updateLink(parsed.codename, (current) => {
        return { ...current, lastSeenAt: Date.now(), events: appendHopEvent(current.events, 'inform') }
      })
    } else {
      await this._updateLink(parsed.codename, (current) => {
        return { ...current, events: appendHopEvent(current.events, 'dial', parsed.hopPublicKey) }
      })
      this.swarm.joinPeer(b4a.from(parsed.hopPublicKey, 'hex'))
    }

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const current = await this._getLink(parsed.codename)
      if (current && current.status !== 'pending') return current
      await new Promise((r) => setTimeout(r, HOP_POLL_MS))
    }
    const current = await this._getLink(parsed.codename)
    if (current && current.status === 'pending') {
      await this._updateLink(parsed.codename, (latest) => {
        if (!latest || latest.status !== 'pending') return null
        return {
          ...latest,
          lastError: 'No topic from HOP — codename may be unknown, scan a new QR',
          events: appendHopEvent(latest.events, 'timeout', parsed.hopPublicKey)
        }
      })
    }
    return this._getLink(parsed.codename)
  }

  async hopStatus(codename) {
    if (codename) {
      const link = await this._getLink(codename)
      return { ...(link || { codename, status: 'unknown' }), peers: this._peersForLink(link) }
    }
    return this.listHopLinks()
  }

  async listHopLinks() {
    const out = []
    for await (const entry of this.hopBee.createReadStream()) {
      out.push({ ...entry.value, peers: this._peersForLink(entry.value) })
    }
    return out
  }

  _peersForLink(link) {
    if (!link) return 0
    return this.hopSessions.has(link.hopPublicKey) ? 1 : 0
  }

  async _ledgerKeys(device = 'radia') {
    const keys = []
    const stream = this.bee.createReadStream({
      gt: `conduction/${device}/`,
      lte: `conduction/${device}/\uFFFF`
    })
    for await (const entry of stream) keys.push(entry.key)
    return keys
  }

  async _buildConductionManifest(link, { full = false } = {}) {
    const keys = await this._ledgerKeys('radia')
    const photos = await this.listPhotos(10000)
    const photoPaths = photos.map((photo) => photo.path)
    const bytes = photos.reduce((sum, photo) => sum + (photo.length || photo.size || 0), 0)
    return {
      full,
      ledgerKey: b4a.toString(this.bee.core.key, 'hex'),
      ledgerDiscoveryKey: b4a.toString(this.bee.core.discoveryKey, 'hex'),
      driveKey: this.photos.key ? b4a.toString(this.photos.key, 'hex') : null,
      keys,
      photoPaths,
      count: keys.length,
      photoCount: photoPaths.length,
      bytes,
      latestKey: keys.length ? keys[keys.length - 1] : null
    }
  }

  async _sendConductionRequest(codename, { full = false } = {}) {
    const link = await this._getLink(codename)
    if (!link || link.status !== 'listening') throw new Error('HOP link is not listening')
    const session = this.hopSessions.get(link.hopPublicKey)
    if (!session || !session.session) throw new Error('HOP link is not live')
    const manifest = await this._buildConductionManifest(link, { full })
    const id = `sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await this._updateSync(codename, (current) => ({
      ...current,
      enabled: true,
      status: 'syncing',
      pendingId: id,
      pendingKeys: manifest.keys,
      pendingPhotoPaths: manifest.photoPaths,
      pendingCount: manifest.count,
      pendingPhotoCount: manifest.photoCount,
      pendingBytes: manifest.bytes,
      sourceLedgerKey: manifest.ledgerKey,
      sourceDriveKey: manifest.driveKey,
      lastRequestedAt: Date.now(),
      lastError: null
    }))
    session.session.send(conductionRequestMessage({
      id,
      codename,
      conductID: link.conductID,
      hopPublicKey: link.hopPublicKey,
      ...manifest
    }))
    return id
  }

  async _waitForConduction(codename, id, timeoutMs = CONDUCTION_DEFAULT_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const sync = await this._getSync(codename)
      if (!sync || sync.pendingId !== id) return sync
      if (sync.status === 'synced' || sync.status === 'error' || sync.status === 'unsupported') return sync
      await new Promise((resolve) => setTimeout(resolve, HOP_POLL_MS))
    }
    return this._updateSync(codename, (current) => ({
      ...current,
      status: 'error',
      lastError: 'Conduction sync timed out',
      pendingId: null
    }))
  }

  async conductionStart(codename) {
    if (!this.hopSyncBee) throw new Error('Medulla not ready — call ready() first')
    const link = await this._getLink(codename)
    if (!link) throw new Error(`No HOP link for codename: ${codename}`)
    if (link.status !== 'listening') throw new Error('HOP link is not listening')
    const capabilities = Array.isArray(link.capabilities) ? link.capabilities : []
    const existing = await this._getSync(codename)
    const base = existing || {
      codename,
      conductID: link.conductID,
      hopPublicKey: link.hopPublicKey,
      enabled: false,
      status: 'idle',
      capabilities: [],
      syncedKeys: [],
      syncedCount: 0,
      photoCount: 0,
      bytes: 0,
      createdAt: Date.now(),
      lastError: null
    }
    if (!capabilities.includes(CONDUCTION_CAPABILITY)) {
      return this._putSync({
        ...base,
        enabled: false,
        status: 'unsupported',
        capabilities,
        lastError: 'HOP osmosis update required'
      })
    }
    if (!this.hopSessions.has(link.hopPublicKey)) {
      return this._putSync({
        ...base,
        enabled: false,
        status: 'waiting',
        capabilities,
        lastError: 'HOP link is not live'
      })
    }
    await this._putSync({
      ...base,
      enabled: true,
      status: 'waiting',
      capabilities,
      lastError: null
    })
    const id = await this._sendConductionRequest(codename, { full: !base.lastSyncedAt })
    return this._waitForConduction(codename, id)
  }

  async conductionStop(codename) {
    return this._updateSync(codename, (current) => ({
      ...current,
      enabled: false,
      pendingId: null,
      pendingKeys: [],
      pendingPhotoPaths: [],
      lastError: null
    }))
  }

  async conductionStatus(codename) {
    if (codename) return this._getSync(codename)
    const out = []
    for await (const entry of this.hopSyncBee.createReadStream()) out.push(entry.value)
    return out
  }

  async _queueConductionSync() {
    for await (const entry of this.hopSyncBee.createReadStream()) {
      const sync = entry.value
      if (!sync || !sync.enabled) continue
      await this._updateSync(sync.codename, (current) => ({ ...current, dirty: true }))
      this._drainConductionSync(sync.codename).catch(noop)
    }
  }

  async _drainConductionSync(codename) {
    const sync = await this._getSync(codename)
    if (!sync || !sync.enabled) return
    if (sync.status === 'syncing' || sync.status === 'waiting') return
    const link = await this._getLink(codename)
    if (!link || link.status !== 'listening') return
    if (!this.hopSessions.has(link.hopPublicKey)) return
    const capabilities = Array.isArray(link.capabilities) ? link.capabilities : sync.capabilities || []
    if (!capabilities.includes(CONDUCTION_CAPABILITY)) return
    await this._sendConductionRequest(codename, { full: !sync.lastSyncedAt })
  }

  async _handleConductionComplete(remoteHex, data) {
    const link = await this._linkByHopKey(remoteHex)
    if (!link) return
    const sync = await this._getSync(link.codename)
    if (!sync || (data.id && sync.pendingId && data.id !== sync.pendingId)) return
    const merged = new Set([...(sync.syncedKeys || []), ...(sync.pendingKeys || [])])
    const syncedKeys = Array.from(merged).slice(-SYNC_KEY_LIMIT)
    const next = await this._updateSync(link.codename, (current) => ({
      ...current,
      status: 'synced',
      syncedKeys,
      syncedCount: data.count ?? current.pendingCount ?? syncedKeys.length,
      photoCount: data.photoCount ?? current.pendingPhotoCount ?? 0,
      bytes: data.bytes ?? current.pendingBytes ?? 0,
      latestKey: data.latestKey ?? current.latestKey ?? null,
      sinkLedgerKey: data.sinkLedgerKey || current.sinkLedgerKey || null,
      sinkDriveKey: data.sinkDriveKey || current.sinkDriveKey || null,
      lastSyncedAt: data.syncedAt || Date.now(),
      lastError: null,
      pendingId: null,
      pendingKeys: [],
      pendingPhotoPaths: []
    }))
    if (next.dirty) {
      await this._updateSync(link.codename, (current) => ({ ...current, dirty: false }))
      this._drainConductionSync(link.codename).catch(noop)
    }
  }

  async _handleConductionFailed(remoteHex, data) {
    const link = await this._linkByHopKey(remoteHex)
    if (!link) return
    const sync = await this._getSync(link.codename)
    if (!sync || (data.id && sync.pendingId && data.id !== sync.pendingId)) return
    await this._updateSync(link.codename, (current) => ({
      ...current,
      status: 'error',
      lastError: data.message || 'Conduction sync failed',
      pendingId: null,
      pendingKeys: [],
      pendingPhotoPaths: [],
      dirty: false
    }))
  }

  // Re-join the saved topic and re-announce to HOP. Used for a manual retry.
  async hopReconnect(codename) {
    const link = await this._getLink(codename)
    if (!link) throw new Error(`No HOP link for codename: ${codename}`)
    if (!link.topic) throw new Error('Link has no topic — couple again with a new QR')
    this.ensureSwarm()
    this.swarm.join(b4a.from(link.topic, 'hex'), { server: true, client: true })
    const live = this.hopSessions.get(link.hopPublicKey)
    if (live) {
      live.session.send(reconnectResumeMessage({ topic: link.topic, conductID: link.conductID, hopPublicKey: link.hopPublicKey }))
      return this._updateLink(codename, (current) => {
        const events = appendHopEvent(appendHopEvent(current.events, 'reconnect'), 'resume')
        return { ...current, status: 'listening', lastError: null, lastSeenAt: Date.now(), events }
      })
    }
    return this._updateLink(codename, (current) => {
      return { ...current, status: 'pending', lastError: null, events: appendHopEvent(current.events, 'reconnect') }
    })
  }

  // Join every saved topic. Called on swarm start so the app reconnects without a rescan.
  async resumeHopLinks() {
    if (!this.swarm) return
    for await (const entry of this.hopBee.createReadStream()) {
      const link = entry.value
      if (!link || !link.topic || link.status === 'unbound') continue
      this.swarm.join(b4a.from(link.topic, 'hex'), { server: true, client: true })
      if (link.status !== 'listening') {
        await this._updateLink(link.codename, (current) => {
          return { ...current, status: 'listening', events: appendHopEvent(current.events, 'resume') }
        })
      }
    }
  }

  // Remove the local link: leave its topic and delete the record. Radia then
  // needs a fresh QR scan to couple again.
  async hopForget(codename) {
    const link = await this._getLink(codename)
    if (!link) return { forgotten: false, codename }
    if (link.topic && this.swarm) await this.swarm.leave(b4a.from(link.topic, 'hex')).catch(noop)
    this.hopPending.delete(link.hopPublicKey)
    await this.hopBee.del(String(codename))
    await this.hopSyncBee.del(String(codename))
    return { forgotten: true, codename }
  }

  swarmStatus() {
    return {
      joined: !!this.swarm,
      topic: this.swarmTopic ? b4a.toString(this.swarmTopic, 'hex') : null,
      ledgerKey: this.bee && this.bee.core.key ? b4a.toString(this.bee.core.key, 'hex') : null,
      peers: this.swarm ? this.swarm.connections.size : 0,
      hopPeers: this.hopSessions.size,
      hopPending: this.hopPending.size,
      hopTopics: this.swarm ? this.swarm.topics.size : 0,
      suspended: this.suspended
    }
  }


  // --- Lifecycle -----------------------------------------------------------
  // Idempotent: the host may call suspend/resume more than once (AppState
  // events and Bare lifecycle can both fire).
  async suspend() {
    if (this.suspended) return
    this.suspended = true
    if (this.swarm) await this.swarm.suspend()
    if (this.store) await this.store.suspend()
  }

  async resume() {
    if (!this.suspended) return
    this.suspended = false
    if (this.store) await this.store.resume()
    if (this.swarm) await this.swarm.resume()
  }

  async close() {
    for (const { session } of this.hopSessions.values()) session.close()
    this.hopSessions.clear()
    this.hopPending.clear()
    if (this.swarm) {
      await this.swarm.destroy()
      this.swarm = null
    }
    if (this.photos) await this.photos.close()
    if (this.store) await this.store.close()
  }
}

function noop() {}

const HOP_EVENT_LIMIT = 20

function appendHopEvent(events, event, detail) {
  const out = Array.isArray(events) ? events.slice(-(HOP_EVENT_LIMIT - 1)) : []
  out.push({ ts: Date.now(), event, ...(detail ? { detail } : {}) })
  return out
}

function toBuffer(data) {
  if (b4a.isBuffer(data)) return data
  if (data instanceof Uint8Array) return b4a.from(data.buffer, data.byteOffset, data.byteLength)
  if (Array.isArray(data)) return b4a.from(data)
  if (typeof data === 'string') return b4a.from(data, 'base64')
  if (data && data.type === 'Buffer' && Array.isArray(data.data)) return b4a.from(data.data)
  throw new Error('Unsupported photo buffer type')
}

// Re-export protocol helpers so host shells and worklets share one import path.
export {
  buildDbKey,
  parsePacket,
  commitResponse,
  egressResponse,
  signEnvelope,
  verifyEnvelope,
  createNonce,
  buildEnvelope,
  buildSignedEnvelope,
  signableBytes
} from './ingress.mjs'
