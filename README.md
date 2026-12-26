# medulla — `@conduction/medulla`

Host-agnostic conduction core: identity, P2P pairing, authenticated ingress, and an
append-only `hyperbee` ledger, built on HOP modules (`corestore`, `hyperbee`,
`hyperswarm`, `b4a`, `sodium-native`, `bare`).

**medulla is a library, not an app.** It contains no React Native, no Expo, and
no host-only sensor code. Camera, GPS, gyroscope, temp and BLE live in the
`radia` / `cale` host apps, which emit telemetry as ingress envelopes into medulla.

## What medulla provides

- **Persistent instrument identity** — Ed25519 keypair stored in a dedicated
  `medulla-identity` hyperbee, surviving restarts. The private key never leaves
  the worklet.
- **Append-only conduction ledger** — telemetry committed under
  `conduction/<device>/<timestamp>` in `medulla-conduction-index`.
- **Authenticated RPC envelopes** — host↔worklet IPC uses request-correlated
  envelopes (`id`, `v`, `from`, `device`, `action`, `payload`, `ts`, `nonce`,
  optional `sig`). The worklet enforces ACL, anti-replay nonce checks, and
  attaches/verifies signatures.
- **Device coupling** — registers a BentoBoxDS HOP prime account against the
  instrument public key (scanned from a QR shown in the host app).
- **Self-verification** — signs a challenge with the instrument private key so
  the host can prove coupling to BentoBoxDS on return. Topic-time verification
  records are produced by the account side from the signed response.

## Authorization & coupling flow

1. **Instrument identity** — on first boot, medulla generates a persistent
   keypair and emits `MEDULLA_READY { publicKey }`.
2. **QR coupling (host UI)** — the host app (e.g. radia) renders a QR containing
   `{ publicKey, nonce, accountId }`. The peer scans it in BentoBoxDS HOP, which
   registers `account ← instrument-public-key`.
3. **Couple (worklet)** — host sends `COUPLE { accountId, publicKey }` over IPC;
   medulla stores the coupling record.
4. **Self-verification on return** — host sends `VERIFY { challenge }`; medulla
   signs it with its private key and returns `{ publicKey, signature, challenge }`.
   The host forwards this to BentoBoxDS to verify against the registered key and
   record a topic-time verification of the conduction-linked device.
5. **Authorized ingress** — host sends `INGRESS_TELEMETRY` envelopes
   `{ id, from, device, action, payload, ts, nonce }`. Medulla checks ACL
   (`from` must own `device` for first-party writes), rejects replayed nonces,
   attaches an instrument signature, commits to `conduction/<device>/<n>`, and
   replies `INGRESS_COMMITTED { id, key, device }`. Records also carry
   `instrument: <publicKeyHex>`.
6. **Grid profiles & revisions** — tuned proportional grids are stored by mode
   in a mutable `grid-profiles` namespace (`<device>/<body|face>`). Captures may
   be revised by appending immutable `GRID_REVISION` records that reference the
   original ledger key. Revision payloads carry `ratios`, `isMirrored`, `aspect`,
   a `grid` snapshot and the `conduction` object (`version: 1.2.0`). Capture
   ledger keys keep the existing `conduction/<device>/<ts>` shape; revisions use
   ledger order. The cipher remains `heli-phase-active`; the heliStamp/HeliClock
   migration is deferred. An owned capture can be hard-deleted with
   `DELETE_CAPTURE`: the capture record, every matching `GRID_REVISION`, and the
   Hyperdrive photo blob are removed. Deletion is owner-only; replicated copies
   on other devices are not recalled.

## IPC actions

| Action | Direction | Purpose |
|---|---|---|
| `MEDULLA_READY` | worklet → host | Ready + storage path + instrument `publicKey` |
| `INGRESS_TELEMETRY` | host → worklet | Append telemetry envelope to ledger |
| `INGRESS_COMMITTED` | worklet → host | Commit ack correlated by `id` |
| `EGRESS_TELEMETRY` | host → worklet | Read ledger records for a device |
| `COUPLE` | host → worklet | Register BentoBoxDS account coupling |
| `COUPLED` | worklet → host | Coupling record ack |
| `VERIFY` | host → worklet | Sign a challenge (private key stays in worklet) |
| `VERIFIED` | worklet → host | `{ publicKey, signature, challenge }` |
| `GRID_REVISION` | host → worklet | Append an immutable grid revision (capturing instrument only) |
| `SAVE_GRID_PROFILE` | host → worklet | Persist a mode-keyed tuned grid profile |
| `GET_GRID_PROFILE` | host → worklet | Load the tuned grid profile for `body` or `face` |
| `DELETE_CAPTURE` | host → worklet | Hard-delete an owned capture, its revisions and its photo |
| `MEDULLA_ERROR` | worklet → host | Error, correlated by `id` when possible |
| `UNCOUPLE` | host → worklet | Remove a legacy coupled account record |
| `HOP_LINK` | host → worklet | Link to BentoBoxDS HOP from `hop:<key><codename>` or `hop-conduction:<invite>`; stores `pending` immediately, resolves `listening` or `pending` |
| `HOP_STATUS` / `HOP_LIST` | host → worklet | Read one or all HOP link records (status, topic, live peers, bounded event trace) |
| `HOP_RECONNECT` | host → worklet | Re-join a saved topic and re-send `peer-reconnect-resume`; waits for a live channel instead of optimistically reporting `listening` |
| `HOP_FORGET` | host → worklet | Leave the topic and delete the local link; a new QR is needed to couple again |
| `HOP_CONDUCTION_START` | host → worklet | Arm continuous conduction sync for a HOP link and sync the current ledger + photo drive |
| `HOP_CONDUCTION_STOP` | host → worklet | Disarm conduction sync without deleting already replicated data |
| `HOP_CONDUCTION_STATUS` | host → worklet | Read one or all conduction sync records (`status`, counts, keys, last sync, error) |

### HOP instrument link (holepunch-hop wire protocol)

Instrument coupling reuses the `holepunch-hop` Protomux channel. It is marked
`role: 'instrument'` so HOP can tell it apart from a warm peer.

Accepted QR payloads:
- `hop:<64-hex-HOP-public-key><codename>` — raw peer invite.
- `hop-conduction:<base64url JSON>` — BentoBoxDS Conduction Instruments invite.
  The JSON must include `hopPublicKey` (aliases `publickey` / `peerkey` are also
  accepted) plus `codename`. An invite without a HOP public key is rejected with
  an explicit error, never stored as a legacy coupled account.

1. **First coupling**: radia dials the HOP key from the invite and sends
   `peer-codename-inform` with `inviteCode` (codename), `publickey`/`conductID`
   (stable instrument Ed25519 key) and `role: 'instrument'`. BentoBoxDS must stage
   the codename in HOP first via `peer-share-codename`; the bookkeeping record is
   visible as `pending` even before HOP answers.
2. **HOP reply**: `topic-reconnect-id { topic, codename, conductID }`. Radia
   stores the topic, appends a `topic` event and joins it with `server + client`.
3. **Reconnect (every launch)**: `joinSwarm()` re-joins every saved topic with a
   fresh transport key. On connection, radia sends `peer-reconnect-resume { topic,
   publickey, conductID, peerkey, role }`. Links are matched by topic, so the
   changing transport key does not matter.
4. **Unknown topic**: HOP replies `peer-reconnect-rejected { topic }` and the link
   becomes `unbound`. Couple again with a new QR.

`HopLink.events` is a bounded (20-entry) trace of `created`, `dial`, `inform`,
`channel-open`, `resume`, `topic`, `accepted`, `rejected`, `timeout`,
`reconnect` and `error`. `swarmStatus()` reports `peers`, `hopPeers`,
`hopPending` and `hopTopics`; radia's Setup tab and Diagnostics panel surface
these so a user can distinguish “swarm joined” from “HOP channel open” and
“topic received”.

### Conduction sync (armed osmosis)

`HOP_CONDUCTION_START` arms continuous sync for one HOP link. The first request
carries the ledger Hyperbee key, photo Hyperdrive key and the current record
counts; after every committed capture or grid revision, medulla sends an
incremental `conduction-osmosis-request`. HOP must advertise
`conduction-osmosis-v1` on the link; otherwise radia shows “HOP osmosis update
required”. Completion marks the request’s ledger keys as synced and stores
`syncedCount`, `photoCount`, `bytes`, source/sink keys and `lastSyncedAt` in the
`medulla-hop-sync` Hyperbee. History uses that state for its summary and
per-capture badges.

Default tests use a local HyperDHT testnet plus a fake HOP
(`tests/hop-link.test.js`). The real-engine contract test lives in
`holepunch-hop/test/conduction/medulla-instrument.test.js` and runs a real HOP
worker against medulla on a local testnet, including a full ledger + photo copy
into per-instrument HOP stores.

Ledger replication is unchanged; all swarm connections are replicated as before.


## Layout
```
medulla/
├── worker.mjs             Bare Kit worker entry + RPC handlers
├── src/
│   ├── index.mjs          public entry point
│   ├── index.d.ts         TypeScript surface
│   ├── medulla-core.mjs   identity + ledger + coupling + verify + ingest/query
│   ├── rpc-protocol.mjs   bare-rpc command codes + envelope helpers
│   ├── rpc-client.mjs     MedullaClient over bare-rpc
│   └── ingress.mjs        protocol/envelope helpers (sign/verify/nonce/build)
├── examples/
│   └── host-shell/App.js  reference React Native host shell (copy/adapt in radia/cale)
├── scripts/worker-stdio.mjs   bare runtime harness (smoke test only)
├── tests/                 vitest suites (core, RPC, grid, photo, swarm)
└── docs/
    ├── agents/            module specs
    └── radia-medulla-integration.md  handoff for radia coding agent
```

## Install
```bash
npm install @conduction/medulla
```

## Use (Node / tests)
```javascript
import { Medulla, buildEnvelope, INGRESS_TELEMETRY } from '@conduction/medulla'

const medulla = new Medulla('/path/to/storage')
await medulla.ready()
console.log(medulla.publicKeyHex) // persistent identity

// legacy
await medulla.ingest('radia', { cranialAngle: 11.2 }, 'heli-phase-active')

// envelope (recommended)
const env = buildEnvelope({
  from: 'radia',
  device: 'radia',
  action: INGRESS_TELEMETRY,
  payload: { cranialAngle: 11.2 }
})
const ack = await medulla.ingest(env) // { id, type, key, device, status }

const records = await medulla.query('radia')

// coupling + self-verification
await medulla.couple('bentobox-account-id', medulla.publicKeyHex)
const signed = await medulla.signChallenge('challenge-from-bentoboxds')
Medulla.verifyChallenge(signed.challenge, signed.signature, signed.publicKey) // true
```

## Host apps (separate repos)
- **`radia`** — body posture vectors: camera + gyroscope. Shows QR for coupling.
- **`cale`** — environment telemetry: phone temp/humidity + BLE air-quality devices.

Both are separate repos that `npm install @conduction/medulla` and layer their
sensor/UI logic on top. Updates to medulla flow through **semver bumps**, never
git cloning. `examples/host-shell/App.js` is a reference shell (React Native)
to copy/adapt — medulla itself contains no RN/Expo app code. See
`docs/radia-medulla-integration.md` for the radia handoff.

## Worker packaging

The worker entry is `worker.mjs` (default export `start(ipc)`). Host apps do not
bundle it by hand:

- **radia / expo apps**: expo-bare-kit packs the worker with `bare-stow` and links
  its native addons (sodium, rocksdb, udx, …) into the Android/iOS project. Radia's
  `medulla-worker.js` re-exports `@conduction/medulla/worker` for this. A single
  self-contained `.mjs` cannot carry native addons, so Android cannot load one.
- **Bare runtime smoke test**: `tests/bundle-smoke.test.js` packs
  `scripts/worker-stdio.mjs` with `bare-pack --offload` and drives it over stdio with
  the `bare` CLI. It is skipped when `bare` is not on PATH.

After changing medulla, refresh the host copy from radia:
```bash
cd ../radia && npm install ../medulla --install-links
```


## Test
```bash
npm test
```


export ANDROID_HOME=/home/aboynejames/Android/Sdk

npx expo run:android
