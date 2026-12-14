import { expect, test } from 'vitest'
import { isRendererUrl, relaxFrameAncestors } from './frame'

test('relaxes only frame-ancestors none in the CSP header, any case', () => {
  const h = { 'Content-Security-Policy': ["default-src 'self'; frame-ancestors 'none'; base-uri 'self'"], 'X-Content-Type-Options': ['nosniff'] }
  expect(relaxFrameAncestors(h)).toEqual({ 'Content-Security-Policy': ["default-src 'self'; base-uri 'self'"], 'X-Content-Type-Options': ['nosniff'] })
  expect(relaxFrameAncestors({ 'content-security-policy': ["frame-ancestors 'none'"] })).toEqual({ 'content-security-policy': [''] })
  expect(relaxFrameAncestors(undefined)).toBeUndefined()
})

test('only our own renderer counts as the top frame', () => {
  expect(isRendererUrl('file:///Applications/Nisso%20App.app/Contents/Resources/app.asar/out/renderer/index.html', undefined)).toBe(true)
  expect(isRendererUrl('https://evil.example/', undefined)).toBe(false)
  expect(isRendererUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
  expect(isRendererUrl('file:///x.html', 'http://localhost:5173')).toBe(false)
  expect(isRendererUrl(undefined, undefined)).toBe(false)
})
