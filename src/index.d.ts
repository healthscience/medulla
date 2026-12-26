// src/index.d.ts — TypeScript surface for @conduction/medulla.
export declare const PROTOCOL = 'conduction/medulla/v1'
export declare const INGRESS_TELEMETRY: 'INGRESS_TELEMETRY'
export declare const EGRESS_TELEMETRY: 'EGRESS_TELEMETRY'
export declare const COUPLE: 'COUPLE'
export declare const VERIFY: 'VERIFY'
export declare const COUPLED: 'COUPLED'
export declare const VERIFIED: 'VERIFIED'
export declare const MEDULLA_READY: 'MEDULLA_READY'
export declare const MEDULLA_ERROR: 'MEDULLA_ERROR'
export declare const INGRESS_COMMITTED: 'INGRESS_COMMITTED'
export declare const SAVE_PHOTO: 'SAVE_PHOTO'
export declare const GET_PHOTO: 'GET_PHOTO'
export declare const LIST_PHOTOS: 'LIST_PHOTOS'
export declare const PHOTO_SAVED: 'PHOTO_SAVED'
export declare const PHOTO_LIST: 'PHOTO_LIST'
export declare const PHOTO_RETRIEVED: 'PHOTO_RETRIEVED'
export declare const GRID_REVISION: 'GRID_REVISION'
export declare const DELETE_CAPTURE: 'DELETE_CAPTURE'

export interface Identity {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export interface IngressRecord {
  id?: string
  v?: number
  from: string
  device: string
  action?: string
  payload: unknown
  cipher?: string
  nonce?: string
  sig?: string
  instrument?: string
  accountId?: string | null
  ts?: number
  recordedAt: number
}

export interface CommitResponse {
  id?: string
  type: 'INGRESS_COMMITTED'
  key: string
  device: string
  status: 'OK'
  recordedAt?: number
}

export interface EgressResponse {
  id?: string
  type: 'EGRESS_TELEMETRY'
  device: string
  records: Array<{ key: string; value: IngressRecord }>
  cursor: string | null
  status: 'OK'
}

export interface CouplingRecord {
  accountId: string
  publicKey: string
  instrument: string | null
  coupledAt: number
  [k: string]: unknown
}

export interface ChallengeResponse {
  publicKey: string | null
  signature: string
  challenge: string
  signedAt: number
}

export interface Envelope {
  id?: string
  v?: number
  from: string
  device: string
  action: string
  payload: unknown
  ts?: number
  nonce?: string
  sig?: string
  cipher?: string
  accountId?: string
}

export interface PhotoEntry {
  seq?: number
  key?: string | Uint8Array
  name: string | null
  path: string | null
  length: number | null
  size: number | null
}

export interface PhotoSaved {
  id: string
  path: string
  bytes: number
  driveKey: string | null
  savedAt: number
  [k: string]: unknown
}

export interface PhotoRetrieved {
  id: string
  path: string
  entry: unknown
  bytes: number
  buffer: Uint8Array
}

export type GridMode = 'body' | 'face'

export interface GridProfile {
  device: string
  mode: GridMode
  ratios: Record<string, number | string>
  isMirrored: boolean
}

export interface DeleteCaptureResult {
  deleted: true
  keys: string[]
  photoId: string | null
  photoDeleted: boolean
}

export declare class Medulla {
  constructor(storageDir: string, opts?: Record<string, unknown>)
  storageDir: string
  publicKey: Uint8Array | null
  publicKeyHex: string | null
  ready(): Promise<void>
  ingest(envelope: Envelope): Promise<CommitResponse>
  ingest(device: string, payload: unknown, cipher?: string, timestamp?: number): Promise<CommitResponse>
  append(envelope: Envelope): Promise<CommitResponse>
  getRecord(key: string): Promise<{ key: string; value: IngressRecord } | null>
  ownsRecord(value: IngressRecord): boolean
  query(device: string, limit?: number): Promise<Array<{ key: string; value: IngressRecord }>>
  couple(accountId: string, publicKeyHex?: string, meta?: Record<string, unknown>): Promise<CouplingRecord>
  getCoupling(accountId: string): Promise<CouplingRecord | null>
  listCouplings(): Promise<CouplingRecord[]>

  uncouple(accountId: string): Promise<{ accountId: string; removed: boolean }>
  saveGridProfile(device: string, mode: GridMode, profile: { ratios: Record<string, number | string>; isMirrored?: boolean }): Promise<GridProfile>
  getGridProfile(device: string, mode: GridMode): Promise<GridProfile | null>
  deleteCapture(key: string): Promise<DeleteCaptureResult>
  signChallenge(challenge: string): Promise<ChallengeResponse>
  static verifyChallenge(challenge: string, signatureHex: string, publicKeyHex: string): boolean
  savePhoto(id: string, buffer: Uint8Array | string, meta?: Record<string, unknown>): Promise<PhotoSaved>
  getPhoto(id: string): Promise<PhotoRetrieved | null>
  listPhotos(limit?: number): Promise<PhotoEntry[]>
  joinSwarm(): Promise<SwarmStatus>
  swarmStatus(): SwarmStatus
  linkHop(args: { hopAddress: string; conductID?: string; name?: string; timeoutMs?: number }): Promise<HopLink>
  hopStatus(codename?: string): Promise<HopLink | HopLink[]>
  listHopLinks(): Promise<HopLink[]>
  hopReconnect(codename: string): Promise<HopLink>
  hopForget(codename: string): Promise<{ forgotten: boolean; codename: string }>
  hopConductionStart(codename: string): Promise<ConductionSync>
  hopConductionStop(codename: string): Promise<ConductionSync>
  hopConductionStatus(codename?: string): Promise<ConductionSync | ConductionSync[]>
  suspend(): Promise<void>
  resume(): Promise<void>
  close(): Promise<void>
}

export type HopLinkStatus = 'pending' | 'listening' | 'unbound' | 'error'

export interface HopLinkEvent {
  ts: number
  event: 'created' | 'dial' | 'inform' | 'channel-open' | 'resume' | 'topic' | 'accepted' | 'rejected' | 'timeout' | 'error' | 'reconnect' | string
  detail?: string
}

export interface HopLink {
  codename: string
  hopPublicKey: string
  conductID: string
  name: string | null
  topic: string | null
  status: HopLinkStatus
  activeNetworkKey: string | null
  createdAt: number
  updatedAt?: number
  lastSeenAt?: number
  lastError: string | null
  events?: HopLinkEvent[]
  capabilities?: string[]
  peers?: number
}

export type ConductionSyncStatus = 'idle' | 'unsupported' | 'waiting' | 'syncing' | 'synced' | 'error'

export interface ConductionSync {
  codename: string
  conductID: string
  hopPublicKey: string
  enabled: boolean
  status: ConductionSyncStatus
  capabilities?: string[]
  sourceLedgerKey?: string | null
  sourceDriveKey?: string | null
  sinkLedgerKey?: string | null
  sinkDriveKey?: string | null
  syncedKeys?: string[]
  syncedCount: number
  photoCount: number
  bytes: number
  latestKey?: string | null
  lastRequestedAt?: number
  lastSyncedAt?: number
  lastError: string | null
  pendingId?: string | null
  dirty?: boolean
}

export interface SwarmStatus {
  joined: boolean
  topic: string | null
  ledgerKey: string | null
  peers: number
  hopPeers: number
  hopPending: number
  hopTopics: number
  suspended: boolean
}

export interface HopAddress {
  hopPublicKey: string
  codename: string
  raw: string
  invite?: {
    name: string
    accountId: string
    expiresAt: number | null
  }
}

export declare function parseHopAddress(value: string): HopAddress


export declare function buildDbKey(device: string, timestamp?: number): string
export declare function parsePacket(raw: string): Envelope
export declare function commitResponse(id: string | undefined, key: string, device: string, extras?: Record<string, unknown>): CommitResponse
export declare function egressResponse(id: string | undefined, device: string, records: unknown[], cursor?: string | null): EgressResponse
export declare function signEnvelope(envelope: Envelope, secretKey: Uint8Array): string
export declare function verifyEnvelope(envelope: Envelope, publicKey: Uint8Array | string): boolean
export declare function createNonce(): string
export declare function buildEnvelope(fields?: Partial<Envelope>): Envelope
export declare function buildSignedEnvelope(fields: Partial<Envelope>, secretKey: Uint8Array): Envelope
export declare function signableBytes(envelope: Envelope): Uint8Array
