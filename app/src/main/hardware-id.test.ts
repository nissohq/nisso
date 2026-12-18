// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hardwareIdReader } from './hardware-id'

const ID = '01234567-89AB-CDEF-0123-456789ABCDEF'
const OUT = `+-o J614  <class IOPlatformExpertDevice>\n    {\n      "IOPlatformSerialNumber" = "SERIAL"\n      "IOPlatformUUID" = "${ID}"\n    }\n`

describe("the Mac's own id", () => {
  afterEach(() => void vi.restoreAllMocks())

  it('is read once, also for those who ask at the same time', async () => {
    const exec = vi.fn(async () => ({ stdout: OUT }))
    const read = hardwareIdReader(exec)
    expect(exec).not.toHaveBeenCalled()
    expect(await Promise.all([read(), read()])).toEqual([ID, ID])
    expect(await read()).toBe(ID)
    expect(exec).toHaveBeenCalledOnce()
  })

  it('that cannot be read is none, and is asked for again the next time; nothing of it is logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const exec = vi.fn<() => Promise<{ stdout: string }>>().mockRejectedValueOnce(Object.assign(new Error(`x ${OUT}`), { stdout: OUT })).mockResolvedValueOnce({ stdout: 'SERIAL' }).mockResolvedValue({ stdout: OUT })
    const read = hardwareIdReader(exec)
    expect([await read(), await read(), await read()]).toEqual([null, null, ID])
    expect(log).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/SERIAL|0123/)
  })

  it('also when it fails before anything is waited for', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const exec = vi.fn<() => Promise<{ stdout: string }>>().mockImplementationOnce(() => { throw new Error('spawn') }).mockResolvedValue({ stdout: OUT })
    const read = hardwareIdReader(exec)
    expect([await read(), await read()]).toEqual([null, ID])
  })
})
