"""Build check of the core pack (build-pack.sh, step 6b): connections that need node, npx or uvx start in the built pack.

    python3 -I mcp_tools_smoke.py <the payload folder>

It runs the pack's own launcher with an empty environment, a throwaway HOME and HERMES_HOME and a dead proxy, so nothing
is downloaded and no real home is touched. `node` is tested with a small server of our own, twice: the second start
would show an engine that had built itself another environment. npx and uvx need a package from the network for a real
server, so only their programs are run, from where the engine finds them.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

SERVER = """
import readline from 'node:readline'
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l)
  if (m.id === undefined) return
  const result = m.method === 'initialize'
    ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'smoke', version: '1' } }
    : m.method === 'tools/list' ? { tools: [{ name: 'nisso_smoke', description: 'x', inputSchema: { type: 'object' } }] } : {}
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }))
})
"""


def check(root: Path, w: Path) -> str | None:
    """The problem, or None."""
    home, engine_home = w / "home", w / "engine-home"
    home.mkdir()
    engine_home.mkdir()
    (w / "server.mjs").write_text(SERVER, encoding="utf-8")
    (engine_home / "config.yaml").write_text(
        json.dumps({"mcp_servers": {"smoke": {"command": "node", "args": [str(w / "server.mjs")], "enabled": True}}}),
        encoding="utf-8")
    dead = "http://127.0.0.1:9"
    env = {"HOME": str(home), "HERMES_HOME": str(engine_home), "PATH": "/usr/bin:/bin", "TMPDIR": str(w),
           "HTTPS_PROXY": dead, "HTTP_PROXY": dead, "https_proxy": dead, "http_proxy": dead}
    for start in (1, 2):
        r = subprocess.run([str(root / "bin/hermes"), "mcp", "test", "smoke"], env=env, cwd=w,
                           capture_output=True, text=True, timeout=600)
        if "nisso_smoke" not in r.stdout:
            return f"start {start}: the node connection did not come up\n{r.stdout}\n{r.stderr}"
    built = [*engine_home.glob("installs/*/environments/*"), *engine_home.glob("tools/*")]
    if built:
        return f"the engine installed something of its own: {built}"
    store = root / "tools"
    entry = {n: store / f["entry"] for n, f in json.loads((store / "facts.json").read_text(encoding="utf-8"))["packages"].items()}
    path = os.pathsep.join([str(entry["node"] / "bin"), str(entry["npm"] / "bin"), "/usr/bin", "/bin"])
    for tool in (entry["npm"] / "bin" / "npx", entry["uv"] / "uvx"):
        r = subprocess.run([str(tool), "--version"], env={**env, "PATH": path}, cwd=w, capture_output=True, text=True, timeout=120)
        if r.returncode:
            return f"{tool.name} does not run: {r.stderr}"
    return None


def main(payload: str) -> int:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as t:
        problem = check(Path(payload).resolve(), Path(t).resolve())
    print(problem or "node, npx and uvx ok", file=sys.stderr if problem else sys.stdout)
    return 1 if problem else 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
