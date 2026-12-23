import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The model providers the app ships: beside the brain in the server pack, or the checkout's `engine/plugins`. */
export function providerPluginsDir(here: string = dirname(fileURLToPath(import.meta.url))): string {
  const packed = join(here, 'engine-plugins')
  return fs.existsSync(packed) ? packed : join(here, '../../engine/plugins')
}
