import { createPublicKey } from 'node:crypto'
import { LocalizedError } from '../../shared/i18n/errors'
import { ENGINE_TEST_BUILD, type EngineTestBuild } from './test-build'

/** The ed25519 public key (SPKI PEM) that signs engine packs. Each pack's signature is the sibling asset `<url>.sig`
 * (base64, over the 32 raw sha256 bytes). The private half stays off the repo (the release machine's
 * ~/.config/nisso/engine-signing-key.pem). */
export const PINNED_RELEASE_PUBLIC_KEY: string | null = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAu1HjEAHgKqc2eb9pEInjMdIa+fU78lAYx4sSCmYMs7A=\n-----END PUBLIC KEY-----\n'

/** The key packs verify against: a coexistence test build's DEV key wins only in that build, else the pinned key. */
export function releaseKey(build: Pick<EngineTestBuild, 'publicKey'> | null, pinned: string | null): string | null {
  return build ? build.publicKey : pinned
}

export const ENGINE_RELEASE_PUBLIC_KEY: string | null = releaseKey(ENGINE_TEST_BUILD, PINNED_RELEASE_PUBLIC_KEY)

/** The key, or `engine.noReleaseKey` when it is missing or not an ed25519 public key: a pack is never installed unsigned. */
export function requireReleaseKey(key: string | null = ENGINE_RELEASE_PUBLIC_KEY): string {
  if (!key) throw new LocalizedError('engine.noReleaseKey')
  let ok = false
  try {
    ok = createPublicKey(key).asymmetricKeyType === 'ed25519'
  } catch {
    ok = false
  }
  if (!ok) throw new LocalizedError('engine.noReleaseKey')
  return key
}
