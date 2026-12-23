
/**
 * The VPS's own browser: the Chromium build the engine pins (its pm/lock.json; the versions go together, see the test),
 * run without a window. Bots with the Mac's browser (hands) keep that one.
 */
export const VPS_BROWSER = {
  'x64': { url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.88/linux64/chrome-linux64.zip', sha256: '59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e' },
  'arm64': { url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.88/linux-arm64/chrome-linux-arm64.zip', sha256: '91669b5de79af808d498037dd974e4b09461776a1b5240b3bb656abd17e5d3ab' }
} as const

/** Root's, so that nothing a bot runs can change it. */
export const browserDir = (appId: string): string => `/opt/${appId}-browser`
export const browserExecutable = (appId: string): string => `${browserDir(appId)}/chrome`

/** What Chromium links, by the names Debian 12 and Ubuntu 24.04 give them, and fonts for pages with other scripts. */
const LIBS = [
  'libnss3', 'libnspr4', 'libdbus-1-3', 'libdrm2', 'libgbm1', 'libpango-1.0-0', 'libcairo2', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1',
  'libxext6', 'libxfixes3', 'libxkbcommon0', 'libxrandr2', 'libexpat1', 'fonts-liberation', 'fonts-noto-core', 'fonts-noto-color-emoji',
  'libasound2t64|libasound2', 'libatk1.0-0t64|libatk1.0-0', 'libatk-bridge2.0-0t64|libatk-bridge2.0-0', 'libatspi2.0-0t64|libatspi2.0-0', 'libcups2t64|libcups2', 'libglib2.0-0t64|libglib2.0-0'
]

/**
 * Root, once per version: the libraries, the checked download, and a swap in whole. Ubuntu 23.10+ denies the namespaces
 * Chromium's own sandbox is made of; an AppArmor profile for this one file allows them, so the sandbox stays on.
 * $1 = url, $2 = sha256, $3 = dir, $4 = the app id.
 */
export const BROWSER_STEP =
  'set -eu; url="$1"; sha="$2"; dir="$3"; id="$4"; [ "$(cat "$dir/.sha256" 2>/dev/null || true)" = "$sha" ] && exit 0; export DEBIAN_FRONTEND=noninteractive; ' +
  `apt-get update -qq; want="curl ca-certificates unzip"; for l in ${LIBS.map((l) => `'${l}'`).join(' ')}; do for n in $(printf %s "$l" | tr "|" " "); do ` +
  'if apt-cache show "$n" 2>/dev/null | grep -q "^Filename:"; then want="$want $n"; break; fi; done; done; apt-get install -y -qq --no-install-recommends $want >/dev/null; ' +
  'd=$(mktemp -d /var/tmp/browser.XXXXXX); trap \'rm -rf "$d" "$dir.new"\' EXIT; curl -fsSL --retry 5 --retry-all-errors -o "$d/b.zip" "$url"; ' +
  'printf "%s  %s\\n" "$sha" "$d/b.zip" | sha256sum -c --status -; unzip -q "$d/b.zip" -d "$d/x"; exe=$(find "$d/x" -maxdepth 2 -type f -name chrome | head -n 1); [ -n "$exe" ]; ' +
  'rm -rf "$dir.new" "$dir.old"; mv "$(dirname "$exe")" "$dir.new"; printf "%s\\n" "$sha" > "$dir.new/.sha256"; chown -R root:root "$dir.new"; chmod -R u=rwX,go=rX "$dir.new"; ' +
  'if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true)" = 1 ]; then ' +
  'printf "abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile %s-browser %s/chrome flags=(unconfined) {\\n  userns,\\n}\\n" "$id" "$dir" > "/etc/apparmor.d/$id-browser"; apparmor_parser -r "/etc/apparmor.d/$id-browser"; fi; ' +
  'if [ -e "$dir" ]; then mv "$dir" "$dir.old"; fi; mv "$dir.new" "$dir"; rm -rf "$dir.old"'

export const browserStep = (appId: string, arch: 'x64' | 'arm64'): string[] => ['sh', '-c', BROWSER_STEP, 'sh', VPS_BROWSER[arch].url, VPS_BROWSER[arch].sha256, browserDir(appId), appId]
