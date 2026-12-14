/** Extensions a path in a bot's text may end in to count as a file (the viewers' types plus a few common ones). */
export const KNOWN_EXT = new Set([
  'md', 'markdown', 'txt', 'log', 'csv', 'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'conf',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'css', 'scss', 'html', 'htm', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'swift', 'c', 'h', 'cpp', 'sql', 'sh', 'zsh',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'pdf'
])

export function hasKnownExt(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name)
  return !!m && KNOWN_EXT.has(m[1].toLowerCase())
}
