import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** This machine's id: a UUID created once in `<userData>/homebase/machine-id`. Call it only when homebase is in use. */
export function machineId(userData: string): string {
  const file = join(userData, 'homebase', 'machine-id')
  try {
    const id = fs.readFileSync(file, 'utf8').trim()
    if (UUID.test(id)) return id
  } catch {
    /* missing: create below */
  }
  const id = randomUUID()
  fs.mkdirSync(join(userData, 'homebase'), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${id}\n`)
  fs.renameSync(tmp, file)
  return id
}

/** The machine id, read-only: null before homebase is in use (nothing is created). */
export function readMachineId(userData: string): string | null {
  try {
    const id = fs.readFileSync(join(userData, 'homebase', 'machine-id'), 'utf8').trim()
    return UUID.test(id) ? id : null
  } catch {
    return null
  }
}
