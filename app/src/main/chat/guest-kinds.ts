/**
 * Ruling R16: a guest's request may be allowed only if it is of a kind known to show everything that runs. Read from
 * the engine v0.23.6; a kind that is not here, a new one included, can only be refused.
 *
 * A terminal command's key is the rule that flagged it, word for word (approval/detection/patterns.py), and its
 * `command` is the whole command line. Left out, because what runs or is written is somewhere else:
 * - what is fetched, decoded, or in a file ("pipe remote content to shell", "execute a just-downloaded file", "pipe
 *   decoded content to shell…", "chmod +x followed by immediate execution", "osascript program comes from…");
 * - files copied, linked or written over a config, a key or a shell's startup file ("copy/move file into…", "overwrite
 *   project env/config…", "in-place edit of…"), the same as ssh_config_write;
 * - secrets sent out, reverse shells, cloud metadata, sudo, another machine's docker, the engine itself;
 * - what the engine could not read to the end, or found hidden characters in;
 * - Windows rules: the engine runs on macOS and Linux.
 * Engine names only the FIRST rule that a command breaks, so this list does not keep a second one out: what protects
 * there is that the whole command is on the screen.
 *
 * Other kinds left out: protected_instruction_file, ssh_config_write and shell_rc_write (a path, not what is written),
 * plugin_rule:* (a tool's name, no arguments), cua:* (a click on something unseen), editor-* (an editor's diff),
 * the sandbox's access and network (`once` lasts there), and what else is asked under mcp_elicitation: event
 * subscriptions (standing, the arguments cut without a mark), spend limits, payment cards, a server's own questions.
 */
const COMMAND_KEYS = new Set([
  // deletes what the command names
  'delete in root path', 'recursive delete', 'recursive delete (long flag)', 'recursive delete (flags after operands)',
  'find -delete', 'find -exec/-execdir rm', 'xargs with rm',
  // permissions and owners of what the command names
  'world/other-writable permissions', 'recursive world/other-writable (long flag)', 'recursive chown to root', 'recursive chown to root (long flag)',
  // disks the command names
  'format filesystem', 'disk copy', 'write to block device',
  // SQL in the command
  'SQL DROP', 'SQL DELETE without WHERE', 'SQL TRUNCATE',
  // services and processes the command names
  'stop/restart system service', 'kill all processes', 'force kill processes', 'force kill processes (killall -KILL)',
  'force kill processes (killall -s KILL)', 'kill processes by regex (killall -r)',
  // the code is in the command
  'script execution via -e/-c flag', 'script execution via heredoc', 'shell execution via heredoc', 'shell command via -c/-lc flag',
  // git on the folder's own repository
  'git reset --hard (destroys uncommitted changes)', 'git force push (rewrites remote history)', 'git force push short flag (rewrites remote history)',
  'git clean with force (deletes untracked files)', 'git branch force delete', 'git branch force delete (long flags)', 'git branch force delete (long flags, force-first)',
  // containers the command names
  'docker compose restart/stop/kill/down (container lifecycle)', 'docker restart/stop/kill (container lifecycle)', 'docker/podman rm (container destruction)',
  'docker compose rm (container destruction)', 'docker/podman volume rm/prune (volume data destruction)',
  // packages the command names
  'package manager uninstall'
])

/** The params of a plain approval. One with any other key is of a shape we do not know. */
const PLAIN_PARAMS = new Set([
  'session_id', 'request_id', 'gateway_session_id', 'command', 'description', 'choices', 'pattern_key', 'pattern_keys', 'allow_permanent', 'allow_session',
  'smart_denied', 'timeout_s', 'kind'
])

// tools/mcp/handlers.py `_ask_for_call`: a tool that may write, of a server the owner does not trust. The arguments are
// in `command`; the engine marks a cut there itself (`hidesSome`). The description is the engine's own, so that a server's own
// question cannot pass for this one. Over a spend limit the text differs, and does not match.
const MCP_CALL = /^MCP tool '([^'\n]+)' on UNTRUSTED server '([^'\n]+)' wants to run\. This tool is write-capable \(no readOnlyHint=true annotation\) and may modify external state\.(?:\n\nArguments:\n[^]+)?$/
const MCP_WHY = /^Server '([^'\n]+)' is configured 'trust: untrusted'\. Approve to run '([^'\n]+)' once, for this session, or always, or deny to block it\.$/

/** Is it of a kind that shows everything that runs? */
export function showsAll(params: Record<string, unknown>): boolean {
  const { command, description, pattern_key: key, pattern_keys: keys } = params
  if (typeof command !== 'string' || !command || typeof key !== 'string') return false
  if (!Array.isArray(keys) || !keys.includes(key)) return false
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && !PLAIN_PARAMS.has(k)) return false
  if (params.kind !== undefined && params.kind !== null && params.kind !== 'command') return false
  // approval/gate.py `check_execute_code_guard`: the whole script is the command.
  if (key === 'execute_code') return keys.length === 1 && /^execute_code <<'PY'\n[^]*\nPY$/.test(command)
  if (key === 'mcp_elicitation') {
    const call = keys.length === 1 && MCP_CALL.exec(command)
    const why = typeof description === 'string' && MCP_WHY.exec(description)
    return !!call && !!why && call[1] === why[2] && call[2] === why[1]
  }
  return keys.every((k) => COMMAND_KEYS.has(k))
}
