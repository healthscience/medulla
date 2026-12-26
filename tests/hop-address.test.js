import { describe, it, expect } from 'vitest'
import { parseHopAddress } from '../src/hop-address.mjs'
import { coupleInformMessage, reconnectResumeMessage, parseHopControl } from '../src/hop-protocol.mjs'

const KEY = 'a'.repeat(64)

const conductionAddress = (invite) => {
  return 'hop-conduction:' + Buffer.from(JSON.stringify(invite)).toString('base64url')
}

describe('parseHopAddress', () => {
  it('parses hop:<64-hex><codename>', () => {
    expect(parseHopAddress(`hop:${KEY}codename-1`)).toEqual({ hopPublicKey: KEY, codename: 'codename-1', raw: `hop:${KEY}codename-1` })
  })
  it('lowercases the key', () => {
    expect(parseHopAddress(`hop:${'A'.repeat(64)}x`).hopPublicKey).toBe('a'.repeat(64))
  })
  it('rejects short or non-hex keys', () => {
    expect(() => parseHopAddress('hop:short')).toThrow(/64 hex/)
    expect(() => parseHopAddress(`hop:${'z'.repeat(64)}x`)).toThrow(/64 hex/)
  })
  it('rejects a missing codename', () => {
    expect(() => parseHopAddress(`hop:${KEY}`)).toThrow(/codename/)
  })
  it('accepts JSON payloads', () => {
    expect(parseHopAddress(JSON.stringify({ publickey: KEY, codename: 'c' })).codename).toBe('c')
  })
  it('accepts BentoBoxDS hop-conduction invites with a HOP public key', () => {
    const parsed = parseHopAddress(conductionAddress({
      v: 1,
      type: 'conduction-invite',
      codename: 'codename-1',
      hopPublicKey: KEY.toUpperCase(),
      name: 'radia',
      accountId: 'acct-1',
      expiresAt: 123
    }))
    expect(parsed).toMatchObject({
      hopPublicKey: KEY,
      codename: 'codename-1',
      invite: { name: 'radia', accountId: 'acct-1', expiresAt: 123 }
    })
  })
  it('accepts lowercase publickey and peerkey aliases', () => {
    expect(parseHopAddress(conductionAddress({ v: 1, type: 'conduction-invite', codename: 'c', publickey: KEY })).hopPublicKey).toBe(KEY)
    expect(parseHopAddress(conductionAddress({ v: 1, type: 'conduction-invite', codename: 'c', peerkey: KEY })).hopPublicKey).toBe(KEY)
  })
  it('rejects conduction invites without a HOP public key', () => {
    expect(() => parseHopAddress(conductionAddress({ v: 1, type: 'conduction-invite', codename: 'c' }))).toThrow(/HOP public key/)
  })
  it('rejects malformed and unsupported conduction invites', () => {
    expect(() => parseHopAddress('hop-conduction:%%%')).toThrow(/malformed/)
    expect(() => parseHopAddress(conductionAddress({ v: 2, type: 'conduction-invite', codename: 'c', hopPublicKey: KEY }))).toThrow(/Unsupported/)
  })
  it('rejects non-HOP strings', () => {
    expect(() => parseHopAddress('acct-123')).toThrow(/Not a HOP address/)
  })
})

describe('HOP control messages', () => {
  it('couple inform carries role instrument and the stable conductID', () => {
    const m = coupleInformMessage({ codename: 'c', conductID: 'b'.repeat(64), hopPublicKey: KEY })
    expect(m.type).toBe('peer-codename-inform')
    expect(m.data).toMatchObject({ inviteCode: 'c', publickey: 'b'.repeat(64), conductID: 'b'.repeat(64), peerkey: KEY, role: 'instrument' })
  })
  it('reconnect resume carries topic and role', () => {
    const m = reconnectResumeMessage({ topic: 't', conductID: 'b', hopPublicKey: KEY })
    expect(m.type).toBe('peer-reconnect-resume')
    expect(m.data).toMatchObject({ topic: 't', publickey: 'b', role: 'instrument' })
  })
  it('parses topic, rejected and accepted replies, ignores others', () => {
    expect(parseHopControl({ type: 'topic-reconnect-id', data: { topic: 'x', codename: 'c' } })).toMatchObject({ kind: 'topic', topic: 'x' })
    expect(parseHopControl({ type: 'peer-reconnect-rejected', data: { topic: 'x' } })).toEqual({ kind: 'rejected', topic: 'x' })
    expect(parseHopControl({ type: 'peer-reconnect-accepted', data: { topic: 'x' } })).toEqual({ kind: 'accepted', topic: 'x' })
    expect(parseHopControl({ type: 'public-library', data: {} })).toBeNull()
    expect(parseHopControl(null)).toBeNull()
  })
})
