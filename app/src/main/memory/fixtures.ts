// Test-only: nisso_memory databases written by the Python store itself (through its CLI), for the view tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const NISSO_CLI = resolve(__dirname, '../../../engine/plugins/nisso_memory/__main__.py')

/** A python3 whose sqlite3 has FTS5, or null (the tests that need it are skipped). */
export function fts5Python(): string | null {
  try {
    execFileSync('python3', ['-I', '-c', 'import sqlite3; c=sqlite3.connect(":memory:"); c.execute("CREATE VIRTUAL TABLE t USING fts5(x)")'], { stdio: 'ignore' })
    return 'python3'
  } catch {
    return null
  }
}

/** Runs the CLI against `home`; stdin is the content for `save`. */
export function nissoCli(home: string, args: string[], input = ''): string {
  const py = fts5Python()
  if (!py) throw new Error('no python3 with FTS5')
  const [cmd, ...rest] = args
  return execFileSync(py, ['-I', NISSO_CLI, cmd, '--home', home, ...rest], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] })
}

/** A tmp home whose memory DB was written by the Python store (the CLI's save), or null without python3 + FTS5. */
export function pythonMemoryHome(saves: { content: string; keywords?: string; tier?: string; agent?: string }[], home?: string): string | null {
  if (!fts5Python()) return null
  const dir = home ?? fs.mkdtempSync(join(tmpdir(), 'nisso-probe-'))
  for (const s of saves) {
    nissoCli(dir, ['save', ...(s.agent ? ['--agent', s.agent] : []), ...(s.keywords ? ['--keywords', s.keywords] : []), ...(s.tier ? ['--tier', s.tier] : [])], s.content)
  }
  return dir
}

const PLUGINS = resolve(__dirname, '../../../engine/plugins')

/** A home whose DB the Python Store builds from a script: memories (tier, keywords, days ago), daily logs, an embedder
 * identity in meta and rows with a vector of that identity. Null without python3 + FTS5. */
export function pythonStoreHome(spec: {
  memories?: { content: string; tier?: string; keywords?: string; daysAgo?: number; embedded?: boolean; retracted?: boolean; author?: string }[]
  logs?: { content: string; date: string; kind?: 'entry' | 'digest' }[]
  identity?: string
}, home?: string): string | null {
  const py = fts5Python()
  if (!py) return null
  const dir = home ?? fs.mkdtempSync(join(tmpdir(), 'nisso-view-'))
  const script = `
import json, sys, time
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from nisso_memory.store import Store, db_path
spec = json.loads(sys.stdin.read())
s = Store(db_path(Path(sys.argv[2])), tz="Europe/Budapest")
now = int(time.time())
for m in spec.get("memories", []):
    i = s.insert("default", m["content"], tier=m.get("tier", "warm"), keywords=m.get("keywords"), created_at=now - int(m.get("daysAgo", 0)) * 86400, author=m.get("author"))
    if m.get("embedded") and spec.get("identity"):
        s.set_embedding(i, b"\\0" * 8, spec["identity"], expect_content=m["content"])
    if m.get("retracted"):
        s.retract(i, "default")
for l in spec.get("logs", []):
    s.add_daily_log("default", l["content"], date=l["date"], kind=l.get("kind", "entry"))
if spec.get("identity"):
    s.meta_set("embedder_identity", spec["identity"])
s.close()
`
  execFileSync(py, ['-I', '-c', script, PLUGINS, dir], { input: JSON.stringify(spec), stdio: ['pipe', 'inherit', 'inherit'] })
  return dir
}
