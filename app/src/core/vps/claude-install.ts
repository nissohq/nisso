/** Anthropic's own installer, as the service user, into its own home. The file first: a broken download runs nothing. */
export const CLAUDE_INSTALL = 'set -e; f=$(mktemp); trap \'rm -f "$f"\' EXIT; curl -fsSL --retry 3 https://claude.ai/install.sh -o "$f"; bash "$f"'
export const CLAUDE_INSTALL_MS = 5 * 60_000
