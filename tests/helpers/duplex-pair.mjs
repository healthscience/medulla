// In-memory duplex pair standing in for the Bare Kit worker IPC stream.
import { Duplex } from 'streamx'

export function duplexPair() {
  let a = null
  let b = null
  a = new Duplex({
    write(data, cb) {
      b.push(data)
      cb(null)
    },
    final(cb) {
      b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(data, cb) {
      a.push(data)
      cb(null)
    },
    final(cb) {
      a.push(null)
      cb(null)
    }
  })
  return [a, b]
}
