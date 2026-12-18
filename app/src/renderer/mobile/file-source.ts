import type { UploadSource } from '../../shared/bridge/upload'

/**
 * A picked file, read a piece at a time. The bytes are here before they are sent: a file that cannot be read any more (a
 * photo that went back to iCloud) would look like a broken connection if the request read it.
 */
export const sourceOf = (file: File): UploadSource => ({
  name: file.name,
  size: file.size,
  slice: async (from, to) => new Uint8Array(await file.slice(from, to).arrayBuffer())
})
