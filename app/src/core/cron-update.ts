/** Of a job's change, what the engine checks against the job's schedule. */
const KNOBS = ['timezone', 'grace_minutes'] as const

interface Send {
  send<T>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T>
}

/**
 * Changes a scheduled job. The engine fails (500) on a time zone or grace that comes with a schedule and a repeat (the
 * sync sends all of them): it checks them against the schedule before it has read that one. They go after it, in a
 * request of their own.
 */
export async function updateCronJob<T>(http: Send, id: string, updates: Record<string, unknown>, query: Record<string, unknown>): Promise<T> {
  const put = (u: Record<string, unknown>): Promise<T> => http.send<T>('PUT', `/api/cron/jobs/${encodeURIComponent(id)}`, { updates: u }, query)
  const knobs = KNOBS.filter((k) => updates && Object.hasOwn(updates, k))
  if (!knobs.length || typeof updates.schedule !== 'string') return put(updates)
  const first = { ...updates }
  for (const k of knobs) delete first[k]
  await put(first)
  return put(Object.fromEntries(knobs.map((k) => [k, updates[k]])))
}
