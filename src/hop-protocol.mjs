// src/hop-protocol.mjs — Protomux adapter mirroring holepunch-hop's 'holepunch-hop'
// channel. Message slot 0 is JSON control, slot 1 is the osmosis frame (ignored by
// medulla but registered so message ids line up with HOP).
import Protomux from 'protomux'
import c from 'compact-encoding'

export const HOP_CHANNEL = 'holepunch-hop'

const osmosisSchema = {
  preencode(state, m) {
    c.uint.preencode(state, m.action)
    c.float64.preencode(state, m.heliAngle)
    c.float32.preencode(state, m.entropy)
    c.buffer.preencode(state, m.ecsVector)
  },
  encode(state, m) {
    c.uint.encode(state, m.action)
    c.float64.encode(state, m.heliAngle)
    c.float32.encode(state, m.entropy)
    c.buffer.encode(state, m.ecsVector)
  },
  decode(state) {
    return {
      action: c.uint.decode(state),
      heliAngle: c.float64.decode(state),
      entropy: c.float32.decode(state),
      ecsVector: c.buffer.decode(state)
    }
  }
}

// Attach the holepunch-hop channel to a connection. Returns a session handle with
// send(payload) and close(). onControl receives each decoded JSON control message.
export function attachHopChannel(conn, { onControl = () => {}, onOpen = () => {}, onClose = () => {} } = {}) {
  const mux = Protomux.from(conn)
  const channel = mux.createChannel({
    protocol: HOP_CHANNEL,
    onopen: () => onOpen(),
    onclose: () => onClose()
  })
  if (!channel) return null
  const control = channel.addMessage({
    encoding: c.json,
    onmessage: (data) => onControl(data)
  })
  channel.addMessage({ encoding: osmosisSchema, onmessage: () => {} })
  channel.open()
  return {
    channel,
    send(payload) {
      control.send(payload)
    },
    close() {
      channel.close()
    }
  }
}

// Build the first-coupling message HOP expects. `role` lets HOP distinguish an
// instrument coupling from a warm peer.
export function coupleInformMessage({ codename, conductID, hopPublicKey }) {
  return {
    type: 'peer-codename-inform',
    action: 'set',
    data: {
      inviteCode: codename,
      publickey: conductID,
      conductID,
      peerkey: hopPublicKey,
      role: 'instrument',
      instrument: 'radia',
      protocol: 'conduction/medulla/v1'
    }
  }
}

export function reconnectResumeMessage({ topic, conductID, hopPublicKey }) {
  return {
    type: 'peer-reconnect-resume',
    data: {
      topic,
      publickey: conductID,
      conductID,
      peerkey: hopPublicKey,
      role: 'instrument',
      instrument: 'radia'
    }
  }
}

export function conductionCapabilityMessage(capabilities = ['conduction-osmosis-v1']) {
  return {
    type: 'conduction-osmosis-capability',
    data: { capabilities }
  }
}

export function conductionRequestMessage({
  id,
  codename,
  conductID,
  hopPublicKey,
  full,
  ledgerKey,
  ledgerDiscoveryKey,
  driveKey,
  keys,
  photoPaths,
  count,
  photoCount,
  bytes,
  latestKey
}) {
  return {
    type: 'conduction-osmosis-request',
    data: {
      id,
      codename,
      conductID,
      hopPublicKey,
      full: !!full,
      ledgerKey,
      ledgerDiscoveryKey,
      driveKey,
      keys: Array.isArray(keys) ? keys : [],
      photoPaths: Array.isArray(photoPaths) ? photoPaths : [],
      count: count || 0,
      photoCount: photoCount || 0,
      bytes: bytes || 0,
      latestKey: latestKey || null
    }
  }
}

// Returns a typed control event, or null for anything medulla does not handle.
export function parseHopControl(msg) {
  if (!msg || typeof msg !== 'object') return null
  if (msg.type === 'topic-reconnect-id' && msg.data && typeof msg.data.topic === 'string') {
    return { kind: 'topic', topic: msg.data.topic, codename: msg.data.codename ?? null, conductID: msg.data.conductID ?? null }
  }
  if (msg.type === 'peer-reconnect-rejected' && msg.data && typeof msg.data.topic === 'string') {
    return { kind: 'rejected', topic: msg.data.topic }
  }
  if (msg.type === 'peer-reconnect-accepted' && msg.data && typeof msg.data.topic === 'string') {
    return { kind: 'accepted', topic: msg.data.topic }
  }
  if (msg.type === 'conduction-osmosis-capability') {
    return { kind: 'conduction-capability', capabilities: Array.isArray(msg.data?.capabilities) ? msg.data.capabilities : [] }
  }
  if (msg.type === 'conduction-osmosis-complete' && msg.data) {
    return { kind: 'conduction-complete', data: msg.data }
  }
  if (msg.type === 'conduction-osmosis-failed' && msg.data) {
    return { kind: 'conduction-failed', data: msg.data }
  }
  return null
}
