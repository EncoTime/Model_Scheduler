/**
 * Pure, isomorphic provider balance-support classification shared between
 * core balance queries (`packages/core/src/balance.mjs`) and the Quotas UI
 * (`packages/ui/src/tabs/routing.js`).
 */

function stripSingleTrailingDot(host) {
  const s = String(host || '').trim().toLowerCase();
  return s.endsWith('.') && !s.endsWith('..') ? s.slice(0, -1) : s;
}

/**
 * Extract normalized lowercase hostname from an HTTP(S) URL string.
 * Returns empty string for empty or invalid URLs.
 */
export function normalizeBalanceHostname(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return '';
  try {
    return stripSingleTrailingDot(new URL(raw).hostname);
  } catch {
    return '';
  }
}

/**
 * Classify a logical API host for key-scoped balance query capability.
 */
export function classifyBalanceHost(host, { templateId = '', apiKey = '' } = {}) {
  const cleanHost = stripSingleTrailingDot(host);
  const normTpl = String(templateId || '').trim().toLowerCase();
  const isMiniMaxHost = /(?:^|\.)minimax(?:i\.com|\.io)$/iu.test(cleanHost);
  const isMiniMaxTokenPlan =
    normTpl === 'minimax-token-plan' ||
    normTpl === 'minimax-token-plan-global' ||
    (isMiniMaxHost && String(apiKey || '').startsWith('sk-cp-'));
  const isOfficialNoBalanceHost =
    cleanHost === 'api.openai.com' ||
    cleanHost === 'api.anthropic.com' ||
    cleanHost === 'generativelanguage.googleapis.com' ||
    cleanHost === 'open.bigmodel.cn' ||
    cleanHost === 'api.z.ai' ||
    /(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/u.test(cleanHost) ||
    /(?:^|\.)xiaomimimo\.com$/u.test(cleanHost) ||
    cleanHost === 'qianfan.baidubce.com' ||
    cleanHost === 'api.mistral.ai' ||
    cleanHost === 'api.x.ai' ||
    cleanHost === 'integrate.api.nvidia.com' ||
    cleanHost === 'router.huggingface.co' ||
    cleanHost === 'opencode.ai' ||
    isMiniMaxHost;
  return { isMiniMaxHost, isMiniMaxTokenPlan, isOfficialNoBalanceHost };
}

/**
 * Check whether console System Access Token + User ID balance auth is configured.
 * Supports both backend secret shape (`systemAccessToken`) and public UI shape (`configured`/`hasToken`).
 */
export function hasConfiguredBalanceAuth(balanceAuth) {
  if (!balanceAuth || typeof balanceAuth !== 'object') return false;
  if (balanceAuth.configured === true) return true;
  const uid = String(balanceAuth.userId ?? '').trim();
  if (!uid) return false;
  return Boolean(balanceAuth.hasToken || balanceAuth.systemAccessToken);
}

/**
 * Determine whether an enabled PAYG provider should be shown in the
 * "API Provider Balances" card on the Quotas tab.
 *
 * Hides providers that cannot query balances (both statically known official
 * endpoints without key-scoped balance APIs and runtime-probed providers
 * returning `errorCode === 'unsupported'`), while preserving providers with
 * valid balance data, configured console balanceAuth, or actionable states
 * (`no_key`, `needs_system_token`, `auth_failed`, transient `query_failed`).
 */
export function isProviderShownInQuotaCard(provider, quotaRecord = null, { balanceAuth = null } = {}) {
  if (!provider || typeof provider !== 'object') return false;
  if (quotaRecord?.ok && quotaRecord?.summary) return true;
  if (quotaRecord && (!quotaRecord.ok || !quotaRecord.summary) && quotaRecord.errorCode === 'unsupported') {
    return false;
  }
  if (hasConfiguredBalanceAuth(balanceAuth)) return true;
  const host = normalizeBalanceHostname(provider.baseUrl || provider.defaultBaseUrl || '');
  if (!host) return true;
  const { isMiniMaxTokenPlan, isOfficialNoBalanceHost } = classifyBalanceHost(host, {
    templateId: provider.templateId || '',
  });
  if (isOfficialNoBalanceHost && !isMiniMaxTokenPlan) return false;
  return true;
}
