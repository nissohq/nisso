import { expect, it, vi } from 'vitest'
import { encodeError } from '../shared/i18n/errors'
import { uploadFile } from './upload-file'

function setup(path = '/Users/me/film.mov') {
  let go = (_v: { path: string; size: number }): void => undefined
  const d = {
    pathOf: vi.fn((_f: File) => path),
    copy: vi.fn((_p: string) => new Promise<{ path: string; size: number }>((r) => (go = r))),
    forget: vi.fn(async (_p: string) => undefined),
    sendBytes: vi.fn(async (_b: Uint8Array, name: string, _p: string) => ({ path: `/staged/${name}`, size: 3 }))
  }
  let stop = (): void => undefined
  const send = (f: File) => uploadFile(d)(f, 'default', { onProgress: vi.fn(), onStop: (s) => (stop = s) })
  return { d, send, go: () => go({ path: '/staged/film.mov', size: 9 }), stop: () => stop() }
}
const sized = (size: number): File => {
  const f = new File(['abc'], 'a.png')
  return Object.defineProperties(f, { size: { value: size }, arrayBuffer: { value: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer) } })
}

it('a file of this Mac is copied by its path, and none of it is read here', async () => {
  const { d, send, go } = setup()
  const f = sized(1024 ** 3)
  const done = send(f)
  go()
  expect(await done).toEqual({ path: '/staged/film.mov', size: 9 })
  expect(d.copy).toHaveBeenCalledExactlyOnceWith('/Users/me/film.mov')
  expect(f.arrayBuffer).not.toHaveBeenCalled()
  expect(d.sendBytes).not.toHaveBeenCalled()
})

it('one without a path goes by bytes, up to 16 MB', async () => {
  const { d, send } = setup('')
  expect(await send(sized(16 * 1024 * 1024))).toEqual({ path: '/staged/a.png', size: 3 })
  expect(d.sendBytes).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1, 2, 3]), 'a.png', 'default')
  const big = sized(16 * 1024 * 1024 + 1)
  await expect(send(big)).rejects.toThrow(encodeError('chat.tooLargeFile', { mb: 16 }))
  expect(big.arrayBuffer).not.toHaveBeenCalled()
  expect(d.copy).not.toHaveBeenCalled()
})

it('stopped: says so at once, and the copy is deleted as soon as it is made', async () => {
  const { d, send, go, stop } = setup()
  const done = send(sized(5))
  stop()
  await expect(done).rejects.toThrow()
  expect(d.forget).not.toHaveBeenCalled()
  go()
  await vi.waitFor(() => expect(d.forget).toHaveBeenCalledExactlyOnceWith('/staged/film.mov'))
})
