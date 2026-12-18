import { describe, expect, it, vi } from 'vitest'
import { createNotifyFanout } from './notify-fanout'
import type { PlannedNotification } from './notify-policy'

const plans = [{ title: 't', body: 'b', key: 'k' }] as PlannedNotification[]

describe('createNotifyFanout', () => {
  it('phone gets the plans even when Mac notifications are off', () => {
    const phone = vi.fn()
    const showMac = vi.fn()
    createNotifyFanout({ phone: () => phone, macEnabled: () => false, showMac })(plans)
    expect(phone).toHaveBeenCalledWith(plans)
    expect(showMac).not.toHaveBeenCalled()
  })
  it('both run when Mac notifications are on, phone first', () => {
    const order: string[] = []
    createNotifyFanout({
      phone: () => () => void order.push('phone'),
      macEnabled: () => true,
      showMac: () => void order.push('mac')
    })(plans)
    expect(order).toEqual(['phone', 'mac'])
  })
  it('a throwing phone hook does not stop the Mac notification', () => {
    const showMac = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    createNotifyFanout({
      phone: () => () => { throw new Error('boom') },
      macEnabled: () => true,
      showMac
    })(plans)
    expect(showMac).toHaveBeenCalledWith(plans)
    expect(warn).toHaveBeenCalledWith('[push] phone notify failed', 'Error')
    warn.mockRestore()
  })
  it('a rejecting phone hook causes no unhandled rejection and the Mac notification still shows', async () => {
    const showMac = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    createNotifyFanout({ phone: () => () => Promise.reject(new TypeError('late')), macEnabled: () => true, showMac })(plans)
    await new Promise((r) => setTimeout(r, 10))
    process.off('unhandledRejection', unhandled)
    expect(showMac).toHaveBeenCalledWith(plans)
    expect(unhandled).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[push] phone notify failed', 'TypeError')
    warn.mockRestore()
  })
  it('what somebody is looking at goes to the phone only', () => {
    const phone = vi.fn()
    const showMac = vi.fn()
    const seen = { ...plans[0], request: 'seen' } as PlannedNotification
    const fan = createNotifyFanout({ phone: () => phone, macEnabled: () => true, showMac })
    fan([seen])
    expect(phone).toHaveBeenCalledWith([seen])
    expect(showMac).not.toHaveBeenCalled()
  })
  it('no phone hook set → Mac behaves as before', () => {
    const showMac = vi.fn()
    createNotifyFanout({ phone: () => null, macEnabled: () => true, showMac })(plans)
    expect(showMac).toHaveBeenCalledWith(plans)
  })
})
