import { describe, expect, it } from 'vitest'
import { parseVaultSources, parseVaultTable } from './parse'

const REAL = `                                                      Vault items (1)                                                      
┏━━━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━┳━━━━━━━┳━━━━━━━━━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━━━━━━━━━━━━┓
┃ Handle             ┃ Source       ┃ Kind  ┃ Label                    ┃ Identifier             ┃ Origin                  ┃
┡━━━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━╇━━━━━━━╇━━━━━━━━━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━━━━━━━━━━━━┩
│ vault_228d70aebbf8 │ engine vault │ login │ Google (GTM and GA4 account) │ owner@example.com │ https://www.youtube.com │
└────────────────────┴──────────────┴───────┴──────────────────────────┴────────────────────────┴─────────────────────────┘
Passwords are never shown; the agent fills them server-side from the handle.
`

describe('parseVaultTable', () => {
  it('parses the rich table', () => {
    expect(parseVaultTable(REAL)).toEqual([
      {
        handle: 'vault_228d70aebbf8',
        source: 'engine vault',
        kind: 'login',
        label: 'Google (GTM and GA4 account)',
        identifier: 'owner@example.com',
        origin: 'https://www.youtube.com'
      }
    ])
  })

  it('returns [] for "Vault is empty"', () => {
    expect(parseVaultTable('Vault is empty. Add an item with `hermes vault add`.\n')).toEqual([])
  })

  it('joins a cell wrapped onto two lines', () => {
    const out = [
      '│ vault_1 │ engine vault │ login │ A very long    │ a@b.hu │ https://x.hu │',
      '│         │              │       │ label          │        │              │'
    ].join('\n')
    const rows = parseVaultTable(out)
    expect(rows).toHaveLength(1)
    expect(rows[0].label).toBe('A very long label')
    expect(rows[0].identifier).toBe('a@b.hu')
  })
})

describe('parseVaultSources', () => {
  it('parses the manager lines', () => {
    const out = `  1Password  not installed
  Bitwarden  detected · the agent asks you to unlock it when it needs a login
Managers are picked up automatically when their CLI is installed and signed in.
`
    expect(parseVaultSources(out)).toEqual([
      { name: '1Password', status: 'not installed' },
      { name: 'Bitwarden', status: 'detected · the agent asks you to unlock it when it needs a login' }
    ])
  })
})
