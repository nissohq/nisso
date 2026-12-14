// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { modelKeyNames } from './model-keys'
import { PROVIDER_ID } from './profile-files'

const of = (model: string) => modelKeyNames(`model: ${model}`)

describe('modelKeyNames', () => {
  it('has what the provider is known to use, under any of its names', () => {
    expect(of('{default: x, provider: anthropic}')).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'AZURE_ANTHROPIC_KEY'])
    expect(of('{default: x, provider: Claude}')).toEqual(of('{default: x, provider: anthropic}'))
    expect(of('{default: x, provider: google}')).toEqual(['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GEMINI_BASE_URL'])
  })
  it('has every variable the section names', () => {
    const names = of('{default: x, provider: custom, base_url: "https://${HOST_A}/${env:PATH_B}", api_key: "${KEY_C}", api: "${KEY_D}", key_env: KEY_E, api_key_env: KEY_F}')
    expect(names).toEqual(expect.arrayContaining(['HOST_A', 'PATH_B', 'KEY_C', 'KEY_D', 'KEY_E', 'KEY_F']))
  })
  it('has the key the engine looks for by the address', () => {
    expect(of('{default: x, provider: custom, base_url: "https://api.my-vendor.com/v1"}')).toContain('MY_VENDOR_API_KEY')
    for (const url of ['http://127.0.0.1:1234', 'http://localhost:1', 'nonsense']) expect(of(`{default: x, provider: custom, base_url: "${url}"}`).filter((n) => /^(127|LOCALHOST|0)/.test(n))).toEqual([])
  })
  it('has all of them when the engine is to choose by itself', () => {
    for (const m of ['{default: x}', '{default: x, provider: auto}', 'x']) expect(of(m)).toEqual(expect.arrayContaining(['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY']))
    expect(modelKeyNames('')).toContain('OPENAI_API_KEY')
  })
  it('has no other for a provider one signs in to', () => {
    for (const p of ['openai-codex', 'xai-oauth', 'minimax-oauth', 'solstice']) expect(of(`{default: x, provider: ${p}}`)).toEqual([])
  })
  it('knows every other provider', () => {
    const none = ['openai-codex', 'xai-oauth', 'minimax-oauth', 'solstice']
    expect([...new Set(PROVIDER_ID.values())].filter((p) => !none.includes(p) && !of(`{default: x, provider: ${p}}`).length)).toEqual([])
  })
  it('is for a config that cannot be read an error', () => {
    expect(() => modelKeyNames('{')).toThrow('sharing.sourceConfig')
  })
})
