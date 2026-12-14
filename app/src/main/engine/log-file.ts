import fs from 'node:fs'
import { dirname } from 'node:path'
import { Writable } from 'node:stream'

/** Rotation size of a child log (Own decision: 5 MB, keeping `.1`–`.3`). */
export const LOG_MAX_BYTES = 5 * 1024 * 1024
const KEEP = 3

/** An appending log file that rotates (`file` -> `.1` -> `.2` -> `.3`) before a write would pass `maxBytes`. */
export function openLog(file: string, o: { maxBytes?: number } = {}): Writable {
  const max = o.maxBytes ?? LOG_MAX_BYTES
  fs.mkdirSync(dirname(file), { recursive: true })
  let fd = fs.openSync(file, 'a', 0o600)
  let size = fs.fstatSync(fd).size

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      fs.closeSync(fd)
    } catch {
      /* already gone */
    }
  }

  const rotate = () => {
    fs.closeSync(fd)
    fs.rmSync(`${file}.${KEEP}`, { force: true })
    for (let i = KEEP - 1; i >= 1; i--) if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`)
    fs.renameSync(file, `${file}.1`)
    fd = fs.openSync(file, 'a', 0o600)
    size = 0
  }

  return new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (size > 0 && size + buf.length > max) rotate()
        fs.writeSync(fd, buf)
        size += buf.length
        cb()
      } catch (e) {
        cb(e as Error)
      }
    },
    final(cb) {
      close()
      cb()
    },
    destroy(err, cb) {
      close()
      cb(err)
    }
  })
}
