/**
 * Built-in mainstream provider templates for the "+" Service Provider Picker.
 * Official default Base URLs only; defaultModel is always empty by design.
 */

import {
  PACKYCODE_CONSOLE_URL,
  PACKYCODE_DOCS_URL,
  PACKYCODE_ENDPOINTS,
  PACKYCODE_MONITOR_URL,
  PACKYCODE_PRICING_PAGE_URL,
} from './packycode.mjs';

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    deepFreeze(val);
  }
  return obj;
}

export const WIRE_API_OPTIONS = deepFreeze([
  { id: 'chat', label: 'Chat Completions' },
  { id: 'responses', label: 'Responses API' },
  { id: 'anthropic', label: 'Anthropic Messages' },
  { id: 'gemini', label: 'Gemini Native' },
]);

export const AGY_SUBSCRIPTION_TEMPLATE = deepFreeze({
  id: 'agy',
  name: 'Antigravity',
  group: 'A',
  kind: 'subscription',
  cli: 'agy',
  defaultBaseUrl: '',
  wireApi: 'chat',
  keywords: ['antigravity', 'agy', 'google', 'subscription'],
});

export const PROVIDER_TEMPLATES = deepFreeze([
  {
    id: 'claude',
    name: 'Claude',
    group: 'C',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.anthropic.com',
    wireApi: 'anthropic',
    keywords: ['anthropic', 'claude'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    group: 'D',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    wireBaseUrls: {
      chat: 'https://api.deepseek.com/v1',
      anthropic: 'https://api.deepseek.com/anthropic',
    },
    wireApi: 'chat',
    keywords: ['deepseek', 'dsh'],
  },
  {
    id: 'gemini',
    name: 'Gemini (Google AI Studio)',
    group: 'G',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    wireBaseUrls: {
      chat: 'https://generativelanguage.googleapis.com/v1beta/openai',
      gemini: 'https://generativelanguage.googleapis.com',
    },
    wireApi: 'chat',
    keywords: ['google', 'gemini', 'ai studio', 'aistudio', 'ultra'],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    group: 'H',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    wireApi: 'chat',
    keywords: ['hf', 'huggingface'],
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding (CN)',
    group: 'K',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.kimi.com/coding/v1',
    wireBaseUrls: {
      chat: 'https://api.kimi.com/coding/v1',
      anthropic: 'https://api.kimi.com/coding',
    },
    wireApi: 'chat',
    keywords: ['kimi', 'moonshot', 'coding', 'token plan', 'cn', 'china'],
  },
  {
    id: 'kimi-coding-global',
    name: 'Kimi Coding (Global)',
    group: 'K',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.kimi.ai/coding/v1',
    wireBaseUrls: {
      chat: 'https://api.kimi.ai/coding/v1',
      anthropic: 'https://api.kimi.ai/coding',
    },
    wireApi: 'chat',
    keywords: ['kimi', 'moonshot', 'coding', 'token plan', 'global', 'overseas'],
  },
  {
    id: 'minimax',
    name: 'MiniMax (CN)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    wireBaseUrls: {
      chat: 'https://api.minimaxi.com/v1',
      responses: 'https://api.minimaxi.com/v1',
      anthropic: 'https://api.minimaxi.com/anthropic',
    },
    wireApi: 'chat',
    keywords: ['minimax', 'api', 'cn', 'china'],
  },
  {
    id: 'minimax-global',
    name: 'MiniMax (Global)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.minimax.io/v1',
    wireBaseUrls: {
      chat: 'https://api.minimax.io/v1',
      responses: 'https://api.minimax.io/v1',
      anthropic: 'https://api.minimax.io/anthropic',
    },
    wireApi: 'chat',
    keywords: ['minimax', 'api', 'global', 'overseas'],
  },
  {
    id: 'minimax-token-plan',
    name: 'MiniMax Token Plan (CN)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.minimaxi.com/anthropic',
    wireBaseUrls: {
      chat: 'https://api.minimaxi.com/v1',
      responses: 'https://api.minimaxi.com/v1',
      anthropic: 'https://api.minimaxi.com/anthropic',
    },
    wireApi: 'anthropic',
    keywords: ['minimax', 'token plan', 'm plan', 'coding', 'cn', 'china'],
  },
  {
    id: 'minimax-token-plan-global',
    name: 'MiniMax Token Plan (Global)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.minimax.io/anthropic',
    wireBaseUrls: {
      chat: 'https://api.minimax.io/v1',
      responses: 'https://api.minimax.io/v1',
      anthropic: 'https://api.minimax.io/anthropic',
    },
    wireApi: 'anthropic',
    keywords: ['minimax', 'token plan', 'm plan', 'coding', 'global', 'overseas'],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    wireApi: 'chat',
    keywords: ['mistral'],
  },
  {
    id: 'moonshot-cn',
    name: 'Moonshot / Kimi API (CN)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    wireBaseUrls: {
      chat: 'https://api.moonshot.cn/v1',
      anthropic: 'https://api.moonshot.cn/anthropic',
    },
    wireApi: 'chat',
    keywords: ['moonshot', 'kimi', 'api', 'cn', 'china'],
  },
  {
    id: 'moonshot',
    name: 'Moonshot / Kimi API (Global)',
    group: 'M',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    wireBaseUrls: {
      chat: 'https://api.moonshot.ai/v1',
      anthropic: 'https://api.moonshot.ai/anthropic',
    },
    wireApi: 'chat',
    keywords: ['moonshot', 'kimi', 'api', 'global', 'overseas'],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA',
    group: 'N',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    wireApi: 'chat',
    keywords: ['nvidia', 'nim'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    group: 'O',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    keywords: ['openai', 'gpt', 'codex'],
  },
  {
    id: 'opencode',
    name: 'OpenCode Go',
    group: 'O',
    kind: 'subscription',
    cli: 'opencode',
    defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
    wireApi: 'chat',
    keywords: ['opencode', 'go'],
  },
  {
    id: 'opencode-zen',
    name: 'OpenCode Zen',
    group: 'O',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://opencode.ai/inference/openai/v1',
    wireBaseUrls: {
      chat: 'https://opencode.ai/inference/openai/v1',
      responses: 'https://opencode.ai/inference/openai/v1',
      anthropic: 'https://opencode.ai/inference/anthropic',
      gemini: 'https://opencode.ai/inference/google',
    },
    wireApi: 'chat',
    keywords: ['opencode', 'zen', 'console', 'payg', 'pay-as-you-go'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    group: 'O',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    wireApi: 'chat',
    keywords: ['openrouter'],
  },
  {
    id: 'packycode',
    name: 'PackyCode',
    group: 'P',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    wireApi: 'chat',
    tokenGroup: '',
    unifiedGroups: true,
    consoleUrl: PACKYCODE_CONSOLE_URL,
    endpointFailover: true,
    endpoints: PACKYCODE_ENDPOINTS,
    docsUrl: PACKYCODE_DOCS_URL,
    pricingUrl: PACKYCODE_PRICING_PAGE_URL,
    monitorUrl: PACKYCODE_MONITOR_URL,
    keywords: ['packy', 'packycode', 'codex', 'claude', 'cc', 'gemini'],
  },
  {
    id: 'qianfan',
    name: 'Qianfan (CN)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://qianfan.baidubce.com/v2',
    wireApi: 'chat',
    keywords: ['baidu', 'qianfan', 'api', 'cn', 'china'],
  },
  {
    id: 'qianfan-token-plan',
    name: 'Qianfan Token Plan (CN)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
    wireBaseUrls: {
      chat: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
      anthropic: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal',
    },
    wireApi: 'chat',
    keywords: ['baidu', 'qianfan', 'token plan', 'coding', 'cn', 'china'],
  },
  {
    id: 'qwen',
    name: 'Qwen / Model Studio (CN)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    wireApi: 'chat',
    keywords: ['qwen', 'bailian', 'dashscope', 'alibaba', 'model studio', 'api', 'cn', 'china'],
  },
  {
    id: 'model-studio-global',
    name: 'Qwen / Model Studio (Global)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    wireApi: 'chat',
    keywords: ['qwen', 'bailian', 'dashscope', 'alibaba', 'model studio', 'api', 'global', 'overseas'],
  },
  {
    id: 'qwen-coding',
    name: 'Qwen Coding Plan (CN)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    wireBaseUrls: {
      chat: 'https://coding.dashscope.aliyuncs.com/v1',
      anthropic: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
    },
    wireApi: 'chat',
    keywords: ['qwen', 'bailian', 'dashscope', 'alibaba', 'coding', 'token plan', 'cn', 'china'],
  },
  {
    id: 'qwen-coding-global',
    name: 'Qwen Coding Plan (Global)',
    group: 'Q',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    wireBaseUrls: {
      chat: 'https://coding-intl.dashscope.aliyuncs.com/v1',
      anthropic: 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic',
    },
    wireApi: 'chat',
    keywords: ['qwen', 'bailian', 'dashscope', 'alibaba', 'coding', 'token plan', 'global', 'overseas'],
  },
  {
    id: 'xai',
    name: 'xAI',
    group: 'X',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.x.ai/v1',
    wireApi: 'chat',
    keywords: ['xai', 'grok'],
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    group: 'X',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    wireBaseUrls: {
      chat: 'https://api.xiaomimimo.com/v1',
      anthropic: 'https://api.xiaomimimo.com/anthropic',
    },
    wireApi: 'chat',
    keywords: ['xiaomi', 'mimo', 'api'],
  },
  {
    id: 'xiaomi-token-plan',
    name: 'Xiaomi MiMo Token Plan (CN)',
    group: 'X',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    wireBaseUrls: {
      chat: 'https://token-plan-cn.xiaomimimo.com/v1',
      anthropic: 'https://token-plan-cn.xiaomimimo.com/anthropic',
    },
    wireApi: 'chat',
    keywords: ['xiaomi', 'mimo', 'token plan', 'coding', 'cn', 'china'],
  },
  {
    id: 'xiaomi-token-plan-global',
    name: 'Xiaomi MiMo Token Plan (Global)',
    group: 'X',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
    wireBaseUrls: {
      chat: 'https://token-plan-sgp.xiaomimimo.com/v1',
      anthropic: 'https://token-plan-sgp.xiaomimimo.com/anthropic',
    },
    wireApi: 'chat',
    keywords: ['xiaomi', 'mimo', 'token plan', 'coding', 'global', 'overseas', 'sgp'],
  },
  {
    id: 'zhipu',
    name: 'Zhipu AI (CN)',
    group: 'Z',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    wireBaseUrls: {
      chat: 'https://open.bigmodel.cn/api/paas/v4',
      anthropic: 'https://open.bigmodel.cn/api/anthropic',
    },
    wireApi: 'chat',
    keywords: ['zhipu', 'glm', 'bigmodel', 'api', 'cn', 'china'],
  },
  {
    id: 'zhipu-global',
    name: 'Z.AI (Global)',
    group: 'Z',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    wireBaseUrls: {
      chat: 'https://api.z.ai/api/paas/v4',
      anthropic: 'https://api.z.ai/api/anthropic',
    },
    wireApi: 'chat',
    keywords: ['zhipu', 'z.ai', 'zai', 'glm', 'api', 'global', 'overseas'],
  },
  {
    id: 'zhipu-coding',
    name: 'Zhipu AI Coding Plan (CN)',
    group: 'Z',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    wireBaseUrls: {
      chat: 'https://open.bigmodel.cn/api/coding/paas/v4',
      anthropic: 'https://open.bigmodel.cn/api/anthropic',
    },
    wireApi: 'chat',
    keywords: ['zhipu', 'glm', 'bigmodel', 'coding', 'coding plan', 'token plan', 'cn', 'china'],
  },
  {
    id: 'zhipu-coding-global',
    name: 'Z.AI Coding Plan (Global)',
    group: 'Z',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
    wireBaseUrls: {
      chat: 'https://api.z.ai/api/coding/paas/v4',
      anthropic: 'https://api.z.ai/api/anthropic',
    },
    wireApi: 'chat',
    keywords: ['zhipu', 'z.ai', 'zai', 'glm', 'coding', 'coding plan', 'token plan', 'global', 'overseas'],
  },
]);

export const DSH_SUBSCRIPTION_TEMPLATE = deepFreeze({
  id: 'dsh',
  name: 'DeepSeek Harness',
  group: 'D',
  kind: 'subscription',
  cli: 'dsh',
  defaultBaseUrl: '',
  wireApi: 'chat',
  keywords: ['deepseek', 'harness', 'dsh', 'subscription'],
});

export const DSH_PROVIDER_TEMPLATES = deepFreeze([AGY_SUBSCRIPTION_TEMPLATE, ...PROVIDER_TEMPLATES]);

export const OPENCODE_PROVIDER_TEMPLATES = deepFreeze([
  AGY_SUBSCRIPTION_TEMPLATE,
  DSH_SUBSCRIPTION_TEMPLATE,
  ...PROVIDER_TEMPLATES,
]);

export const CODEX_PROVIDER_TEMPLATES = deepFreeze([
  AGY_SUBSCRIPTION_TEMPLATE,
  DSH_SUBSCRIPTION_TEMPLATE,
  ...PROVIDER_TEMPLATES,
]);

export const PI_SUBSCRIPTION_TEMPLATE = deepFreeze({
  id: 'pi',
  name: 'Pi',
  group: 'P',
  kind: 'subscription',
  cli: 'pi',
  defaultBaseUrl: '',
  wireApi: 'chat',
  keywords: ['pi', 'pi-coding-agent', 'earendil'],
});

export const PI_PROVIDER_TEMPLATES = deepFreeze([
  AGY_SUBSCRIPTION_TEMPLATE,
  DSH_SUBSCRIPTION_TEMPLATE,
  ...PROVIDER_TEMPLATES,
]);

export const HERMES_PROVIDER_TEMPLATES = deepFreeze([
  AGY_SUBSCRIPTION_TEMPLATE,
  DSH_SUBSCRIPTION_TEMPLATE,
  ...PROVIDER_TEMPLATES,
]);

/**
 * Legacy fixed-group PackyCode template aliases retained strictly for backward-compatible
 * resolution of older configs, backups, and tests. Not listed in the "+ Add Provider" picker.
 */
const LEGACY_PROVIDER_TEMPLATES = deepFreeze([
  {
    id: 'packycode-codex',
    name: 'PackyCode (Codex)',
    group: 'P',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    wireApi: 'responses',
    tokenGroup: 'codex',
    consoleUrl: PACKYCODE_CONSOLE_URL,
    endpointFailover: true,
    endpoints: PACKYCODE_ENDPOINTS,
    docsUrl: PACKYCODE_DOCS_URL,
    pricingUrl: PACKYCODE_PRICING_PAGE_URL,
    monitorUrl: PACKYCODE_MONITOR_URL,
    keywords: ['packy', 'packycode', 'codex'],
  },
  {
    id: 'packycode-claude',
    name: 'PackyCode (Claude Code)',
    group: 'P',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    wireApi: 'anthropic',
    tokenGroup: 'cc',
    consoleUrl: PACKYCODE_CONSOLE_URL,
    endpointFailover: true,
    endpoints: PACKYCODE_ENDPOINTS,
    docsUrl: PACKYCODE_DOCS_URL,
    pricingUrl: PACKYCODE_PRICING_PAGE_URL,
    monitorUrl: PACKYCODE_MONITOR_URL,
    keywords: ['packy', 'packycode', 'claude', 'cc'],
  },
  {
    id: 'packycode-gemini',
    name: 'PackyCode (Gemini)',
    group: 'P',
    kind: 'payg',
    cli: 'auto',
    defaultBaseUrl: 'https://cf.api.fan',
    wireApi: 'gemini',
    tokenGroup: 'gemini',
    consoleUrl: PACKYCODE_CONSOLE_URL,
    endpointFailover: true,
    endpoints: PACKYCODE_ENDPOINTS,
    docsUrl: PACKYCODE_DOCS_URL,
    pricingUrl: PACKYCODE_PRICING_PAGE_URL,
    monitorUrl: PACKYCODE_MONITOR_URL,
    keywords: ['packy', 'packycode', 'gemini'],
  },
]);

export function findProviderTemplate(templateId, { templates = PROVIDER_TEMPLATES } = {}) {
  const norm = typeof templateId === 'string' ? templateId.trim().toLowerCase() : '';
  if (!norm) return null;
  const list = Array.isArray(templates) ? templates : PROVIDER_TEMPLATES;
  return (
    list.find((t) => t.id === norm) ||
    LEGACY_PROVIDER_TEMPLATES.find((t) => t.id === norm) ||
    null
  );
}

export function resolveTemplateDefaultBaseUrl(template, wireApi = '') {
  if (!template) return '';
  const wire = String(wireApi || template.wireApi || 'chat').trim().toLowerCase();
  if (template.wireBaseUrls && typeof template.wireBaseUrls === 'object') {
    if (Object.hasOwn(template.wireBaseUrls, wire)) {
      return template.wireBaseUrls[wire];
    }
    if (wire === 'responses' && Object.hasOwn(template.wireBaseUrls, 'chat')) {
      return template.wireBaseUrls.chat;
    }
  }
  return template.defaultBaseUrl || '';
}
