// scripts/worker-stdio.mjs — Bare entry that runs the medulla worker over stdin/stdout.
// Used only to smoke-test the packed bundle under the `bare` CLI (see tests/bundle-smoke.test.js).
// The device build runs worker.mjs through expo-bare-kit / react-native-bare-kit instead.
import { Duplex } from 'bare-stream'
import stdio from 'bare-stdio'
import start from '../worker.mjs'

// stdout is the RPC channel here, so worker logs must go to stderr.
console.log = (...args) => console.error(...args)

const ipc = new Duplex({
  read() {},
  write(data, encoding, callback) {
    stdio.out.write(data)
    callback()
  }
})

stdio.in.on('data', (data) => ipc.push(data))
stdio.in.on('end', () => ipc.push(null))

start(ipc)
