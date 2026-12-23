// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appTabUrl, serverAppOf, serverAppUrl } from '../apps/open-app'
import { UrlView } from './UrlView'

const win = window as unknown as { __NISSO_VPS__?: boolean; nisso: unknown }
beforeEach(() => {
  let n = 0
  win.nisso = { appTicket: vi.fn(async () => ({ path: `/api/app/t${++n}/`, expiresAt: 0 })), appsList: vi.fn(async () => [{ slug: 'report', title: 'Monthly report' }]) }
})
afterEach(() => {
  cleanup()
  delete win.__NISSO_VPS__
})

it("on the VPS's page an app opens in a tab by a ticket, a new one at each load", async () => {
  win.__NISSO_VPS__ = true
  render(<UrlView url={serverAppUrl('report')} />)
  await screen.findAllByTitle('Monthly report')
  const frame = await waitFor(() => document.querySelector('iframe')!)
  expect(frame.title).toBe('Monthly report')
  expect(frame.getAttribute('src')).toBe('/api/app/t1/')
  expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
  fireEvent.click(screen.getAllByRole('button')[0])
  await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('src')).toBe('/api/app/t2/'))
})

it('elsewhere an app has its own address', () => {
  expect(appTabUrl({ slug: 'report', url: 'http://127.0.0.1:1/apps/report/' })).toBe('http://127.0.0.1:1/apps/report/')
  expect(serverAppOf(serverAppUrl('report'))).toBeNull()
  win.__NISSO_VPS__ = true
  expect(serverAppOf('https://example.com/apps/report/')).toBeNull()
  expect(serverAppOf(`${window.location.origin}/apps/../x/`)).toBeNull()
})
