const KEY = 'nisso.lastSession'

export function readJson<T>(key: string, fallback: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null')
    return v ?? fallback
  } catch {
    return fallback
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage unavailable */
  }
}

export function loadLast(): Record<string, string> {
  const v = readJson<unknown>(KEY, {})
  return v && typeof v === 'object' ? (v as Record<string, string>) : {}
}

export function remember(profile: string, id: string) {
  writeJson(KEY, { ...loadLast(), [profile]: id })
}
