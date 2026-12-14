// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { isolateHome } from '../engine/fixtures'
import { LEGACY_IDENTITY } from '../../shared/identity'
import { migrateUserData } from './copy'
import { migrationErrorText, protectedUserDataDirs, runMigrationAtStart } from './run'

/** appData with the legacy app's userData (prefs.json) and the renamed app's (empty) path. */
function setup() {
  const appData = join(isolateHome(), 'Library', 'Application Support')
  const oldDir = join(appData, LEGACY_IDENTITY.name)
  fs.mkdirSync(oldDir, { recursive: true })
  fs.writeFileSync(join(oldDir, 'prefs.json'), JSON.stringify({ prefsVersion: 2, onboarding: { status: 'done' }, loginItemConfigured: true }))
  const newDir = join(appData, 'otherapp')
  return { appData, oldDir, newDir }
}

function deps(over: Partial<Parameters<typeof runMigrationAtStart>[0]> & { appData: string; newDir: string }) {
  return {
    packaged: true,
    renamed: true,
    ask: vi.fn(async () => 'retry' as const),
    quit: vi.fn(),
    error: vi.fn(),
    check: vi.fn(async () => false),
    migrate: vi.fn(migrateUserData),
    ...over
  }
}

describe('runMigrationAtStart', () => {
  it('not renamed → none, nothing copied', async () => {
    const { appData, newDir } = setup()
    const d = deps({ appData, newDir, renamed: false })
    expect(await runMigrationAtStart(d)).toBe('none')
    expect(d.migrate).not.toHaveBeenCalled()
    expect(fs.existsSync(newDir)).toBe(false)
  })

  it("today's identity is not renamed: none", async () => {
    const { appData } = setup()
    const d = { packaged: true, appData, newDir: join(appData, LEGACY_IDENTITY.name), ask: vi.fn(), error: vi.fn(), quit: vi.fn(), check: vi.fn(), migrate: vi.fn() }
    expect(await runMigrationAtStart(d)).toBe('none')
    expect(d.check).not.toHaveBeenCalled()
  })

  it('waits while the old app runs', async () => {
    const { appData, newDir, oldDir } = setup()
    const check = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const d = deps({ appData, newDir, check })
    expect(await runMigrationAtStart(d)).toBe('migrated')
    expect(d.ask).toHaveBeenCalledTimes(2)
    expect(d.ask).toHaveBeenCalledWith('quitOld')
    expect(check.mock.calls[0][0]).toMatchObject({ oldDir })
    expect(d.migrate).toHaveBeenCalledWith({ oldDir, newDir })
    expect(JSON.parse(fs.readFileSync(join(newDir, 'prefs.json'), 'utf8')).onboarding).toEqual({ status: 'done' })
  })

  it('quit from the dialog → quit, nothing copied', async () => {
    const { appData, newDir } = setup()
    const d = deps({ appData, newDir, check: vi.fn(async () => true), ask: vi.fn(async () => 'quit' as const) })
    expect(await runMigrationAtStart(d)).toBe('quit')
    expect(d.quit).toHaveBeenCalledTimes(1)
    expect(d.migrate).not.toHaveBeenCalled()
    expect(fs.existsSync(newDir)).toBe(false)
  })

  it('dev build → none', async () => {
    const { appData, newDir } = setup()
    const d = deps({ appData, newDir, packaged: false })
    expect(await runMigrationAtStart(d)).toBe('none')
    expect(d.check).not.toHaveBeenCalled()
  })

  it('a failed copy shows the reason and quits instead of starting on an empty userData', async () => {
    const { appData, newDir } = setup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    const d = deps({ appData, newDir, migrate: vi.fn(() => { throw full }) })
    expect(await runMigrationAtStart(d)).toBe('quit')
    expect(d.error).toHaveBeenCalledWith(full)
    expect(d.quit).toHaveBeenCalled()
    err.mockRestore()
  })

  it('a rejecting check or dialog also fails closed: error, quit, never continue', async () => {
    const { appData, newDir } = setup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const d = deps({ appData, newDir, check: vi.fn(async () => true), ask: vi.fn(async () => { throw new Error('dialog failed') }) })
    expect(await runMigrationAtStart(d)).toBe('quit')
    expect(d.error).toHaveBeenCalled()
    expect(d.quit).toHaveBeenCalled()
    expect(d.migrate).not.toHaveBeenCalled()
    err.mockRestore()
  })

  it('the error text: a full disk is named, anything else gives its code or message', () => {
    const t = (k: string, o?: Record<string, unknown>) => `${k}${o ? JSON.stringify(o) : ''}`
    expect(migrationErrorText(Object.assign(new Error('x'), { code: 'ENOSPC' }), t)).toBe('errors.migration.copyFailed{"reason":"errors.migration.diskFull"}')
    expect(migrationErrorText(Object.assign(new Error('x'), { code: 'ERR_FS_CP_SOCKET' }), t)).toBe('errors.migration.copyFailed{"reason":"ERR_FS_CP_SOCKET"}')
    expect(migrationErrorText(new Error('boom'), t)).toBe('errors.migration.copyFailed{"reason":"boom"}')
  })

  it('after a rename the old userData is protected from the file viewers too', () => {
    expect(protectedUserDataDirs('/AS', '/AS/otherapp', true)).toEqual(['/AS/otherapp', `/AS/${LEGACY_IDENTITY.name}`])
    expect(protectedUserDataDirs('/AS', '/AS/nisso', false)).toEqual(['/AS/nisso'])
  })
})
