// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import { tMain } from '../i18n'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_CSP, AppsPortBusyError, DEFAULT_APPS_PORT, DEV_APPS_PORT, parseAppPath, startAppsServer, type AppsServer } from './server'
import { APP_PORTS, DEV_PORTS } from '../../shared/coexist'

let tmp: string
let srv: AppsServer

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apps-srv-')))
  const v1 = path.join(tmp, 'demo/v1')
  const v2 = path.join(tmp, 'demo/v2')
  for (const [d, t] of [[v1, 'one'], [v2, 'two']] as const) {
    fs.mkdirSync(path.join(d, 'css'), { recursive: true })
    fs.writeFileSync(path.join(d, 'index.html'), `<h1>${t}</h1>`)
    fs.writeFileSync(path.join(d, 'css/s.css'), 'b{}')
  }
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP SECRET')
  fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(v2, 'leak.txt'))
  fs.symlinkSync(tmp, path.join(v2, 'up'))
  srv = await startAppsServer({
    port0: true,
    resolve: (slug, v) => (slug === 'demo' ? path.join(tmp, 'demo', `v${v ?? 2}`) : null)
  })
})
afterEach(async () => {
  await srv.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Raw request so the path is sent exactly as given (no URL normalisation by the client). */
function get(p: string, opts: { method?: string; host?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method: opts.method ?? 'GET', headers: { host: opts.host ?? `127.0.0.1:${srv.port}` } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('parseAppPath', () => {
  it('parses slug, version, rest', () => {
    expect(parseAppPath('/apps/demo/')).toMatchObject({ slug: 'demo', version: undefined, rest: [] })
    expect(parseAppPath('/apps/demo/v3/css/a.css')).toMatchObject({ slug: 'demo', version: 3, rest: ['css', 'a.css'] })
    expect(parseAppPath('/apps/demo/css/a.css')).toMatchObject({ version: undefined, rest: ['css', 'a.css'] })
  })
  it('rejects bad shapes', () => {
    expect(parseAppPath('/x/demo/')).toBeNull()
    expect(parseAppPath('/apps/')).toBeNull()
    expect(parseAppPath('/apps/De Mo/')).toBeNull()
    expect(parseAppPath('/apps/..')).toBeNull()
  })
})

describe('apps server', () => {
  it('serves the current version at /apps/<slug>/', async () => {
    const r = await get('/apps/demo/')
    expect(r.status).toBe(200)
    expect(r.body).toBe('<h1>two</h1>')
    expect(r.headers['content-type']).toBe('text/html; charset=utf-8')
  })

  it('serves a specific version and nested files with the right type', async () => {
    expect((await get('/apps/demo/v1/')).body).toBe('<h1>one</h1>')
    const css = await get('/apps/demo/v1/css/s.css')
    expect(css.status).toBe(200)
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8')
  })

  it('redirects /apps/<slug> to the trailing-slash form', async () => {
    const r = await get('/apps/demo')
    expect(r.status).toBe(301)
    expect(r.headers.location).toBe('/apps/demo/')
  })

  it('sets the strict CSP and hardening headers', async () => {
    const h = (await get('/apps/demo/')).headers
    expect(h['content-security-policy']).toBe(APP_CSP)
    expect(APP_CSP).toContain("default-src 'self' 'unsafe-inline' data: blob:")
    expect(APP_CSP).toContain("connect-src 'self'")
    expect(h['x-content-type-options']).toBe('nosniff')
    expect(h['referrer-policy']).toBe('no-referrer')
  })

  it('HEAD works, other methods are 405', async () => {
    expect((await get('/apps/demo/', { method: 'HEAD' })).status).toBe(200)
    expect((await get('/apps/demo/', { method: 'POST' })).status).toBe(405)
  })

  it('404s: unknown app, unknown version, missing file, outside /apps', async () => {
    expect((await get('/apps/nope/')).status).toBe(404)
    expect((await get('/apps/nope/')).body).toBe(tMain('errors.apps.gone'))
    expect((await get('/apps/demo/missing.js')).status).toBe(404)
    expect((await get('/')).status).toBe(404)
    expect((await get('/mcp/x')).status).toBe(404)
  })

  it.each([
    '/apps/demo/%2e%2e/%2e%2e/secret.txt',
    '/apps/demo/..%2fsecret.txt',
    '/apps/demo/%2e%2e%2f%2e%2e%2fsecret.txt',
    '/apps/demo/css/..%5c..%5csecret.txt',
    '/apps/demo/%00',
    '/apps/..%2fdemo/'
  ])('traversal %s never leaks', async (p) => {
    const r = await get(p)
    expect(r.body).not.toContain('TOP SECRET')
    expect([400, 404]).toContain(r.status)
  })

  it('literal .. segments are normalised away by the URL parser and stay inside /apps', async () => {
    const r = await get('/apps/demo/../../secret.txt')
    expect(r.body).not.toContain('TOP SECRET')
  })

  it('a symlink to a file or a directory outside the version is refused', async () => {
    expect((await get('/apps/demo/leak.txt')).status).toBe(404)
    expect((await get('/apps/demo/up/secret.txt')).status).toBe(404)
  })

  it('refuses a foreign Host header (DNS rebinding)', async () => {
    expect((await get('/apps/demo/', { host: 'evil.example:80' })).status).toBe(403)
    expect((await get('/apps/demo/', { host: `localhost:${srv.port}` })).status).toBe(200)
  })

  it('listens on loopback only and builds urls', () => {
    expect(srv.urlFor('demo')).toBe(`http://127.0.0.1:${srv.port}/apps/demo/`)
    expect(srv.urlFor('demo', 3)).toBe(`http://127.0.0.1:${srv.port}/apps/demo/v3/`)
  })
})

describe('fixed port', () => {
  it('dev and packaged ports differ', () => {
    expect(DEFAULT_APPS_PORT).toBe(APP_PORTS.apps)
    expect(DEV_APPS_PORT).toBe(DEV_PORTS.apps)
    expect(DEV_APPS_PORT).not.toBe(DEFAULT_APPS_PORT)
  })
  it('a busy port is an error, not a random fallback', async () => {
    const a = await startAppsServer({ resolve: () => null, port0: true })
    try {
      const e = await startAppsServer({ resolve: () => null, port: a.port }).catch((x) => x)
      expect(e).toBeInstanceOf(AppsPortBusyError)
      expect(e.message).toBe(`⟦apps.portBusy⟧{"port":${a.port}}`)
    } finally {
      await a.stop()
    }
  })
})
