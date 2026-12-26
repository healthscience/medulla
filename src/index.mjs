// src/index.mjs
// Public entry point for @conduction/medulla (Bare worker / Node side; pulls in
// native modules). React Native hosts import '@conduction/medulla/protocol' and
// '@conduction/medulla/client' instead, and run './worker' via expo-bare-kit.
export { COMMAND, COMMAND_NAME, ERROR, MedullaRPCError } from './rpc-protocol.mjs'
export { MedullaClient } from './rpc-client.mjs'
export { parseHopAddress } from './hop-address.mjs'

export {
  Medulla,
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
} from './medulla-core.mjs'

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
