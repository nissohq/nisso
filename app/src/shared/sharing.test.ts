import { describe, expect, it } from 'vitest'
import { ownProfiles, SHARE_PROFILE, toolsOf, type ShareRules } from './sharing'

const rules = (o: Partial<ShareRules> = {}): ShareRules => ({
  memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50, ...o
})
const ALWAYS = ['clarify', 'skills_list', 'skill_view']
const MEMORY = ['memory_save', 'memory_search', 'memory_retract', 'daily_log', 'recall']
const sorted = (a: string[]) => [...a].sort()

describe('toolsOf', () => {
  it('gives questions, skills and the five memory tools', () => {
    for (const memory of ['own', 'shared'] as const) expect(sorted(toolsOf(rules({ memory })))).toEqual(sorted([...ALWAYS, ...MEMORY]))
  })
  it('gives a reader only the two reading memory tools', () => {
    expect(sorted(toolsOf(rules({ memory: 'read' })))).toEqual(sorted([...ALWAYS, 'memory_search', 'recall']))
  })
  it('gives a folder its file tools', () => {
    const base = [...ALWAYS, ...MEMORY]
    const of = (write: boolean, terminal: boolean) => sorted(toolsOf(rules({ folder: { path: '/x', write }, terminal })))
    expect(of(false, false)).toEqual(sorted([...base, 'read_file', 'search_files']))
    expect(of(true, false)).toEqual(sorted([...base, 'read_file', 'search_files', 'write_file', 'patch']))
    expect(of(false, true)).toEqual(sorted([...base, 'read_file', 'search_files', 'terminal', 'process_manage']))
    expect(of(true, true)).toEqual(sorted([...base, 'read_file', 'search_files', 'write_file', 'patch', 'terminal', 'process_manage']))
  })
  it('gives no terminal without a folder', () => {
    expect(toolsOf(rules({ terminal: true }))).toEqual(toolsOf(rules()))
  })
  it('gives web search only when it is on', () => {
    expect(sorted(toolsOf(rules({ webSearch: true })))).toEqual(sorted([...toolsOf(rules()), 'web_search', 'web_extract']))
  })
})

describe('SHARE_PROFILE', () => {
  it('is a share profile name and nothing else', () => {
    expect(SHARE_PROFILE.test('share-0123456789abcdef')).toBe(true)
    for (const bad of ['share-anna', 'share-0123456789ABCDEF', 'share-0123456789abcdef0', 'xshare-0123456789abcdef', 'share-0123456789abcdef\n']) {
      expect(SHARE_PROFILE.test(bad)).toBe(false)
    }
  })
})

describe('ownProfiles', () => {
  const NAMES = ['default', 'kira', 'share-anna', 'share-0123456789abcdef']
  it('drops only the names that match SHARE_PROFILE', () => {
    expect(ownProfiles(NAMES)).toEqual(['default', 'kira', 'share-anna'])
    expect(ownProfiles(NAMES.map((name) => ({ name })))).toEqual([{ name: 'default' }, { name: 'kira' }, { name: 'share-anna' }])
    expect(ownProfiles(['share-0123456789ABCDEF', 'share-0123456789abcde'])).toHaveLength(2)
  })
})
