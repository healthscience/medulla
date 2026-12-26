// worker.mjs — Bare Kit 3 worker entry for @conduction/medulla.
//
// Packed by expo-bare-kit / bare-stow and started from the React Native host:
//   import medulla from 'expo-bare-kit/workers/medulla-worker'
//   const { ipc } = await medulla.start()
//
// The host drives everything over bare-rpc (see src/rpc-protocol.mjs):
//   INIT { path } must come first; it opens the Corestore and replies with the
//   MEDULLA_READY document (public key, ledger key, drive key).
//
// Every handler replies with { ok, result } or { ok: false, error } and never
// throws: an uncaught error inside a Bare Kit worklet aborts the whole app.
import RPC from 'bare-rpc'
import b4a from 'b4a'
import { Medulla } from './src/medulla-core.mjs'
import { buildEnvelope } from './src/ingress.mjs'
import {
  PROTOCOL,
  COMMAND,
  COMMAND_NAME,
  ERROR,
  MEDULLA_READY,
  INGRESS_TELEMETRY,
  GRID_REVISION,
  encode,
  decode,
  okReply,
  errorReply,
  toPosixPath
} from './src/rpc-protocol.mjs'

function codedError(message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

// Exported for tests (Node, in-memory duplex) and for hosts that want to pass
// Medulla options (e.g. a Hyperswarm testnet bootstrap).
export function createMedullaServer(ipc, opts = {}) {
  const state = {
    medulla: null,
    initialising: null,
    readyInfo: null
  }

  const requireMedulla = () => {
    if (!state.medulla) {
      throw codedError('Medulla not initialised — send INIT first', ERROR.NOT_INITIALISED)
    }
    return state.medulla
  }

  const init = async (body) => {
    if (state.medulla) return state.readyInfo
    if (state.initialising) return state.initialising

    const path = body && body.path ? toPosixPath(body.path) : null
    if (!path) throw codedError('INIT requires { path }', ERROR.BAD_REQUEST)

    state.initialising = (async () => {
      const medulla = new Medulla(path, opts.medulla || {})
      try {
        await medulla.ready()
      } catch (err) {
        try {
          await medulla.close()
        } catch (_) {}
        throw err
      }
      state.medulla = medulla
      state.readyInfo = {
        type: MEDULLA_READY,
        protocol: PROTOCOL,
        path,
        publicKey: medulla.publicKeyHex,
        ledgerKey: b4a.toString(medulla.bee.core.key, 'hex'),
        driveKey: medulla.photos && medulla.photos.key ? b4a.toString(medulla.photos.key, 'hex') : null
      }
      return state.readyInfo
    })()

    try {
      return await state.initialising
    } finally {
      state.initialising = null
    }
  }

  const ingest = (body) => {
    const medulla = requireMedulla()
    if (!body || typeof body !== 'object') throw codedError('INGEST requires a body', ERROR.BAD_REQUEST)
    // A full envelope (built + signed elsewhere, e.g. an external device) is
    // passed through unchanged. Otherwise the worker builds the envelope so the
    // nonce comes from sodium and the host never needs native crypto.
    const envelope =
      body.action === INGRESS_TELEMETRY && body.nonce
        ? body
        : buildEnvelope({
            id: body.id,
            from: body.from || body.device,
            device: body.device,
            action: INGRESS_TELEMETRY,
            payload: body.payload,
            ts: body.ts || Date.now(),
            cipher: body.cipher,
            accountId: body.accountId
          })
    return medulla.ingest(envelope)
  }

  const handlers = {
    [COMMAND.INIT]: init,
    [COMMAND.STATUS]: async () => ({
      initialised: !!state.medulla,
      ...(state.readyInfo || {}),
      swarm: state.medulla ? state.medulla.swarmStatus() : null
    }),
    [COMMAND.INGEST]: ingest,
    [COMMAND.QUERY]: (body = {}) => {
      if (!body.device) throw codedError('QUERY requires { device }', ERROR.BAD_REQUEST)
      return requireMedulla().query(body.device, body.limit || 100)
    },
    [COMMAND.COUPLE]: (body = {}) => requireMedulla().couple(body.accountId, body.publicKey, body.meta || {}),
    [COMMAND.LIST_COUPLINGS]: () => requireMedulla().listCouplings(),
    [COMMAND.UNCOUPLE]: (body = {}) => requireMedulla().removeCoupling(body.accountId),
    [COMMAND.SAVE_GRID_PROFILE]: (body = {}) => {
      if (!body.mode) throw codedError('SAVE_GRID_PROFILE requires { mode }', ERROR.BAD_REQUEST)
      return requireMedulla().saveGridProfile(body.device || 'radia', body.mode, body)
    },
    [COMMAND.GET_GRID_PROFILE]: (body = {}) => {
      if (!body.mode) throw codedError('GET_GRID_PROFILE requires { mode }', ERROR.BAD_REQUEST)
      return requireMedulla().getGridProfile(body.device || 'radia', body.mode)
    },
    [COMMAND.SAVE_GRID_REVISION]: async (body = {}) => {
      const medulla = requireMedulla()
      if (!body.originalKey) throw codedError('SAVE_GRID_REVISION requires { originalKey }', ERROR.BAD_REQUEST)
      if (!body.photoId) throw codedError('SAVE_GRID_REVISION requires { photoId }', ERROR.BAD_REQUEST)
      if (body.mode !== 'body' && body.mode !== 'face') {
        throw codedError("SAVE_GRID_REVISION mode must be 'body' or 'face'", ERROR.BAD_REQUEST)
      }
      if (!body.ratios || typeof body.ratios !== 'object') {
        throw codedError('SAVE_GRID_REVISION requires { ratios }', ERROR.BAD_REQUEST)
      }

      const original = await medulla.getRecord(body.originalKey)
      if (!original) throw codedError(`Record not found: ${body.originalKey}`, ERROR.NOT_FOUND)
      if (!medulla.ownsRecord(original.value)) {
        throw codedError('ACL denied: only the capturing instrument may revise this record', ERROR.FAILED)
      }

      const originalPayload = original.value.payload || {}
      if (originalPayload.photoId && originalPayload.photoId !== body.photoId) {
        throw codedError('photoId does not match the original capture', ERROR.BAD_REQUEST)
      }
      if (originalPayload.contract && body.contract && originalPayload.contract !== body.contract) {
        throw codedError('contract does not match the original capture', ERROR.BAD_REQUEST)
      }

      const device = body.device || original.value.device || 'radia'
      const envelope = buildEnvelope({
        id: body.id,
        from: device,
        device,
        action: GRID_REVISION,
        payload: {
          kind: 'GRID_REVISION',
          photoId: body.photoId,
          originalKey: body.originalKey,
          originalId: original.value.id,
          mode: body.mode,
          contract: body.contract || originalPayload.contract || null,
          conduction: body.conduction || null,
          ratios: body.ratios,
          isMirrored: !!body.isMirrored,
          aspect:
            body.aspect != null
              ? body.aspect
              : originalPayload.grid && originalPayload.grid.aspect != null
                ? originalPayload.grid.aspect
                : null,
          grid: body.grid || null,
          keypoints: body.keypoints || null,
          overlayData: body.overlayData || null,
          image: body.image || originalPayload.image || null,
          sensor: body.sensor || originalPayload.sensor || null
        },
        cipher: body.cipher || 'heli-phase-active'
      })
      return medulla.append(envelope)
    },
    [COMMAND.DELETE_CAPTURE]: async (body = {}) => {
      const medulla = requireMedulla()
      if (!body.originalKey) {
        throw codedError('DELETE_CAPTURE requires { originalKey }', ERROR.BAD_REQUEST)
      }
      const original = await medulla.getRecord(body.originalKey)
      if (!original) throw codedError(`Record not found: ${body.originalKey}`, ERROR.NOT_FOUND)
      const payload = original.value.payload || {}
      if (payload.kind === 'GRID_REVISION' || payload.originalKey) {
        throw codedError('Only capture records can be deleted', ERROR.BAD_REQUEST)
      }
      if (payload.kind !== 'CAPTURE' && !payload.photoId) {
        throw codedError('Only capture records can be deleted', ERROR.BAD_REQUEST)
      }
      if (!medulla.ownsRecord(original.value)) {
        throw codedError(
          'ACL denied: only the capturing instrument may delete this record',
          ERROR.FAILED
        )
      }
      if (body.photoId && payload.photoId && body.photoId !== payload.photoId) {
        throw codedError('photoId does not match the original capture', ERROR.BAD_REQUEST)
      }
      return medulla.deleteCapture(body.originalKey, original.value)
    },
    [COMMAND.VERIFY]: (body = {}) => {
      if (body.challenge == null) throw codedError('VERIFY requires { challenge }', ERROR.BAD_REQUEST)
      return requireMedulla().signChallenge(body.challenge)
    },
    [COMMAND.SAVE_PHOTO]: (body = {}) => {
      if (!body.id || typeof body.data !== 'string') {
        throw codedError('SAVE_PHOTO requires { id, data (base64) }', ERROR.BAD_REQUEST)
      }
      return requireMedulla().savePhoto(body.id, b4a.from(body.data, 'base64'), body.meta || {})
    },
    [COMMAND.GET_PHOTO]: async (body = {}) => {
      const res = await requireMedulla().getPhoto(body.id)
      if (!res) throw codedError(`Photo not found: ${body.id}`, ERROR.NOT_FOUND)
      return { id: res.id, path: res.path, bytes: res.bytes, data: b4a.toString(res.buffer, 'base64') }
    },
    [COMMAND.LIST_PHOTOS]: (body = {}) => requireMedulla().listPhotos(body.limit || 100),
    [COMMAND.SUSPEND]: async () => {
      if (state.medulla) await state.medulla.suspend()
      return { suspended: true }
    },
    [COMMAND.RESUME]: async () => {
      if (state.medulla) await state.medulla.resume()
      return { suspended: false }
    },
    [COMMAND.SWARM_JOIN]: () => requireMedulla().joinSwarm(),
    [COMMAND.SWARM_STATUS]: () => requireMedulla().swarmStatus(),
    [COMMAND.HOP_LINK]: (body = {}) => {
      if (!body.hopAddress) throw codedError('HOP_LINK requires { hopAddress }', ERROR.BAD_REQUEST)
      return requireMedulla().linkHop({
        hopAddress: body.hopAddress,
        conductID: body.conductID,
        name: body.name,
        timeoutMs: body.timeoutMs
      })
    },
    [COMMAND.HOP_STATUS]: (body = {}) => requireMedulla().hopStatus(body.codename),
    [COMMAND.HOP_LIST]: () => requireMedulla().listHopLinks(),
    [COMMAND.HOP_RECONNECT]: (body = {}) => {
      if (!body.codename) throw codedError('HOP_RECONNECT requires { codename }', ERROR.BAD_REQUEST)
      return requireMedulla().hopReconnect(body.codename)
    },
    [COMMAND.HOP_FORGET]: (body = {}) => {
      if (!body.codename) throw codedError('HOP_FORGET requires { codename }', ERROR.BAD_REQUEST)
      return requireMedulla().hopForget(body.codename)
    },
    [COMMAND.HOP_CONDUCTION_START]: (body = {}) => {
      if (!body.codename) throw codedError('HOP_CONDUCTION_START requires { codename }', ERROR.BAD_REQUEST)
      return requireMedulla().conductionStart(body.codename)
    },
    [COMMAND.HOP_CONDUCTION_STOP]: (body = {}) => {
      if (!body.codename) throw codedError('HOP_CONDUCTION_STOP requires { codename }', ERROR.BAD_REQUEST)
      return requireMedulla().conductionStop(body.codename)
    },
    [COMMAND.HOP_CONDUCTION_STATUS]: (body = {}) => requireMedulla().conductionStatus(body.codename),
    [COMMAND.CLOSE]: async () => {
      const medulla = state.medulla
      state.medulla = null
      state.readyInfo = null
      if (medulla) await medulla.close()
      return { closed: true }
    }
  }

  const rpc = new RPC(ipc, async (req) => {
    // Events (no reply) are not part of the medulla protocol; ignore them.
    if (typeof req.reply !== 'function') return

    const handler = handlers[req.command]
    if (!handler) {
      req.reply(encode(errorReply(codedError(`Unknown command: ${req.command}`, ERROR.UNKNOWN_COMMAND))))
      return
    }

    let body
    try {
      body = decode(req.data)
    } catch (err) {
      req.reply(encode(errorReply(codedError(`Malformed request body: ${err.message}`, ERROR.BAD_REQUEST))))
      return
    }

    try {
      const result = await handler(body || {})
      req.reply(encode(okReply(result)))
    } catch (err) {
      if (opts.onError) opts.onError(err, COMMAND_NAME[req.command])
      req.reply(encode(errorReply(err)))
    }
  })

  ipc.on('error', (err) => {
    if (opts.onError) opts.onError(err, 'ipc')
  })

  return { rpc, state, handlers }
}

// Bare lifecycle: the host app (react-native-bare-kit) suspends/resumes the
// worklet with the React Native AppState. Stop network/disk work on suspend so
// Android does not kill the app, and pick it back up on resume.
function attachBareLifecycle(server) {
  const runtime = typeof globalThis.Bare !== 'undefined' ? globalThis.Bare : null
  if (!runtime || typeof runtime.on !== 'function') return
  runtime.on('suspend', () => {
    const m = server.state.medulla
    if (m) m.suspend().catch(noop)
  })
  runtime.on('resume', () => {
    const m = server.state.medulla
    if (m) m.resume().catch(noop)
  })
}

function noop() {}

// bare-stow-runtime contract: `start(ipc, ready)` is called with the worker IPC
// stream; whatever it returns is awaited as the *stop* function on shutdown, so
// return an async teardown that flushes and closes the Corestore.
export default function start(ipc) {
  const server = createMedullaServer(ipc, {
    onError: (err, where) => console.error(`[medulla] ${where || 'request'} failed:`, err && err.message)
  })
  attachBareLifecycle(server)
  console.log('[medulla] worker started, awaiting INIT')

  return async function stop() {
    const medulla = server.state.medulla
    server.state.medulla = null
    server.state.readyInfo = null
    if (medulla) await medulla.close()
  }
}
