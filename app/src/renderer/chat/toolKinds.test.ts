import { describe, expect, it } from 'vitest'
import { groupSteps, kindOf, topKinds } from './toolKinds'

describe('kindOf', () => {
  it.each([
    ['read_file', 'read', 'Reading a file'],
    ['view_file', 'read', 'Reading a file'],
    ['write_file', 'edit', 'Editing a file'],
    ['patch', 'edit', 'Editing a file'],
    ['terminal', 'shell', 'Running a command'],
    ['execute_code', 'shell', 'Running a command'],
    ['web_search', 'search', 'Searching'],
    ['search_files', 'search', 'Searching'],
    ['browser_navigate', 'web', 'Opening a web page'],
    ['memory', 'memory', 'Memory'],
    ['skill_view', 'skill', 'Using a skill'],
    ['delegate_task', 'agent', 'Delegating'],
    ['todo', 'plan', 'Updating the plan'],
    ['vision_analyze', 'image', 'Analysing an image']
  ])('%s -> %s', (name, kind, label) => {
    const k = kindOf(name)
    expect(k.kind).toBe(kind)
    expect(k.label).toBe(label)
  })
  it('mcp tool uses the server name', () => {
    const k = kindOf('mcp_github_create_issue')
    expect(k.kind).toBe('mcp')
    expect(k.label).toBe('github tool')
  })
  it('fallback prettifies the raw name', () => {
    const k = kindOf('cron_job_run')
    expect(k.kind).toBe('other')
    expect(k.label).toBe('cron job run')
  })
})

describe('topKinds', () => {
  it('returns up to 3 most frequent kinds', () => {
    const names = ['read_file', 'read_file', 'terminal', 'terminal', 'terminal', 'memory', 'todo']
    expect(topKinds(names.map((name, i) => ({ id: String(i), name }))).map((k) => k.kind)).toEqual(['shell', 'read', 'memory'])
  })
})

describe('groupSteps', () => {
  it('collapses consecutive identical kinds only', () => {
    const s = ['read_file', 'view_file', 'terminal', 'read_file'].map((name, i) => ({ id: String(i), name }))
    const g = groupSteps(s)
    expect(g.map((x) => [x.kind.kind, x.steps.length])).toEqual([['read', 2], ['shell', 1], ['read', 1]])
  })
})
