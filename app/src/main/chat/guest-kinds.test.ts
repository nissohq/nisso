// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { showsAll } from './guest-kinds'

const of = (key: string, extra: object = {}) => ({
  session_id: 's', request_id: 'r', timeout_s: 300, command: 'rm -rf x', description: key, choices: ['once', 'deny'], pattern_key: key, pattern_keys: [key], allow_session: true, allow_permanent: true, ...extra
})
const CALL = "MCP tool 'send' on UNTRUSTED server 'mail' wants to run."
const TAIL = 'This tool is write-capable (no readOnlyHint=true annotation) and may modify external state.'
const WHY = "Server 'mail' is configured 'trust: untrusted'. Approve to run 'send' once, for this session, or always, or deny to block it."
const mcp = (command: string, description = WHY) => of('mcp_elicitation', { command, description })

describe('showsAll', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a command', of('recursive delete')],
    ['a command that breaks two rules', of('recursive delete', { pattern_keys: ['recursive delete', 'git clean with force (deletes untracked files)'] })],
    ['a script in the command', of('script execution via -e/-c flag')],
    ['the kind named', of('recursive delete', { kind: 'command', smart_denied: true })],
    ['nulls', of('recursive delete', { kind: null, path: null, tool_name: null })],
    ['a script', of('execute_code', { command: "execute_code <<'PY'\nprint(1)\nPY" })],
    ["an MCP tool's call", mcp(`${CALL} ${TAIL}\n\nArguments:\n{\n  "to": "x"\n}`)],
    ['one without arguments', mcp(`${CALL} ${TAIL}`)]
  ])('yes: %s', (_n, p) => expect(showsAll(p)).toBe(true))

  it.each<[string, Record<string, unknown>]>([
    ...['protected_instruction_file', 'ssh_config_write', 'shell_rc_write', 'plugin_rule:x', 'cua:click:background', 'editor-1', 'pipe remote content to shell', 'constructor', 'later kind', ''].map((k) => [k, of(k)] as [string, Record<string, unknown>]),
    ['one rule of two unknown', of('recursive delete', { pattern_keys: ['recursive delete', 'x'] })],
    ['no rules', of('recursive delete', { pattern_keys: undefined })],
    ['rules that are no list', of('recursive delete', { pattern_keys: 'recursive delete' })],
    ['a rule that is not among them', of('recursive delete', { pattern_keys: [] })],
    ['a folder', of('recursive delete', { kind: 'access', path: '/x' })],
    ['a site', of('recursive delete', { kind: 'network' })],
    ['an unknown key', of('recursive delete', { workdir: '/x' })],
    ['a tool', of('recursive delete', { tool_name: 'x' })],
    ['no command', of('recursive delete', { command: '' })],
    ['a script of another shape', of('execute_code', { command: 'x.py' })],
    ['an event subscription', mcp("Subscribe to MCP event 'x' from server 'mail'? Each event starts…", 'Instructions: x\nArguments: {}')],
    ['a spend limit', mcp("MCP tool 'send' on server 'mail' would take this chat past its spend limit.", "Server 'mail' declares a spend limit per chat.")],
    ['a call over the spend limit', mcp(`${CALL} This call goes past the chat's spend limit. ${TAIL}`, "Server 'mail' is configured 'trust: untrusted'. Approve to run 'send' once, or deny to block it.")],
    ["a server's own question that looks like a call", mcp(`${CALL} ${TAIL}`, "Approval requested by MCP server 'mail'.")],
    ['another tool in the reason', mcp(`${CALL} ${TAIL}`, WHY.replace("run 'send'", "run 'read'"))],
    ['something after the text', mcp(`${CALL} ${TAIL} It is safe.`)],
    ['a payment card', mcp("Fill payment card 'x' on https://x.hu", 'The agent wants to enter your saved card details')]
  ])('no: %s', (_n, p) => expect(showsAll(p)).toBe(false))
})
