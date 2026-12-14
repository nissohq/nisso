// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isSensitive } from './sensitive'

const home = '/Users/x'

describe('isSensitive', () => {
  it('the app’s own signing keys are refused', () => {
    expect(isSensitive('/Users/x/.config/nisso/anything', '/Users/x')).toBe(true)
    expect(isSensitive('/Users/x/.config/nisso', '/Users/x')).toBe(true)
    expect(isSensitive('/Users/x/.config/nisso-notes/a.md', '/Users/x')).toBe(false)
  })

  it('sensitive paths are refused', () => {
    for (const p of [
      '/Users/x/.ssh/id_rsa',
      '/Users/x/proj/.env.local',
      '/Users/x/.hermes/auth.json',
      '/Users/x/.hermes/.env',
      '/Users/x/.hermes/secrets/a.txt',
      '/Users/x/.hermes/vault/b',
      '/Users/x/a/cert.pem',
      '/Users/x/a/service-key.json',
      '/Users/x/Library/Keychains/login.keychain-db',
      '/Users/x/proj/../.ssh/config',
      '/Users/x/.SSH/id_rsa',
      '/Users/x/.Hermes/AUTH.json',
      '/Users/x/.aws/credentials', '/Users/x/.gnupg/a', '/Users/x/.kube/config',
      '/Users/x/.netrc', '/Users/x/.npmrc', '/Users/x/.pypirc',
      '/Users/x/.config/gh/hosts.yml', '/Users/x/.docker/config.json', '/Users/x/p/.git-credentials',
      '/Users/x/.hermes/profiles/a/auth.json', '/Users/x/.hermes/profiles/a/.env',
      '/Users/x/p/id_rsa.pub', '/Users/x/p/id_ed25519', '/Users/x/p/id_ecdsa',
      '/Users/x/p/a.p12', '/Users/x/p/a.pfx', '/Users/x/p/a.keystore'
    ])
      expect(isSensitive(p, home), p).toBe(true)
  })
  it('keys, password stores, cloud credentials and shell histories are refused', () => {
    for (const p of [
      '/Users/x/p/server.key', '/Users/x/p/AuthKey_ABC.p8', '/Users/x/p/putty.ppk', '/Users/x/p/jelszavak.kdbx',
      '/Users/x/p/id_dsa', '/Users/x/.ssh2/id_dsa.pub',
      '/Users/x/.config/gcloud/credentials.db', '/Users/x/.config/gcloud/legacy_credentials/a/adc.json',
      '/Users/x/.azure/msal_token_cache.json', '/Users/x/.terraform.d/credentials.tfrc.json',
      '/Users/x/.pgpass', '/Users/x/.zsh_history', '/Users/x/p/.bash_history', '/Users/x/.Bash_History'
    ])
      expect(isSensitive(p, home), p).toBe(true)
  })
  it('the extra dirs (the app\'s own userData) are refused, with everything under them', () => {
    const userData = '/Users/x/Library/Application Support/nisso'
    for (const p of [userData, `${userData}/engine-token.json`, `${userData}/Local Storage/leveldb/000003.log`])
      expect(isSensitive(p, home, [userData]), p).toBe(true)
    expect(isSensitive('/Users/x/Library/Application Support/nisso-other/a.txt', home, [userData])).toBe(false)
    expect(isSensitive(`${userData}/a.txt`, home)).toBe(false)
  })
  it('normal paths are allowed', () => {
    for (const p of ['/Users/x/DEV/a.ts', '/Users/x/.hermes/config.yaml', '/Users/x/.sshfoo/a', '/Users/x/env.example', '/Users/x/p/keyboard.md', '/Users/x/.config/gcloudx/a', '/Users/x/.terraform.d/plugins/a', '/Users/x/p/history.md'])
      expect(isSensitive(p, home), p).toBe(false)
  })
})
