// src/rpc-client.mjs — typed bare-rpc client for the medulla worker.
//
// Pure JavaScript (bare-rpc + b4a only): used by the React Native host (radia,
// cale) over the expo-bare-kit worker IPC, and by Node tests over an in-memory
// duplex. Must not import any native module.
import RPC from 'bare-rpc'
import b4a from 'b4a'
import { COMMAND, encode, decode, unwrapReply, joinPath } from './rpc-protocol.mjs'

const DEFAULT_TIMEOUT_MS = 30000

export class MedullaClient {
  constructor(ipc, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
    this.ipc = ipc
    this.timeout = timeout
    this.rpc = new RPC(ipc)
  }

  async request(command, body = {}, { timeout = this.timeout } = {}) {
    const req = this.rpc.request(command, timeout ? { timeout } : undefined)
    req.send(encode(body))
    const reply = await req.reply()
    return unwrapReply(decode(reply), command)
  }

  // storageDir: POSIX path or file:// URI (expo-file-system documentDirectory).
  init(storageDir, { subdir = 'medulla' } = {}) {
    const path = subdir ? joinPath(storageDir, subdir) : storageDir
    return this.request(COMMAND.INIT, { path }, { timeout: 60000 })
  }

  status() {
    return this.request(COMMAND.STATUS)
  }

  ingest({ device, payload, cipher, from, id, ts, accountId } = {}) {
    return this.request(COMMAND.INGEST, { device, payload, cipher, from, id, ts, accountId })
  }

  query(device, limit = 100) {
    return this.request(COMMAND.QUERY, { device, limit })
  }

  couple(accountId, publicKey, meta = {}) {
    return this.request(COMMAND.COUPLE, { accountId, publicKey, meta })
  }

  listCouplings() {
    return this.request(COMMAND.LIST_COUPLINGS)
  }

  uncouple(accountId) {
    return this.request(COMMAND.UNCOUPLE, { accountId })
  }

  saveGridProfile({ device = 'radia', mode, ratios, isMirrored } = {}) {
    return this.request(COMMAND.SAVE_GRID_PROFILE, { device, mode, ratios, isMirrored })
  }

  getGridProfile(device = 'radia', mode = 'body') {
    return this.request(COMMAND.GET_GRID_PROFILE, { device, mode })
  }

  saveGridRevision(body = {}) {
    return this.request(COMMAND.SAVE_GRID_REVISION, body)
  }

  deleteCapture({ originalKey, photoId, device } = {}) {
    return this.request(COMMAND.DELETE_CAPTURE, { originalKey, photoId, device })
  }

  verify(challenge) {
    return this.request(COMMAND.VERIFY, { challenge })
  }

  // data: Uint8Array/Buffer or base64 string.
  savePhoto(id, data, meta = {}) {
    const b64 = typeof data === 'string' ? data : b4a.toString(b4a.from(data), 'base64')
    return this.request(COMMAND.SAVE_PHOTO, { id, data: b64, meta })
  }

  // Resolves with { id, path, bytes, data (base64) }.
  getPhoto(id) {
    return this.request(COMMAND.GET_PHOTO, { id })
  }

  listPhotos(limit = 100) {
    return this.request(COMMAND.LIST_PHOTOS, { limit })
  }

  suspend() {
    return this.request(COMMAND.SUSPEND)
  }

  resume() {
    return this.request(COMMAND.RESUME)
  }

  joinSwarm() {
    return this.request(COMMAND.SWARM_JOIN, {}, { timeout: 60000 })
  }

  swarmStatus() {
    return this.request(COMMAND.SWARM_STATUS)
  }

  // Link radia to a BentoBoxDS HOP account from a scanned hop:<key><codename>.
  // Resolves with the link record (status 'listening' or 'pending' on timeout).
  hopLink(hopAddress, { conductID, name, timeoutMs } = {}) {
    return this.request(COMMAND.HOP_LINK, { hopAddress, conductID, name, timeoutMs }, { timeout: 60000 })
  }

  hopStatus(codename) {
    return this.request(COMMAND.HOP_STATUS, { codename })
  }

  listHopLinks() {
    return this.request(COMMAND.HOP_LIST)
  }

  hopReconnect(codename) {
    return this.request(COMMAND.HOP_RECONNECT, { codename })
  }

  hopForget(codename) {
    return this.request(COMMAND.HOP_FORGET, { codename })
  }

  hopConductionStart(codename) {
    return this.request(COMMAND.HOP_CONDUCTION_START, { codename }, { timeout: 60000 })
  }

  hopConductionStop(codename) {
    return this.request(COMMAND.HOP_CONDUCTION_STOP, { codename })
  }

  hopConductionStatus(codename) {
    return this.request(COMMAND.HOP_CONDUCTION_STATUS, { codename })
  }

  close() {
    return this.request(COMMAND.CLOSE)
  }
}
