// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_MCP_PORT, DEV_MCP_PORT, loadMcpConfig, saveMcpConfig } from './config'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const file = () => path.join(dir, 'mcp.json')

describe('loadMcpConfig', () => {
  it('tightens an existing mcp.json to 0600 on load', () => {
    fs.writeFileSync(file(), JSON.stringify({ port: 40123, secret: 'a'.repeat(64) }), { mode: 0o644 })
    fs.chmodSync(file(), 0o644)
    loadMcpConfig(dir)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it('exports both port constants', () => {
    expect([DEFAULT_MCP_PORT, DEV_MCP_PORT]).toEqual([APP_PORTS.mcp, DEV_PORTS.mcp])
  })
  it('creates mcp.json with the default port and a 32-byte hex secret', () => {
    const c = loadMcpConfig(dir)
    expect(c.port).toBe(APP_PORTS.mcp)
    expect(c.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual(c)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })
  it('uses the given default port (dev build)', () => {
    expect(loadMcpConfig(dir, fs, 9132).port).toBe(9132)
  })
  it('reads an existing config unchanged', () => {
    const stored = { port: 40123, secret: 'a'.repeat(64) }
    fs.writeFileSync(file(), JSON.stringify(stored))
    expect(loadMcpConfig(dir)).toEqual(stored)
  })
  it('replaces a broken file and a bad secret', () => {
    fs.writeFileSync(file(), '{nope')
    const a = loadMcpConfig(dir)
    expect(a.secret).toMatch(/^[0-9a-f]{64}$/)
    fs.writeFileSync(file(), JSON.stringify({ port: 40123, secret: 'short' }))
    const b = loadMcpConfig(dir)
    expect(b.port).toBe(40123)
    expect(b.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(b.secret).not.toBe(a.secret)
  })
  it('falls back to the default port when the stored one is invalid', () => {
    fs.writeFileSync(file(), JSON.stringify({ port: 'x', secret: 'b'.repeat(64) }))
    expect(loadMcpConfig(dir)).toEqual({ port: APP_PORTS.mcp, secret: 'b'.repeat(64) })
  })
  it('saveMcpConfig writes the file', () => {
    saveMcpConfig(dir, { port: 5000, secret: 'c'.repeat(64) })
    expect(loadMcpConfig(dir)).toEqual({ port: 5000, secret: 'c'.repeat(64) })
  })
})
