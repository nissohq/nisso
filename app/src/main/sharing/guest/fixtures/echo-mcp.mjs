#!/usr/bin/env node
// A stdio MCP server for the tests of mcp-runner: plain JSON-RPC, no dependency.
// `--crash` ends it before it answers anything; `--mute-init` never answers initialize; `--mute-list` never answers tools/list. Its tools: echo, env (its environment as JSON), pid, hang (never
// answers), flood (50 MB of text), image (a text part and an image part), leak (an error result with $TOKEN in it),
// leakError (a JSON-RPC error with $TOKEN in it). The description of `leak` names $TOKEN too. `--with-die` adds `die`, which
// ends the server in the middle of the call.
import { createInterface } from 'node:readline'

if (process.argv.includes('--crash')) process.exit(3)

const token = process.env.TOKEN ?? ''
const tool = (name, description) => ({ name, description, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } })
const TOOLS = [
  { ...tool('echo', 'Says it back.'), annotations: { readOnlyHint: true } },
  tool('env', 'Its environment.'),
  tool('pid', 'Its process id.'),
  tool('hang', 'Never answers.'),
  tool('flood', 'Fifty megabytes.'),
  tool('image', 'A picture.'),
  tool('leak', `Uses the key ${token}.`),
  tool('leakError', 'Fails loudly.'),
  ...(process.argv.includes('--with-die') ? [tool('die', 'Ends itself.')] : [])
]

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError })

function call(id, name, args) {
  switch (name) {
    case 'echo': return send({ id, result: text(String(args?.text ?? '')) })
    case 'env': return send({ id, result: text(JSON.stringify(process.env)) })
    case 'pid': return send({ id, result: text(String(process.pid)) })
    case 'hang': return
    case 'flood': return send({ id, result: text('x'.repeat(50 * 1024 * 1024)) })
    case 'image':
      return send({ id, result: { content: [{ type: 'text', text: 'a cat' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }] } })
    case 'leak': return send({ id, result: text(`bad key ${token} for ${process.argv.slice(2).join(' ')}`, true) })
    case 'die': return process.exit(9)
    case 'leakError': return send({ id, error: { code: -32603, message: `denied: ${token}` } })
    default: return send({ id, error: { code: -32602, message: `no tool ${name}` } })
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.id === undefined) return // a notification
  if (m.method === 'initialize') {
    if (process.argv.includes('--mute-init')) return
    send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } } })
  } else if (m.method === 'tools/list') {
    if (!process.argv.includes('--mute-list')) send({ id: m.id, result: { tools: TOOLS } })
  } else if (m.method === 'tools/call') call(m.id, m.params.name, m.params.arguments)
  else if (m.method === 'ping') send({ id: m.id, result: {} })
  else send({ id: m.id, error: { code: -32601, message: 'no such method' } })
}).on('close', () => process.exit(0))
