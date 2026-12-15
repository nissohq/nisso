import { CLAUDE_SUBSCRIPTION_PROVIDER } from '../../shared/admin'
import { modelSection, PROVIDER_ID } from './profile-files'

/** The environment variables each of the engine's providers takes its key and address from (v0.23.6: hermes_cli/auth.py and
 * plugins/model-providers). One that is missing here is one the owner signs in to; that login is shared by itself. */
const KEYS: Record<string, string> = {
  actual: 'ACTUAL_API_KEY ACTUAL_BASE_URL',
  'ai-gateway': 'AI_GATEWAY_API_KEY AI_GATEWAY_BASE_URL',
  alibaba: 'DASHSCOPE_API_KEY DASHSCOPE_BASE_URL',
  'alibaba-cn': 'DASHSCOPE_API_KEY DASHSCOPE_CN_BASE_URL',
  'alibaba-coding-plan': 'ALIBABA_CODING_PLAN_API_KEY DASHSCOPE_API_KEY ALIBABA_CODING_PLAN_BASE_URL',
  'alibaba-coding-plan-cn': 'ALIBABA_CODING_PLAN_CN_API_KEY ALIBABA_CODING_PLAN_API_KEY DASHSCOPE_API_KEY ALIBABA_CODING_PLAN_CN_BASE_URL',
  'alibaba-token-plan': 'ALIBABA_TOKEN_PLAN_API_KEY ALIBABA_TOKEN_PLAN_BASE_URL',
  'alibaba-token-plan-cn': 'ALIBABA_TOKEN_PLAN_CN_API_KEY ALIBABA_TOKEN_PLAN_API_KEY ALIBABA_TOKEN_PLAN_CN_BASE_URL',
  anthropic: 'ANTHROPIC_API_KEY ANTHROPIC_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_BASE_URL AZURE_ANTHROPIC_KEY',
  arcee: 'ARCEEAI_API_KEY ARCEE_BASE_URL',
  'azure-foundry': 'AZURE_FOUNDRY_API_KEY AZURE_FOUNDRY_BASE_URL AZURE_ANTHROPIC_KEY',
  bedrock: 'AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_BEARER_TOKEN_BEDROCK AWS_PROFILE AWS_REGION AWS_DEFAULT_REGION BEDROCK_BASE_URL',
  commandcode: 'COMMANDCODE_API_KEY COMMANDCODE_BASE_URL',
  'commandcode-anthropic': 'COMMANDCODE_API_KEY COMMANDCODE_ANTHROPIC_BASE_URL',
  custom: 'CUSTOM_BASE_URL OPENAI_API_KEY OPENAI_BASE_URL OPENROUTER_API_KEY OLLAMA_API_KEY',
  deepinfra: 'DEEPINFRA_API_KEY DEEPINFRA_BASE_URL',
  deepseek: 'DEEPSEEK_API_KEY DEEPSEEK_BASE_URL',
  fireworks: 'FIREWORKS_API_KEY',
  gemini: 'GOOGLE_API_KEY GEMINI_API_KEY GEMINI_BASE_URL',
  gmi: 'GMI_API_KEY GMI_BASE_URL',
  huggingface: 'HF_TOKEN HF_BASE_URL',
  kilocode: 'KILOCODE_API_KEY KILOCODE_BASE_URL',
  'kimi-coding': 'KIMI_API_KEY KIMI_CODING_API_KEY KIMI_BASE_URL',
  'kimi-coding-cn': 'KIMI_CN_API_KEY',
  lmstudio: 'LM_API_KEY LM_BASE_URL',
  'meta-ai': 'MODEL_API_KEY META_API_KEY META_MODEL_API_KEY META_BASE_URL',
  minimax: 'MINIMAX_API_KEY MINIMAX_BASE_URL',
  'minimax-cn': 'MINIMAX_CN_API_KEY MINIMAX_CN_BASE_URL',
  'nebius-token-factory': 'NEBIUS_API_KEY NEBIUS_TOKEN_FACTORY_API_KEY NEBIUS_BASE_URL',
  nous: 'NOUS_API_KEY',
  novita: 'NOVITA_API_KEY NOVITA_BASE_URL',
  nvidia: 'NVIDIA_API_KEY NVIDIA_BASE_URL',
  'ollama-cloud': 'OLLAMA_API_KEY OLLAMA_BASE_URL',
  openai: 'OPENAI_API_KEY OPENAI_BASE_URL',
  'openai-api': 'OPENAI_API_KEY OPENAI_BASE_URL',
  'opencode-go': 'OPENCODE_GO_API_KEY OPENCODE_GO_BASE_URL',
  'opencode-zen': 'OPENCODE_ZEN_API_KEY OPENCODE_ZEN_BASE_URL',
  openrouter: 'OPENROUTER_API_KEY OPENROUTER_BASE_URL OPENAI_API_KEY',
  'qwen-oauth': 'QWEN_API_KEY',
  router: 'RAMP_ROUTER_API_KEY ROUTER_API_KEY RAMP_ROUTER_BASE_URL',
  stepfun: 'STEPFUN_API_KEY STEPFUN_BASE_URL',
  'tencent-tokenhub': 'TOKENHUB_API_KEY TOKENHUB_BASE_URL',
  'tencent-tokenplan': 'TOKENPLAN_API_KEY TOKENPLAN_BASE_URL',
  upstage: 'UPSTAGE_API_KEY UPSTAGE_BASE_URL',
  vertex: 'VERTEX_CREDENTIALS_PATH GOOGLE_APPLICATION_CREDENTIALS VERTEX_PROJECT_ID VERTEX_REGION',
  xai: 'XAI_API_KEY XAI_BASE_URL',
  xiaomi: 'XIAOMI_API_KEY XIAOMI_BASE_URL',
  zai: 'GLM_API_KEY ZAI_API_KEY Z_AI_API_KEY GLM_BASE_URL',
  // The app's own plugin; without any of these it takes the login of the engine.
  [CLAUDE_SUBSCRIPTION_PROVIDER]:
    'CLAUDE_CODE_OAUTH_TOKEN CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR CLAUDE_CONFIG_DIR CLAUDE_SUBSCRIPTION_DIRECTSDK_PROXY_AUTH ANTHROPIC_CUSTOM_HEADERS'
}

/** For an address of no known provider the engine also tries `<NAME>_API_KEY`, with the name in the middle of its host. */
function keyByAddress(baseUrl: unknown): string[] {
  let labels: string[]
  try {
    labels = new URL(String(baseUrl)).hostname.split('.')
  } catch {
    return []
  }
  while (['api', 'www'].includes(labels[0])) labels.shift()
  const name = (labels.at(-2) ?? '').replace(/[^a-z0-9]/gi, '_').toUpperCase()
  return /^[A-Z]/.test(name) ? [`${name}_API_KEY`] : []
}

/** The environment variables that this config's model may take its key and address from. */
export function modelKeyNames(configYaml: string): string[] {
  const model = modelSection(configYaml)
  const provider = String(model.provider ?? '').trim().toLowerCase()
  const id = PROVIDER_ID.get(provider)
  // With none the engine takes the first provider it finds a key for.
  const known = !provider || id === 'auto' ? Object.values(KEYS) : [KEYS[id ?? ''] ?? '']
  const named = [...JSON.stringify(model).matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1].trim().replace(/^env:/, '').trim())
  const keyEnv = ['key_env', 'api_key_env'].flatMap((k) => (typeof model[k] === 'string' ? [model[k].trim()] : []))
  return [...new Set([...known.join(' ').split(' '), ...named, ...keyEnv, ...keyByAddress(model.base_url)])].filter(Boolean)
}
