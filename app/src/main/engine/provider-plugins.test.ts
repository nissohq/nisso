// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { builtinLayout, type BuiltinLayout } from './paths'
import { isolateHome, tempUserData } from './fixtures'
import { ensureProviderPlugins, PROVIDER_PLUGINS } from './provider-plugins'

const NAME = 'claude-subscription-directsdk'

function source(root: string, manifest = 'name: x\nversion: 1\n'): string {
  const dir = join(root, NAME)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'plugin.yaml'), manifest)
  fs.writeFileSync(join(dir, '__init__.py'), 'print(1)\n')
  return root
}

describe('ensureProviderPlugins', () => {
  let layout: BuiltinLayout
  let src: string
  beforeEach(() => {
    isolateHome()
    const ud = tempUserData()
    layout = builtinLayout(ud)
    fs.mkdirSync(join(layout.home, 'profiles', 'coder'), { recursive: true })
    fs.mkdirSync(join(layout.home, 'profiles', 'writer'), { recursive: true })
    src = source(join(ud, 'shipped'))
  })

  const target = (home: string) => join(home, 'plugins', 'model-providers', NAME)

  it('ships the Claude subscription plugin', () => {
    expect(PROVIDER_PLUGINS).toEqual([NAME])
  })

  it('copies the plugin into the root home and every profile home', () => {
    expect(ensureProviderPlugins(layout, src)).toBe(3)
    for (const h of [layout.home, join(layout.home, 'profiles', 'coder'), join(layout.home, 'profiles', 'writer')]) {
      expect(fs.readFileSync(join(target(h), '__init__.py'), 'utf8')).toBe('print(1)\n')
    }
  })

  it('only one profile when asked for it', () => {
    expect(ensureProviderPlugins(layout, src, { profile: 'coder' })).toBe(1)
    expect(fs.existsSync(target(join(layout.home, 'profiles', 'coder')))).toBe(true)
    expect(fs.existsSync(target(layout.home))).toBe(false)
  })

  it('an up-to-date copy is left alone; a changed manifest replaces the copy', () => {
    ensureProviderPlugins(layout, src)
    fs.writeFileSync(join(target(layout.home), 'stale.py'), 'x')
    expect(ensureProviderPlugins(layout, src)).toBe(0)
    expect(fs.existsSync(join(target(layout.home), 'stale.py'))).toBe(true)

    source(src, 'name: x\nversion: 2\n')
    expect(ensureProviderPlugins(layout, src)).toBe(3)
    expect(fs.existsSync(join(target(layout.home), 'stale.py'))).toBe(false)
    expect(fs.readFileSync(join(target(layout.home), 'plugin.yaml'), 'utf8')).toContain('version: 2')
  })

  it('a missing shipped plugin copies nothing and does not throw', () => {
    expect(ensureProviderPlugins(layout, join(src, 'nope'))).toBe(0)
  })

  it('a profile name that is not a plain segment is refused', () => {
    expect(ensureProviderPlugins(layout, src, { profile: '../x' })).toBe(0)
  })
})
