// src/hop-address.mjs — parse a BentoBoxDS HOP invite address (from its QR code).
// Pure JS: safe for the React Native bundle (imported via '@conduction/medulla/hop-address').
import b4a from 'b4a'

const HEX_KEY = /^[0-9a-f]{64}$/i
const CONDUCTION_PREFIX = 'hop-conduction:'

export function parseHopAddress(value) {
  if (value == null) throw new Error('HOP address required')
  const raw = String(value).trim()

  if (raw.startsWith('hop:')) {
    const body = raw.slice(4)
    const hopPublicKey = body.slice(0, 64)
    const codename = body.slice(64)
    return validate({ hopPublicKey, codename, raw })
  }

  if (raw.startsWith(CONDUCTION_PREFIX)) {
    let invite
    try {
      const encoded = raw.slice(CONDUCTION_PREFIX.length).replace(/=+$/, '')
      if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('bad base64url')
      const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
      invite = JSON.parse(b4a.toString(b4a.from(padded, 'base64'), 'utf-8'))
    } catch (_) {
      throw new Error('Conduction invite is malformed')
    }
    if (invite.v !== 1 || invite.type !== 'conduction-invite') {
      throw new Error('Unsupported conduction invite')
    }
    const hopPublicKey = invite.hopPublicKey || invite.publickey || invite.peerkey
    if (!hopPublicKey) throw new Error('Conduction invite is missing a 64-hex HOP public key')
    return validate({ hopPublicKey, codename: invite.codename, raw, invite })
  }

  if (raw.startsWith('{')) {
    let obj
    try {
      obj = JSON.parse(raw)
    } catch (_) {
      throw new Error('HOP address JSON is malformed')
    }
    const hopPublicKey = obj.hopPublicKey || obj.publickey || obj.peerkey
    return validate({ hopPublicKey, codename: obj.codename, raw, invite: obj })
  }

  throw new Error('Not a HOP address (expected hop:<64-hex-key><codename> or hop-conduction:<invite>)')
}

function validate({ hopPublicKey, codename, raw, invite }) {
  if (typeof hopPublicKey !== 'string' || !HEX_KEY.test(hopPublicKey)) {
    throw new Error('HOP public key must be 64 hex characters')
  }
  if (typeof codename !== 'string' || codename.trim().length === 0) {
    throw new Error('HOP codename is missing')
  }
  const out = { hopPublicKey: hopPublicKey.toLowerCase(), codename: codename.trim(), raw }
  if (invite) {
    out.invite = {
      name: invite.name || '',
      accountId: invite.accountId || '',
      expiresAt: invite.expiresAt || null
    }
  }
  return out
}
