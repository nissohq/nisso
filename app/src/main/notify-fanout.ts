import type { PlannedNotification } from './notify-policy'

type Plans = PlannedNotification[]

/**
 * The phone hook runs first and can never throw into the caller; the Mac's own
 * notificationsEnabled switch only gates the Mac notification. The Mac shows nothing of what is seen already.
 */
export function createNotifyFanout(d: {
  phone(): ((plans: Plans) => void | Promise<void>) | null
  macEnabled(): boolean
  showMac(plans: Plans): void
}): (plans: Plans) => void {
  const warn = (e: unknown): void => console.warn('[push] phone notify failed', e instanceof Error ? e.name : 'error')
  return (plans) => {
    try {
      const r = d.phone()?.(plans)
      if (r) void Promise.resolve(r).catch(warn)
    } catch (e) {
      warn(e)
    }
    const unseen = plans.filter((p) => p.request !== 'seen')
    if (unseen.length && d.macEnabled()) d.showMac(unseen)
  }
}
