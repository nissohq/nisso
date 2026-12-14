import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { Markdown } from '../ui/Markdown'
import { classifyLink, linkablePath, PaneLinks } from './links'

function host(): PaneHost {
  return { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
}

function mockApi() {
  const api = { openExternal: vi.fn(async () => {}) }
  window.nisso = api as unknown as NissoApi
  return api
}

test('classifyLink sorts files, pane urls and external links', () => {
  expect(classifyLink('/Users/me/a.md')).toEqual({ kind: 'file', path: '/Users/me/a.md' })
  expect(classifyLink('~/DEV/x.ts')).toEqual({ kind: 'file', path: '~/DEV/x.ts' })
  expect(classifyLink('file:///Users/me/a%20b.md')).toEqual({ kind: 'file', path: '/Users/me/a b.md' })
  expect(classifyLink('http://localhost:5173/x')).toEqual({ kind: 'url', url: 'http://localhost:5173/x' })
  expect(classifyLink('http://127.0.0.1:9119')).toEqual({ kind: 'url', url: 'http://127.0.0.1:9119' })
  expect(classifyLink('https://localhost:8443/a')).toEqual({ kind: 'url', url: 'https://localhost:8443/a' })
  // Public sites mostly refuse framing: they open in the browser.
  expect(classifyLink('https://example.com/')).toEqual({ kind: 'external', href: 'https://example.com/' })
  expect(classifyLink('https://127.0.0.1.evil.com/')).toEqual({ kind: 'external', href: 'https://127.0.0.1.evil.com/' })
  expect(classifyLink('http://localhost.evil.com/')).toEqual({ kind: 'external', href: 'http://localhost.evil.com/' })
  expect(classifyLink('http://example.com/')).toEqual({ kind: 'external', href: 'http://example.com/' })
  expect(classifyLink('mailto:a@b.hu')).toEqual({ kind: 'external', href: 'mailto:a@b.hu' })
  expect(classifyLink('javascript:alert(1)')).toBeNull()
  expect(classifyLink('#cim')).toBeNull()
  expect(classifyLink('relative/ut.md')).toBeNull()
})

test('linkablePath accepts only /Users/ and ~/ paths with a known extension and no spaces', () => {
  expect(linkablePath('/Users/me/a.md')).toBe(true)
  expect(linkablePath('~/DEV/app/main.ts')).toBe(true)
  expect(linkablePath('/etc/hosts.conf')).toBe(false)
  expect(linkablePath('/Users/me/a b.md')).toBe(false)
  expect(linkablePath('/Users/me/folder')).toBe(false)
  expect(linkablePath('/Users/me/x.qqq')).toBe(false)
})

test('markdown absolute path link opens file tab', async () => {
  const api = mockApi()
  const h = host()
  render(
    <PaneHostProvider value={h}>
      <PaneLinks codePaths>
        <Markdown>{'[report](/Users/me/report.md), [local](http://localhost:5173/), [web](http://example.com/), `~/DEV/a.ts`, `/Users/me/a b.md`'}</Markdown>
      </PaneLinks>
    </PaneHostProvider>
  )
  await userEvent.click(screen.getByRole('link', { name: 'report' }))
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/Users/me/report.md', title: 'report.md' }, { newColumn: false })
  fireEvent.click(screen.getByRole('link', { name: 'local' }), { metaKey: true })
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'url', url: 'http://localhost:5173/', title: 'localhost:5173' }, { newColumn: true })
  await userEvent.click(screen.getByRole('link', { name: 'web' }))
  expect(api.openExternal).toHaveBeenCalledWith('http://example.com/')
  // Inline code path: clickable; one with a space stays plain code.
  await userEvent.click(screen.getByRole('link', { name: '~/DEV/a.ts' }))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'file', path: '~/DEV/a.ts', title: 'a.ts' }, { newColumn: false })
  expect(screen.queryByRole('link', { name: '/Users/me/a b.md' })).toBeNull()
  expect(h.open).toHaveBeenCalledTimes(3)
})

test('without a link handler the markdown keeps opening links externally', async () => {
  const api = mockApi()
  render(<Markdown>{'[report](/Users/me/report.md) and `~/DEV/a.ts`'}</Markdown>)
  await userEvent.click(screen.getByRole('link', { name: 'report' }))
  expect(api.openExternal).toHaveBeenCalledWith('/Users/me/report.md')
  expect(screen.queryByRole('link', { name: '~/DEV/a.ts' })).toBeNull()
})

test('file:// markdown links survive the url transform and open a file tab; javascript: stays inert', async () => {
  const api = mockApi()
  const h = host()
  render(
    <PaneHostProvider value={h}>
      <PaneLinks>
        <Markdown>{'[x](file:///Users/a/b.md) [rossz](javascript:alert(1)) [web](https://example.com/a)'}</Markdown>
      </PaneLinks>
    </PaneHostProvider>
  )
  await userEvent.click(screen.getByText('x'))
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/Users/a/b.md', title: 'b.md' }, { newColumn: false })
  await userEvent.click(screen.getByText('rossz'))
  await userEvent.click(screen.getByText('web'))
  expect(h.open).toHaveBeenCalledTimes(1)
  expect(api.openExternal).toHaveBeenCalledTimes(1)
  expect(api.openExternal).toHaveBeenCalledWith('https://example.com/a')
  expect(screen.getByText('rossz').closest('a')?.getAttribute('href') ?? '').not.toMatch(/javascript/i)
})

test('without a handler a javascript: link is not passed to openExternal', async () => {
  const api = mockApi()
  render(<Markdown>{'[rossz](javascript:alert(1)) [adat](data:text/html,x)'}</Markdown>)
  await userEvent.click(screen.getByText('rossz'))
  await userEvent.click(screen.getByText('adat'))
  expect(api.openExternal).not.toHaveBeenCalled()
})
