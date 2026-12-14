// Test support: a hand-built ustar archive (any member name, also `../x` or `/abs`), portable across bsdtar and GNU tar.
function header(name: string, size: number, type = '0', link = ''): Buffer {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, 'utf8')
  if (link) h.write(link, 157, 100, 'utf8')
  h.write('0000644\0', 100)
  h.write('0000000\0', 108)
  h.write('0000000\0', 116)
  h.write(size.toString(8).padStart(11, '0') + '\0', 124)
  h.write('00000000000\0', 136)
  h.write('        ', 148)
  h.write(type, 156)
  h.write('ustar\0', 257)
  h.write('00', 263)
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return h
}

/** A tar file with the given members (regular files; `symlink`/`hardlink` members point at `link`). */
export function rawTar(members: { name: string; data: string; symlink?: string; hardlink?: string }[]): Buffer {
  const parts: Buffer[] = []
  for (const m of members) {
    if (m.symlink !== undefined || m.hardlink !== undefined) {
      parts.push(header(m.name, 0, m.symlink !== undefined ? '2' : '1', m.symlink ?? m.hardlink))
      continue
    }
    const data = Buffer.from(m.data)
    parts.push(header(m.name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}
