// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'


import { createBroadcaster } from './broadcast'

function win(destroyed = false) {
  return { isDestroyed: () => destroyed, webContents: { send: vi.fn() } }
}

describe('broadcaster', () => {
  it('sends to every live window and skips destroyed ones', () => {
    const live = win()
    const dead = win(true)
    createBroadcaster(() => [live, dead]).send('x', 1, 'a')
    expect(live.webContents.send).toHaveBeenCalledWith('x', 1, 'a')
    expect(dead.webContents.send).not.toHaveBeenCalled()
  })

  it('sinks get channel and args; the returned function removes the sink', () => {
    const b = createBroadcaster(() => [])
    const sink = vi.fn()
    const off = b.addSink(sink)
    b.send('x', 1, 'a')
    expect(sink).toHaveBeenCalledWith('x', [1, 'a'])
    off()
    b.send('x', 2)
    expect(sink).toHaveBeenCalledTimes(1)
  })

  it('a throwing sink does not stop windows or other sinks', () => {
    const w = win()
    const b = createBroadcaster(() => [w])
    const other = vi.fn()
    b.addSink(() => {
      throw new Error('boom')
    })
    b.addSink(other)
    b.send('x', 1)
    expect(w.webContents.send).toHaveBeenCalledWith('x', 1)
    expect(other).toHaveBeenCalledWith('x', [1])
  })
})
