// Starts the mock engine with the demo data in place of its own fixtures: node mock-demo.mjs <port>
import { Server } from 'node:http'
import { registerHooks } from 'node:module'

const demo = new URL('./demo-data.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    const swap = specifier === './fixtures.mjs' && context.parentURL?.endsWith('/server.mjs')
    return swap ? { url: demo, shortCircuit: true } : next(specifier, context)
  }
})
// The app signs in to its own engine with a token, the mock knows only one-time tickets: swap one for the other.
const emit = Server.prototype.emit
Server.prototype.emit = function (event, req, ...rest) {
  const url = event === 'upgrade' ? new URL(req.url, 'http://mock') : null
  if (!url || url.searchParams.has('ticket')) return emit.call(this, event, req, ...rest)
  void fetch(`http://127.0.0.1:${this.address().port}/api/auth/ws-ticket`, { method: 'POST', headers: { Authorization: 'Bearer demo' } })
    .then((r) => r.json())
    .then(({ ticket }) => {
      url.searchParams.set('ticket', ticket)
      req.url = `${url.pathname}${url.search}`
      emit.call(this, event, req, ...rest)
    })
  return true
}
const { startMock } = await import('../mock-engine/server.mjs')
const mock = await startMock({ port: Number(process.argv[2]) })
console.log(`mock ready: ${mock.url ?? mock.port ?? process.argv[2]}`)
