/**
 * Is this VPS fit for the home? Pure parsing of four read-only command outputs (run over SSH by Task 13).
 * Ubuntu ≥ 24.04 or Debian ≥ 12, x86_64 / aarch64, ≥ 4 GiB RAM, ≥ 20 GiB free under /home.
 */
export const PREFLIGHT_CMDS = {
  osRelease: 'cat /etc/os-release',
  unameM: 'uname -m',
  memBytes: "awk '/MemTotal/{print $2*1024}' /proc/meminfo",
  diskFreeBytes: 'df -B1 --output=avail /home | tail -1'
} as const

export interface PreflightProblem {
  code: string
  params: Record<string, string>
}
export interface Preflight {
  ok: boolean
  arch: 'x64' | 'arm64' | null
  problems: PreflightProblem[]
}

const GiB = 1024 ** 3
export const MIN_RAM_GIB = 4
export const MIN_DISK_GIB = 20
/** Own decision: MemTotal of a "4 GB" VPS is a little under 4 GiB (kernel reserve), so 3.5 GiB passes. */
const RAM_TOLERANCE_GIB = 0.5
const MIN_VERSION: Record<string, number> = { ubuntu: 24.04, debian: 12 }

function osField(text: string, key: string): string {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
}

const gib = (raw: string): number | null => {
  const n = Number(raw.trim())
  return raw.trim() !== '' && Number.isFinite(n) && n >= 0 ? n / GiB : null
}

export function parsePreflight(out: { osRelease: string; unameM: string; memBytes: string; diskFreeBytes: string }): Preflight {
  const problems: PreflightProblem[] = []
  const id = osField(out.osRelease, 'ID').toLowerCase()
  const ver = osField(out.osRelease, 'VERSION_ID')
  const min = MIN_VERSION[id]
  if (min === undefined || !(Number.parseFloat(ver) >= min)) problems.push({ code: 'homebase.vps.os', params: { found: `${id || '?'} ${ver || '?'}` } })
  const m = out.unameM.trim()
  const arch = m === 'x86_64' ? 'x64' : m === 'aarch64' ? 'arm64' : null
  if (!arch) problems.push({ code: 'homebase.vps.arch', params: { found: m || '?' } })
  const ram = gib(out.memBytes)
  if (ram === null || ram < MIN_RAM_GIB - RAM_TOLERANCE_GIB) problems.push({ code: 'homebase.vps.ram', params: { found: ram === null ? '?' : ram.toFixed(1), min: String(MIN_RAM_GIB) } })
  const disk = gib(out.diskFreeBytes)
  if (disk === null || disk < MIN_DISK_GIB) problems.push({ code: 'homebase.vps.disk', params: { found: disk === null ? '?' : disk.toFixed(1), min: String(MIN_DISK_GIB) } })
  return { ok: problems.length === 0, arch, problems }
}
