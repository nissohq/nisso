import { describe, expect, it, vi } from 'vitest'
import { createScreenStatus } from './status'

describe('screenStatus', () => {
  it('reads GET /api/tools/computer-use/status and maps the permissions', async () => {
    const get = vi.fn(async () => ({ accessibility: true, screen_recording: false, version: 'cua-driver 0.58', installed: true, error: null }))
    const s = createScreenStatus({ http: { get }, osVersion: () => '15.4', now: () => 1234 })
    const r = await s.get('default')
    expect(get).toHaveBeenCalledWith('/api/tools/computer-use/status', { profile: 'default' })
    expect(r).toEqual({ accessibility: true, screenRecording: false, driverVersion: '0.58', osVersion: '15.4', checkedAt: 1234 })
  })
  it('treats unknown (null) permissions as missing and explains a missing driver', async () => {
    const s = createScreenStatus({ http: { get: async () => ({ accessibility: null, screen_recording: null, installed: false }) }, osVersion: () => '15.4', now: () => 1 })
    const r = await s.get()
    expect(r.accessibility).toBe(false)
    expect(r.screenRecording).toBe(false)
    expect(r.hint).toMatch(/cua-driver.*not installed/)
  })
  it('passes the probe error on as the hint and survives a failing server', async () => {
    const s = createScreenStatus({ http: { get: async () => ({ installed: true, accessibility: false, screen_recording: false, error: 'timed out' }) }, osVersion: () => '', now: () => 1 })
    expect((await s.get()).hint).toBe('timed out')
    const bad = createScreenStatus({ http: { get: async () => { throw new Error('down') } }, osVersion: () => '', now: () => 7 })
    const r = await bad.get()
    expect(r).toMatchObject({ accessibility: false, screenRecording: false, checkedAt: 7 })
    expect(r.hint).toBeTruthy()
  })
})
