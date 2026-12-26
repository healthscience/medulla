// src/rpc-protocol.mjs — host <-> worker RPC contract for @conduction/medulla.
//
// Pure JavaScript (only depends on b4a): safe to import from a React Native host
// bundle (Metro) as well as from the Bare worker and Node tests. Never import
// sodium-native, corestore or any other native module from here.
//
// Transport: bare-rpc requests over the Bare Kit worker IPC stream. Every request
// carries one JSON document in `req.data` and is answered with one JSON document:
//   { ok: true,  result: <any> }
//   { ok: false, error: { message, code } }
import b4a from 'b4a'

export const PROTOCOL = 'conduction/medulla/v1'

// Message/record type tags (shared with ingress.mjs and the ledger records).
export const INGRESS_TELEMETRY = 'INGRESS_TELEMETRY'
export const EGRESS_TELEMETRY = 'EGRESS_TELEMETRY'
export const COUPLE = 'COUPLE'
export const VERIFY = 'VERIFY'
export const COUPLED = 'COUPLED'
export const VERIFIED = 'VERIFIED'
export const MEDULLA_READY = 'MEDULLA_READY'
export const MEDULLA_ERROR = 'MEDULLA_ERROR'
export const INGRESS_COMMITTED = 'INGRESS_COMMITTED'
export const SAVE_PHOTO = 'SAVE_PHOTO'
export const GET_PHOTO = 'GET_PHOTO'
export const LIST_PHOTOS = 'LIST_PHOTOS'
export const PHOTO_SAVED = 'PHOTO_SAVED'
export const PHOTO_LIST = 'PHOTO_LIST'
export const PHOTO_RETRIEVED = 'PHOTO_RETRIEVED'
export const GRID_REVISION = 'GRID_REVISION'
export const DELETE_CAPTURE = 'DELETE_CAPTURE'

// bare-rpc command codes. Append only; never renumber.
export const COMMAND = Object.freeze({
  INIT: 1,
  STATUS: 2,
  INGEST: 3,
  QUERY: 4,
  COUPLE: 5,
  LIST_COUPLINGS: 6,
  VERIFY: 7,
  SAVE_PHOTO: 8,
  GET_PHOTO: 9,
  LIST_PHOTOS: 10,
  SUSPEND: 11,
  RESUME: 12,
  SWARM_JOIN: 13,
  SWARM_STATUS: 14,
  CLOSE: 15,
  SAVE_GRID_PROFILE: 16,
  GET_GRID_PROFILE: 17,
  SAVE_GRID_REVISION: 18,
  DELETE_CAPTURE: 19,
  HOP_LINK: 20,
  HOP_STATUS: 21,
  HOP_LIST: 22,
  HOP_RECONNECT: 23,
  HOP_FORGET: 24,
  UNCOUPLE: 25,
  HOP_CONDUCTION_START: 26,
  HOP_CONDUCTION_STOP: 27,
  HOP_CONDUCTION_STATUS: 28
})

export const COMMAND_NAME = Object.freeze(
  Object.fromEntries(Object.entries(COMMAND).map(([name, code]) => [code, name]))
)

// Error codes carried in `{ ok: false, error: { code } }`.
export const ERROR = Object.freeze({
  NOT_INITIALISED: 'NOT_INITIALISED',
  BAD_REQUEST: 'BAD_REQUEST',
  UNKNOWN_COMMAND: 'UNKNOWN_COMMAND',
  NOT_FOUND: 'NOT_FOUND',
  FAILED: 'FAILED'
})

export function encode(value) {
  return b4a.from(JSON.stringify(value === undefined ? null : value), 'utf-8')
}

export function decode(buffer) {
  if (buffer == null || buffer.byteLength === 0) return null
  return JSON.parse(b4a.toString(buffer, 'utf-8'))
}

export function okReply(result) {
  return { ok: true, result: result === undefined ? null : result }
}

export function errorReply(err, fallbackCode = ERROR.FAILED) {
  return {
    ok: false,
    error: {
      message: (err && err.message) || String(err),
      code: (err && typeof err.code === 'string' && err.code) || fallbackCode
    }
  }
}

export class MedullaRPCError extends Error {
  constructor(message, code = ERROR.FAILED, command = null) {
    super(message)
    this.name = 'MedullaRPCError'
    this.code = code
    this.command = command
  }
}

// Turn a reply document back into a result, or throw a MedullaRPCError.
export function unwrapReply(doc, command = null) {
  if (!doc || typeof doc !== 'object') {
    throw new MedullaRPCError('Malformed reply from medulla worker', ERROR.FAILED, command)
  }
  if (doc.ok) return doc.result
  const e = doc.error || {}
  throw new MedullaRPCError(e.message || 'Medulla request failed', e.code || ERROR.FAILED, command)
}

// expo-file-system returns `file:///data/user/0/<pkg>/files/`; Corestore wants a
// plain POSIX path. Strips the scheme, decodes %-escapes and trailing slashes.
export function toPosixPath(uriOrPath) {
  let p = String(uriOrPath || '')
  if (p.startsWith('file://')) p = p.slice('file://'.length)
  try {
    p = decodeURIComponent(p)
  } catch (_) {
    // keep as-is if it is not valid percent-encoding
  }
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

export function joinPath(base, name) {
  const b = toPosixPath(base)
  return b.endsWith('/') ? b + name : `${b}/${name}`
}
