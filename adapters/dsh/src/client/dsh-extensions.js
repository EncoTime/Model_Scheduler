/**
 * DeepSeek Harness (DSH) platform-specific UI extensions for the shared Model Scheduler console:
 *   - DSH account & balance quota card + refresh cooldown/task hooks
 *   - Workflow toggle (`plan`/`implement` vs `direct` failover queue)
 *   - Keys tab: DSH subscription provider badge/meta
 *   - Triggers tab: workflow-disabled notice
 *   - Runs tab: pnpm auto-updater card, live-reload probe, npm fallback
 */

export const FALLBACK_VERSION = '3.4.0';

export const DSH_PLATFORM_PROFILE = Object.freeze({
  id: 'dsh',
  builtinProviderId: 'dsh',
  cliDisplayOrder: ['dsh', 'agy', 'colab', 'codex', 'claude', 'opencode', 'pi'],
  dismissedUpdateStorageKey: 'ms_dsh_dismissed_update_ver',
  fallbackVersion: FALLBACK_VERSION,
  renderShell: true,
  rootClasses: ['ms-root', 'ms-dsh-root'],
  langTarget: 'root',
});

export function normalizeDshStatePayload(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  return {
    ...raw,
    providerTemplates: raw.providerTemplates || raw.templates || [],
    wireApiOptions: raw.wireApiOptions || raw.wireApis || [],
    packyMeta: raw.packyMeta || (raw.packyLinks ? {
      consoleUrl: raw.packyLinks.console,
      docsUrl: raw.packyLinks.docs,
      monitorUrl: raw.packyLinks.monitor,
      pricingUrl: raw.packyLinks.pricing,
    } : {
      docsUrl: 'https://docs.packyapi.ai/',
      pricingUrl: 'https://www.packyapi.ai/pricing',
      monitorUrl: 'https://check.linux.do/group/Packy',
      consoleUrl: 'https://www.packyapi.ai',
    }),
  };
}

export function createDshExtensions(api) {
  const {
    byId,
    idAttrs,
    uiState,
    tr,
    esc,
    callTool,
    runMutation,
    showToast,
    render,
    renderAfterMutation,
    deferOrRenderForTabs,
    canSafeBackgroundRender,
    patchRefreshButtons,
    startRefreshCooldown,
    getRefreshCooldownMs,
    renderRefreshButtonMarkup,
    renderInfoTip,
    formatQueryTime,
    formatMoney,
    formatLocalTimestamp,
    isConfigLockedByActiveRun,
    isEditingFormInput,
    translateServerMessage,
    translateUpdaterLog,
    syncHeaderHealth,
    ensureUpdatePolling,
    refreshStateAfterUpdate,
    showApplyUpdateToast,
    writeDismissedUpdateVersion,
    topUpdateBtn,
    FALLBACK_VERSION: fallbackVer,
  } = api;

  uiState.dshQuotaLoading = false;
  uiState.dshQuotaReqSeq = 0;

  async function fetchDshQuota({
    forceRefresh = false,
    silent = true,
    suppressRender = false,
    startCooldownOnFinish = !silent,
    onDone = null,
  } = {}) {
    if (uiState.dshQuotaLoading && !forceRefresh) return false;
    const relevantTabs = ['routing', 'keys'];
    const mySeq = (uiState.dshQuotaReqSeq = (uiState.dshQuotaReqSeq || 0) + 1);
    uiState.dshQuotaLoading = true;
    if (suppressRender) patchRefreshButtons();
    else if (canSafeBackgroundRender(relevantTabs)) render({ preserveView: true });
    else patchRefreshButtons();
    const epoch = uiState.stateEpoch;
    let updated = false;
    let stale = false;
    let clearedLoading = false;
    try {
      const res = await callTool('app_refresh_dsh_quota', { forceRefresh });
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.dshQuotaReqSeq) {
        stale = true;
        return false;
      }
      if (uiState.data) {
        uiState.data.dshQuota = res.dshQuota;
        const failedCachedRefresh = forceRefresh && res.fetchedFresh === false && Boolean(res.refreshError);
        updated = Boolean(res.dshQuota?.ok) && !failedCachedRefresh;
      }
      if (!silent) {
        if (forceRefresh && !updated && res.refreshError) {
          showToast(translateServerMessage(uiState.lang, res.refreshError));
        } else {
          showToast(updated ? tr('toastDshQuotaRefreshed') : tr('toastQuotaChecked'));
        }
      }
    } catch (e) {
      if (epoch !== uiState.stateEpoch || mySeq !== uiState.dshQuotaReqSeq) {
        stale = true;
        return false;
      }
      if (!silent) showToast(e?.message || tr('actionFailed'));
    } finally {
      if (mySeq === uiState.dshQuotaReqSeq) {
        uiState.dshQuotaLoading = false;
        clearedLoading = true;
      }
      if (!stale && updated && forceRefresh && startCooldownOnFinish) startRefreshCooldown('dsh');
      if (!suppressRender && (!stale || (clearedLoading && relevantTabs.includes(uiState.tab)))) {
        deferOrRenderForTabs(relevantTabs);
      } else {
        patchRefreshButtons();
      }
      if (!stale && typeof onDone === 'function') onDone('dsh', updated);
    }
    return updated;
  }

  return {
    extraRefreshCooldownKeys: ['dsh'],
    extraRefreshButtons: {
      'btn-refresh-dsh-quota': {
        key: 'dsh',
        idleKey: 'queryBalance',
        loadingKey: 'queryingBalance',
      },
    },
    isExtraRefreshLoading(key, state) {
      return key === 'dsh' && state.dshQuotaLoading === true;
    },
    collectExtraQuotaTasks({ forceRefresh, taskOpts, getRefreshCooldownMs: getCd }) {
      if (!forceRefresh || getCd('dsh') <= 0) {
        return { tasks: [fetchDshQuota(taskOpts)], keys: ['dsh'] };
      }
      return { tasks: [], keys: [] };
    },
    snapshotExtraQuota(state) {
      return state.data?.dshQuota;
    },
    hasExtraQuotaChanged(prev, state) {
      return state.data?.dshQuota !== prev;
    },

    getCustomSlotStatusBadge(slot, stage, provider, data, helpers) {
      if (stage !== 'direct') return null;
      const {
        cliDisplayName,
        isKeyUsableUi,
        isPackyProviderUi,
        isUnifiedPackyProviderUi,
        getPackyGroupUi,
        isPackyGroupRestrictedUi,
        getPackyGroupRequiredCliUi,
        packyCatalog,
        tr: tFn,
        esc: eFn,
      } = helpers;
      if (provider.kind === 'subscription') {
        const cliId = provider.cli === 'opencode' ? 'opencode' : provider.cli === 'dsh' ? 'dsh' : provider.cli === 'codex' ? 'codex' : 'agy';
        if (cliId !== 'dsh' && cliId !== 'opencode') {
          const label = tFn('directAgyUnsupportedBadge');
          return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
        }
        if (cliId === 'opencode') {
          const ocKeys =
            data.keys && Object.hasOwn(data.keys, slot.providerId) && Array.isArray(data.keys[slot.providerId])
              ? data.keys[slot.providerId].filter((k) => k && typeof k === 'object')
              : [];
          if (!ocKeys.some((k) => isKeyUsableUi(k))) {
            const label = ocKeys.length === 0 ? tFn('noKeyConfigured') : tFn('noUsableKey');
            return { state: 'err', title: label, html: `<span class="badge ${ocKeys.length === 0 ? 'badge-warn' : 'badge-err'}">${eFn(label)}</span>` };
          }
          if (!(slot.model || provider.defaultModel)) {
            const label = tFn('noModelSelected');
            return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
          }
        }
        return { state: 'ok', title: tFn('ready'), html: '' };
      }

      const slotGroup = String(slot.tokenGroup || '').trim().toLowerCase();
      const isPacky = typeof isPackyProviderUi === 'function' ? Boolean(isPackyProviderUi(provider)) : false;
      const isUnifiedPacky = typeof isUnifiedPackyProviderUi === 'function' ? Boolean(isUnifiedPackyProviderUi(provider)) : false;
      const effGroup = isPacky
        ? (slotGroup || (typeof getPackyGroupUi === 'function' ? String(getPackyGroupUi(provider) || '').trim().toLowerCase() : ''))
        : '';
      if (isUnifiedPacky && !effGroup) {
        const label = tFn('packyGroupSelectPlaceholder');
        return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }
      if (isPacky && effGroup && typeof isPackyGroupRestrictedUi === 'function' && isPackyGroupRestrictedUi(effGroup)) {
        const reqCli = typeof getPackyGroupRequiredCliUi === 'function' ? getPackyGroupRequiredCliUi(effGroup) : '';
        const label = tFn('packyStrictCliBadge');
        const tip = reqCli
          ? tFn('packyStrictCliNotice', { group: effGroup, cli: typeof cliDisplayName === 'function' ? cliDisplayName(reqCli) : reqCli })
          : label;
        return { state: 'err', title: tip, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }

      const readKeyGroupsInline = (k) => {
        const raw =
          Array.isArray(k?.tokenGroups) && k.tokenGroups.length > 0
            ? k.tokenGroups
            : k?.tokenGroup
              ? [k.tokenGroup]
              : [];
        const out = [];
        for (const entry of raw) {
          const g = String(entry ?? '').trim().toLowerCase();
          if (g && !out.includes(g)) out.push(g);
        }
        if (out.length > 1 && out.includes('auto')) return out.filter((g) => g !== 'auto');
        return out;
      };
      const rawKeys =
        data.keys && Object.hasOwn(data.keys, slot.providerId) && Array.isArray(data.keys[slot.providerId])
          ? data.keys[slot.providerId].filter((k) => k && typeof k === 'object')
          : [];
      const keys = isPacky
        ? rawKeys.filter((k) => {
            if (k.groupSource === 'inferred') return false;
            const kGroups = readKeyGroupsInline(k);
            if (isUnifiedPacky) return kGroups.includes(effGroup);
            if (effGroup && kGroups.length > 0 && !kGroups.includes(effGroup)) return false;
            return true;
          })
        : rawKeys;
      const usable = keys.filter((k) => isKeyUsableUi(k));
      if (keys.length === 0) {
        const label = tFn('noKeyConfigured');
        return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }
      if (usable.length === 0) {
        const label = tFn('noUsableKey');
        return { state: 'err', title: label, html: `<span class="badge badge-err">${eFn(label)}</span>` };
      }
      if (!(slot.model || provider.defaultModel)) {
        const label = tFn('noModelSelected');
        return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }
      if (isPacky) {
        const catGroups = Array.isArray(packyCatalog?.groups) ? packyCatalog.groups : [];
        const catMap = new Map(catGroups.filter((g) => g?.id).map((g) => [String(g.id).trim().toLowerCase(), g]));
        const mLower = String(slot.model || provider.defaultModel || '').trim().toLowerCase();
        const disjointNonRestrictedRe = /^(?:deepseek|glm|zai|minimax|qwen|kimi|moonshot|grok|gemini|hunyuan|mimo|baichuan|yi-|llama|mistral|command-)/iu;
        const isDirectEligible = (k) => {
          const kGroups = readKeyGroupsInline(k);
          const kg = effGroup || kGroups[0] || '';
          if (!kg) return false;
          if (typeof isPackyGroupRestrictedUi === 'function' && isPackyGroupRestrictedUi(kg)) return false;
          const autoGroups = Array.isArray(k.autoGroups)
            ? k.autoGroups.map((g) => String(g || '').trim().toLowerCase()).filter(Boolean)
            : [];
          if (kg === 'auto') {
            if (autoGroups.length === 0) return false;
            if (typeof isPackyGroupRestrictedUi === 'function' && autoGroups.some((ag) => isPackyGroupRestrictedUi(ag))) {
              return false;
            }
          }
          if (typeof isPackyGroupRestrictedUi === 'function') {
            const otherRestricted = [...new Set([...kGroups, ...autoGroups])]
              .filter((g) => g && g !== kg && isPackyGroupRestrictedUi(g));
            for (const rg of otherRestricted) {
              const gMeta = catMap.get(rg);
              const rgModels = Array.isArray(gMeta?.models) && gMeta.models.length > 0
                ? new Set(gMeta.models.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
                : null;
              const reqCli = typeof getPackyGroupRequiredCliUi === 'function' ? (getPackyGroupRequiredCliUi(rg) || '') : '';
              const overlaps = rgModels
                ? !mLower || rgModels.has(mLower)
                : !mLower ||
                  (reqCli === 'claude' && /claude|anthropic|sonnet|opus|haiku/iu.test(mLower)) ||
                  (reqCli === 'codex' && /^(?:gpt-|o[134](?:-|$)|codex|chatgpt)/iu.test(mLower)) ||
                  !disjointNonRestrictedRe.test(mLower);
              if (overlaps) return false;
            }
          }
          return true;
        };
        if (!usable.some(isDirectEligible)) {
          const label = tFn('packyStrictCliBadge');
          return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
        }
      }
      return { state: 'ok', title: tFn('readyWithKeys', { usable: usable.length, total: keys.length }), html: '' };
    },

    routing: {
      isSerialOnlyStage(stage) {
        return stage === 'direct';
      },
      isRunnerLockedToAuto(stage) {
        return stage === 'direct';
      },
      isAgyQuotaVisible(data) {
        const agyProv = Object.values(data?.config?.providers || {}).find(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
        );
        if (agyProv) return agyProv.enabled !== false;
        return Boolean(data?.clis?.agy?.installed);
      },
      isStagePromptsVisible(data) {
        return data?.config?.routing?.workflowEnabled !== false;
      },
      getActiveStages() {
        return ['plan', 'implement', 'direct'];
      },
      filterAddSlotProviders(stage, providers) {
        return stage === 'direct' ? providers.filter((p) => p.cli !== 'agy') : providers;
      },
      renderSerialStageBadge(stage, tFn, eFn) {
        return stage === 'direct' ? `<span class="badge badge-info">${eFn(tFn('workflowBadgeOff'))}</span>` : '';
      },
      getSerialStageHint(stage, tFn) {
        return stage === 'direct' ? tFn('directQueueHint') : '';
      },

      renderTopCards() {
        const dshQuota = uiState.data.dshQuota || null;
        const dshTime = formatQueryTime(dshQuota?.fetchedAt);
        const dshLinks = dshQuota?.links && typeof dshQuota.links === 'object' ? dshQuota.links : {};
        const dshUsageUrl =
          typeof dshLinks.usageUrl === 'string' && /^https?:\/\//iu.test(dshLinks.usageUrl) ? dshLinks.usageUrl : '';
        const dshTopUpUrl =
          typeof dshLinks.topUpUrl === 'string' && /^https?:\/\//iu.test(dshLinks.topUpUrl) ? dshLinks.topUpUrl : '';

        let dshStatusBadge = '';
        if (dshQuota?.ok) {
          dshStatusBadge =
            dshQuota.authMode === 'api_key'
              ? `<span class="badge badge-info">${esc(tr('dshApiKeyModeBadge'))}</span>`
              : `<span class="badge badge-ok">${esc(tr('dshSignedInBadge'))}</span>`;
        } else if (dshQuota?.errorCode === 'not_signed_in') {
          dshStatusBadge = `<span class="badge badge-warn">${esc(tr('dshNotSignedInBadge'))}</span>`;
        }

        let dshBody = '';
        if (uiState.dshQuotaLoading && !dshQuota) {
          dshBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
        } else if (!dshQuota) {
          dshBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
        } else if (dshQuota.errorCode === 'not_signed_in') {
          dshBody = `<div class="notice warn"><span>${esc(tr('dshNotSignedIn'))}</span></div>`;
        } else if (dshQuota.errorCode === 'service_unavailable') {
          dshBody = `<div class="muted">${esc(tr('dshServiceUnavailable'))}</div>`;
        } else if (!dshQuota.ok) {
          dshBody = `<div class="notice warn"><span>${esc(translateServerMessage(uiState.lang, dshQuota.error) || tr('balanceQueryFailed'))}</span></div>`;
        } else {
          const accountName = dshQuota.profile?.name || '';
          const accountContact = dshQuota.profile?.contact || '';
          const isApiKeyMode = dshQuota.authMode === 'api_key';
          const accountPrimary = isApiKeyMode
            ? tr('dshApiKeyModeBadge')
            : accountName || accountContact || tr('dshSignedInBadge');
          const accountSub = isApiKeyMode
            ? tr('dshApiKeyAccountNote')
            : accountName && accountContact
              ? accountContact
              : '';
          const accountBox = `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('dshAccountLabel'))}</strong>
                <span class="badge ${isApiKeyMode ? 'badge-info' : 'badge-ok'}">${esc(accountPrimary)}</span>
              </div>
              ${accountSub ? `<div class="muted">${esc(accountSub)}</div>` : ''}
            </div>`;

          const wallets = Array.isArray(dshQuota.wallets) ? dshQuota.wallets.filter((w) => w && typeof w === 'object') : [];
          const walletBoxes =
            wallets.length === 0
              ? `<div class="quota-box">
                  <div class="card-header">
                    <strong>${esc(tr('dshBalanceWalletTitle', { currency: 'CNY' }))}</strong>
                    <span class="badge badge-muted">${esc(tr('dshBalanceEmpty'))}</span>
                  </div>
                </div>`
              : wallets
                  .map((w) => {
                    const total = typeof w.total === 'number' && Number.isFinite(w.total) ? w.total : 0;
                    const toppedUp = typeof w.toppedUp === 'number' && Number.isFinite(w.toppedUp) ? w.toppedUp : 0;
                    const granted = typeof w.granted === 'number' && Number.isFinite(w.granted) ? w.granted : 0;
                    const currency = String(w.currency || 'CNY').toUpperCase();
                    const badgeCls =
                      total <= 0
                        ? 'badge-err'
                        : (currency === 'CNY' && total < 10) || (currency === 'USD' && total < 2)
                          ? 'badge-warn'
                          : 'badge-ok';
                    const breakdown =
                      granted > 0
                        ? tr('dshBalanceBreakdown', {
                            toppedUp: formatMoney(toppedUp, currency),
                            granted: formatMoney(granted, currency),
                          })
                        : tr('dshBalanceToppedUpOnly', {
                            toppedUp: formatMoney(toppedUp, currency),
                          });
                    return `
                      <div class="quota-box">
                        <div class="card-header">
                          <strong>${esc(tr('dshBalanceWalletTitle', { currency }))}</strong>
                          <span class="badge ${badgeCls}">${esc(formatMoney(total, currency))}</span>
                        </div>
                        <div class="muted">${esc(breakdown)}</div>
                      </div>`;
                  })
                  .join('');

          dshBody = `<div class="quota-grid">${accountBox}${walletBoxes}</div>`;
        }

        return `
          <section class="card" ${idAttrs('dsh-quota-card')}>
            <div class="card-header">
              <div class="card-title-row">
                <h2 class="card-title">${esc(tr('dshQuotaTitle'))}</h2>
                ${dshStatusBadge}
                ${dshTime ? `<span class="muted">${esc(dshTime)}</span>` : ''}
              </div>
              <div class="slot-actions">
                ${dshQuota?.ok && dshUsageUrl ? `<button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(dshUsageUrl)}">${esc(tr('dshUsageBtn'))}</button>` : ''}
                ${dshQuota?.ok && dshTopUpUrl ? `<button type="button" class="btn btn-sm btn-ghost" data-open-ext="${esc(dshTopUpUrl)}">${esc(tr('dshTopUpBtn'))}</button>` : ''}
                ${renderRefreshButtonMarkup({ id: 'btn-refresh-dsh-quota', key: 'dsh' })}
              </div>
            </div>
            ${dshBody}
          </section>`;
      },

      renderBeforeQueues() {
        const config = uiState.data.config || {};
        const configLocked = isConfigLockedByActiveRun();
        const workflowEnabled = config.routing?.workflowEnabled !== false;
        return `
          <section class="card workflow-mode-card" ${idAttrs('workflow-mode-card')}>
            <div class="card-header">
              <div class="card-title-row">
                <h2 class="card-title">${esc(tr('workflowToggleTitle'))}</h2>
                <span class="badge ${workflowEnabled ? 'badge-ok' : 'badge-info'}">${esc(workflowEnabled ? tr('workflowBadgeOn') : tr('workflowBadgeOff'))}</span>
                ${renderInfoTip({ id: 'dsh-workflow-mode', title: tr('workflowToggleTitle'), text: workflowEnabled ? tr('workflowToggleDescOn') : tr('workflowToggleDescOff') })}
              </div>
              <label class="brew-switch-wrap">
                <input ${idAttrs('toggle-workflow-enabled')} type="checkbox" switch role="switch" ${workflowEnabled ? 'checked' : ''}${uiState.routingSaving || configLocked ? ' disabled' : ''} />
              </label>
            </div>
          </section>`;
      },

      renderQueues(_extCtx, renderStageQueue) {
        const workflowEnabled = uiState.data.config?.routing?.workflowEnabled !== false;
        return workflowEnabled
          ? `<div class="grid-2">
              ${renderStageQueue('plan', tr('stagePlan'))}
              ${renderStageQueue('implement', tr('stageImplement'))}
            </div>`
          : renderStageQueue('direct', tr('stageDirect'));
      },

      bindEvents(_extCtx, { saveRoutingLocked }) {
        byId('btn-refresh-dsh-quota')?.addEventListener('click', () => {
          if (uiState.dshQuotaLoading) return;
          if (getRefreshCooldownMs('dsh') > 0) {
            showToast(tr('toastRefreshCooldown'));
            return;
          }
          fetchDshQuota({ forceRefresh: true, silent: false });
        });

        byId('toggle-workflow-enabled')?.addEventListener('change', async (ev) => {
          const toggleEl = ev.currentTarget;
          const nextEnabled = Boolean(toggleEl.checked);
          const ok = await saveRoutingLocked(
            { routing: { workflowEnabled: nextEnabled } },
            nextEnabled ? 'toastWorkflowEnabled' : 'toastWorkflowDisabled',
            toggleEl,
          );
          if (!ok && toggleEl.isConnected) {
            toggleEl.checked = !nextEnabled;
          }
        });
      },
    },

    keys: {
      getSubscriptionProviders(config) {
        const list = Object.values(config?.providers || {}).filter(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && (p.cli === 'dsh' || p.cli === 'agy'),
        );
        list.sort((a, b) => (a.cli === 'dsh' ? -1 : b.cli === 'dsh' ? 1 : 0));
        return list;
      },
      getSubscriptionsTabLabel(subProviders) {
        return subProviders.length > 1 ? tr('subChannelsMultiTab') : tr('subChannelsTab');
      },
      getSubscriptionRowMeta(p, data) {
        const isDsh = p.cli === 'dsh';
        const installed = isDsh ? (data?.clis?.dsh?.installed !== false) : Boolean(data?.clis?.[p.cli]?.installed);
        let extraBadges = '';
        let metaText = '';
        const dshQuota = data?.dshQuota || null;
        if (isDsh && dshQuota) {
          if (dshQuota.ok) {
            const primaryWallet = Array.isArray(dshQuota.wallets) ? dshQuota.wallets[0] : null;
            if (primaryWallet && typeof primaryWallet.total === 'number' && Number.isFinite(primaryWallet.total)) {
              extraBadges += `<span class="badge badge-info">${esc(formatMoney(primaryWallet.total, primaryWallet.currency || 'CNY'))}</span>`;
            }
            metaText =
              dshQuota.authMode === 'api_key'
                ? tr('dshApiKeyAccountNote')
                : [dshQuota.profile?.name, dshQuota.profile?.contact].filter(Boolean).join(' · ');
          } else if (dshQuota.errorCode === 'not_signed_in') {
            extraBadges += `<span class="badge badge-warn">${esc(tr('dshNotSignedInBadge'))}</span>`;
          }
        }
        return { installed, extraBadges, metaText };
      },
    },

    triggers: {
      renderTopNotice() {
        const workflowEnabled = uiState.data.config?.routing?.workflowEnabled !== false;
        return !workflowEnabled
          ? `<div class="notice warn">
              <span>${esc(tr('triggersWorkflowDisabledNotice'))}</span>
              <button type="button" class="btn btn-sm" data-goto-tab="routing">${esc(tr('gotoRouting'))}</button>
            </div>`
          : '';
      },
    },

    runs: {
      getRepoSlug(data) {
        return data?.updaterStatus?.repo || data?.config?.updater?.defaultRepo || 'EncoTime/Model_Scheduler';
      },

      renderUpdaterSection() {
        const uCfg = uiState.data.config?.updater || {};
        const uSt = uiState.data.updaterStatus || {};
        const job = uSt.job || { state: 'idle' };
        const install = uSt.install || {};
        const isUpdating = job.state === 'running';
        const isInstalledDone = job.state === 'succeeded' && Boolean(job.restartRequired);
        const isLiveReloaded = job.state === 'succeeded' && Boolean(job.liveReloaded) && !job.restartRequired;
        const installedTargetVer = String(job.targetVersion || '').trim();
        const latestVer = uSt.latestVersion || uSt.lastCheck?.latestVersion || '';
        const hasUpdate = Boolean(uSt.hasUpdate || uSt.state === 'update_available' || uSt.lastCheck?.hasUpdate);
        const hasNewerBeyondInstalled = Boolean(
          hasUpdate && latestVer && installedTargetVer && latestVer !== installedTargetVer,
        );
        const isUpToDate = uSt.state === 'up_to_date' || uSt.lastCheck?.status === 'up_to_date';
        const canAutoUpdate = Boolean(install.canAutoUpdate && install.profile);
        const calloutDismissed =
          uiState.dismissedUpdateCallout ||
          (installedTargetVer && uiState.dismissedUpdateVersion === installedTargetVer);
        const releaseUrl = uSt.releaseUrl || '';
        const npmCmd = uSt.upgradeCommands?.npm || '';
        const statusMsg = uSt.error || uSt.lastCheck?.message || '';
        const profileBadge = install.profile
          ? `<span class="badge badge-muted mono">${esc(tr('updaterProfileBadge', { profile: install.profile, kind: install.kind || 'unknown' }))}</span>`
          : '';
        const statusBadge = isUpdating
          ? `<span class="badge badge-info">${esc(tr('topUpdating'))}</span>`
          : isLiveReloaded
            ? `<span class="badge badge-ok">v${esc(installedTargetVer || latestVer)}</span>`
            : hasNewerBeyondInstalled
              ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: latestVer }))}</span>`
              : isInstalledDone
                ? `<span class="badge badge-ok">${esc(tr('updaterInstalledBadge', { ver: installedTargetVer || latestVer }))}</span>`
                : job.state === 'pending'
                  ? `<span class="badge badge-warn">${esc(tr('updaterPendingBadge'))}</span>`
                  : hasUpdate
                    ? `<span class="badge badge-info">${esc(tr('updaterAvailable', { ver: latestVer }))}</span>`
                    : isUpToDate
                      ? `<span class="badge badge-ok">${esc(tr('updaterUpToDate'))}</span>`
                      : uSt.state === 'failed' || job.state === 'failed' || job.state === 'blocked'
                        ? `<span class="badge badge-warn">${esc(tr('actionFailed'))}</span>`
                        : `<span class="badge badge-muted">v${esc(uiState.data.pluginVersion || fallbackVer)}</span>`;

        const defaultOpen = Boolean(hasUpdate || isUpdating || (isInstalledDone && !calloutDismissed) || job.state === 'failed' || job.state === 'pending' || job.state === 'blocked' || uSt.state === 'failed');

        let jobNoticeHtml = '';
        if (isLiveReloaded) {
          jobNoticeHtml = `<div class="notice notice-ok notice-stack mt-2" role="status">
            <span><strong>${esc(tr('updaterLiveReloadedTitle', { ver: installedTargetVer || latestVer }))}</strong></span>
            <span>${esc(tr('updaterLiveReloadedHint'))}</span>
          </div>`;
        } else if (isInstalledDone && !calloutDismissed) {
          jobNoticeHtml = `<div class="notice notice-ok notice-stack mt-2" role="status">
            <span><strong>${esc(tr('updaterSucceededTitle', { ver: installedTargetVer || latestVer }))}</strong></span>
            <span>${esc(tr('updaterSucceededHint'))}</span>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-dismiss-update-callout')}>${esc(tr('updaterLater'))}</button>
              <button type="button" class="btn btn-sm btn-ghost" ${idAttrs('btn-hard-reload-ui')}>${esc(tr('updaterReloadNow'))}</button>
            </div>
          </div>`;
        } else if (job.state === 'pending') {
          const timeText = typeof job.availableAt === 'number' ? formatLocalTimestamp(job.availableAt) : '';
          jobNoticeHtml = `<div class="notice warn mt-2" role="status"><span>${esc(
            timeText
              ? tr('updaterPendingUntil', { ver: job.targetVersion || latestVer, time: timeText })
              : tr('updaterPendingGeneric', { ver: job.targetVersion || latestVer }),
          )}</span></div>`;
        } else if (job.state === 'blocked') {
          jobNoticeHtml = `<div class="notice ${job.code === 'syncing' ? '' : 'warn '}mt-2" role="${job.code === 'syncing' ? 'status' : 'alert'}"><span>${esc(
            job.code === 'syncing'
              ? tr('updaterBlockedSyncing', { ver: job.targetVersion || latestVer, registry: job.registry || 'registry' })
              : tr('updaterBlockedUnreachable', { registry: job.registry || 'source' }),
          )}</span></div>`;
        } else if (job.state === 'failed') {
          const errText =
            job.code === 'local_checkout'
              ? tr('updaterLocalCheckoutHint')
              : job.code === 'sha_mismatch'
                ? tr('updaterErrShaMismatch')
                : tr('updaterErrInstallFailed');
          jobNoticeHtml = `<div class="notice warn notice-err mt-2" role="alert"><span>${esc(errText)}</span></div>`;
        }

        const localCheckoutHint =
          install.kind === 'link'
            ? `<div class="muted mt-2">${esc(tr('updaterLocalCheckoutHint'))}</div>`
            : '';

        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="${defaultOpen ? '1' : '0'}" ${defaultOpen ? 'open' : ''}>
              <summary>${esc(tr('updaterSummary'))} ${statusBadge} ${profileBadge}</summary>
              <div class="inline-form mt-3">
                <div class="field field-grow-2">
                  <label>${esc(tr('updaterRepoLabel'))}</label>
                  <input type="text" ${idAttrs('updater-repo')} value="${esc(uCfg.repo || '')}" placeholder="${esc(uCfg.defaultRepo || 'EncoTime/Model_Scheduler')}" />
                </div>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-save-updater')}>${esc(tr('save'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-check-update')} ${isUpdating || uiState.updateChecking ? 'disabled' : ''}>${esc(tr('topCheckUpdate'))}</button>
                ${canAutoUpdate && (!isInstalledDone || hasNewerBeyondInstalled) ? `<button type="button" class="btn btn-sm btn-primary" ${idAttrs('btn-apply-update')} ${isUpdating || !hasUpdate || isConfigLockedByActiveRun() ? 'disabled' : ''}>${esc(isUpdating ? tr('topUpdating') : tr('updaterApply'))}</button>` : ''}
                ${releaseUrl ? `<button type="button" class="btn btn-sm" ${idAttrs('btn-open-release')} data-open-release="${esc(releaseUrl)}">GitHub Release</button>` : ''}
                <button type="button" class="btn btn-sm btn-ghost" ${idAttrs('btn-reload-ui')}>${esc(tr('updaterReloadUi'))}</button>
              </div>
              ${jobNoticeHtml}
              ${localCheckoutHint}
              ${job.log ? `<pre class="log-pre mt-2" data-log-pre-id="updater-log">${esc(translateUpdaterLog(job.log))}</pre>` : ''}
              ${npmCmd && !canAutoUpdate ? `<div class="notice notice-stack mt-2">
                <span>${esc(tr('updaterManualFallbackHint'))}</span>
                <div class="cmd-row">
                  <code class="mono cmd-code">${esc(npmCmd)}</code>
                  <button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(npmCmd)}">${esc(tr('copyCommand'))}</button>
                </div>
              </div>` : ''}
              ${statusMsg ? `<div class="muted mt-2">${esc(translateServerMessage(uiState.lang, statusMsg))}</div>` : ''}
            </details>
          </section>`;
      },

      bindUpdaterEvents({ openExternalUrl: openExt }) {
        byId('btn-save-updater')?.addEventListener('click', async (ev) => {
          const startTab = uiState.tab;
          const repo = byId('updater-repo')?.value.trim() || '';
          await runMutation(ev.currentTarget, async (epoch) => {
            const res = await callTool('app_save_updater', { repo });
            if (epoch !== uiState.stateEpoch) return;
            uiState.data.config = res.config;
            uiState.data.updaterStatus = res.updaterStatus;
            showToast(tr('toastUpdaterSaved'));
            renderAfterMutation(startTab);
          });
        });

        byId('btn-check-update')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          if (btn.disabled || uiState.updateChecking) return;
          uiState.updateChecking = true;
          btn.disabled = true;
          if (topUpdateBtn) topUpdateBtn.disabled = true;
          const epoch = uiState.stateEpoch;
          try {
            const res = await callTool('app_check_update', {});
            if (epoch === uiState.stateEpoch) {
              uiState.data.updaterStatus = res.updaterStatus;
              const hasUpd = Boolean(res.updaterStatus?.hasUpdate || res.updaterStatus?.state === 'update_available');
              showToast(hasUpd ? tr('updaterAvailable', { ver: res.updaterStatus.latestVersion }) : (res.updaterStatus?.error || tr('updaterUpToDate')));
              if (uiState.dragging) {
                uiState.pendingRenderAfterDrag = true;
                syncHeaderHealth();
              } else if (uiState.inFlightMutations > 0 || uiState.editingSlot || isEditingFormInput()) {
                uiState.pendingRenderAfterEdit = true;
                syncHeaderHealth();
              } else {
                render({ preserveView: true });
              }
            }
          } catch (e) {
            if (epoch === uiState.stateEpoch) showToast(e?.message || tr('actionFailed'));
          } finally {
            uiState.updateChecking = false;
            const isRunning = uiState.data?.updaterStatus?.job?.state === 'running';
            if (btn.isConnected) btn.disabled = isRunning;
            const liveCheckBtn = byId('btn-check-update');
            if (liveCheckBtn && liveCheckBtn !== btn) liveCheckBtn.disabled = isRunning;
            if (topUpdateBtn) topUpdateBtn.disabled = false;
          }
        });

        byId('btn-apply-update')?.addEventListener('click', async (ev) => {
          const startTab = uiState.tab;
          uiState.dismissedUpdateCallout = false;
          uiState.dismissedUpdateVersion = '';
          writeDismissedUpdateVersion('');
          await runMutation(
            ev.currentTarget,
            async (epoch) => {
              const res = await callTool('app_apply_update', {});
              if (epoch !== uiState.stateEpoch) return;
              uiState.data.updaterStatus = res.updaterStatus;
              showApplyUpdateToast(res.updaterStatus?.job);
              ensureUpdatePolling();
              syncHeaderHealth();
              renderAfterMutation(startTab);
            },
            { configLockedAction: true },
          );
        });

        byId('btn-hard-reload-ui')?.addEventListener('click', () => {
          const ver = String(uiState.data?.updaterStatus?.job?.targetVersion || '').trim();
          uiState.dismissedUpdateCallout = true;
          if (ver) {
            uiState.dismissedUpdateVersion = ver;
            writeDismissedUpdateVersion(ver);
          }
          window.location.reload();
        });

        byId('btn-dismiss-update-callout')?.addEventListener('click', () => {
          const ver = String(uiState.data?.updaterStatus?.job?.targetVersion || '').trim();
          uiState.dismissedUpdateCallout = true;
          if (ver) {
            uiState.dismissedUpdateVersion = ver;
            writeDismissedUpdateVersion(ver);
          }
          render({ preserveView: true });
        });

        byId('btn-reload-ui')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          try {
            const needsReopen = Boolean(uiState.data?.updaterStatus?.job?.restartRequired);
            const res = await refreshStateAfterUpdate();
            if (res?.stale) return;
            if (res && res.ok === false) {
              showToast(res.error || tr('actionFailed'));
            } else {
              showToast(needsReopen ? tr('toastUpdateReopenPanel') : tr('toastStateRefreshed'));
            }
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        });

        byId('btn-open-release')?.addEventListener('click', (ev) => {
          const url = ev.currentTarget.dataset.openRelease || '';
          if (url) return openExt(url);
        });
      },
    },

    syncTopUpdateButton(btn, state, tFn) {
      btn.hidden = false;
      const uSt = state.data.updaterStatus || {};
      const job = uSt.job || {};
      const hasUpdate = Boolean(uSt.hasUpdate || uSt.state === 'update_available' || uSt.lastCheck?.hasUpdate);
      const latestVer = uSt.latestVersion || uSt.lastCheck?.latestVersion || '';
      if (job.state === 'running') {
        btn.textContent = tFn('topUpdating');
        btn.title = '';
        btn.className = 'btn btn-primary btn-sm';
      } else if (hasUpdate && latestVer && job.state !== 'succeeded') {
        btn.textContent = tFn('topUpdateTo');
        btn.title = `v${latestVer}`;
        btn.className = 'btn btn-primary btn-sm';
      } else {
        btn.textContent = tFn('topCheckUpdate');
        btn.title = '';
        btn.className = 'btn btn-ghost btn-sm';
      }
    },

    async onUpdaterPollDone(updaterStatus, { refreshStateAfterUpdate: refreshFn, showToast: toastFn, tr: tFn }) {
      const st = updaterStatus?.job?.state;
      if (st === 'succeeded' && updaterStatus.job?.liveReloaded && !updaterStatus.job?.restartRequired) {
        toastFn(tFn('updaterLiveReloadedTitle', { ver: updaterStatus.job.targetVersion || '' }));
        void refreshFn();
      } else if (st === 'succeeded' && updaterStatus.job?.restartRequired) {
        toastFn(tFn('updaterSucceededTitle', { ver: updaterStatus.job.targetVersion || '' }));
      } else if (st === 'pending') {
        toastFn(tFn('updaterPendingBadge'));
      } else if (st === 'blocked') {
        toastFn(
          updaterStatus.job?.code === 'syncing'
            ? tFn('updaterBlockedSyncing', { ver: updaterStatus.job.targetVersion || '', registry: updaterStatus.job.registry || '' })
            : tFn('updaterBlockedUnreachable', { registry: updaterStatus.job?.registry || '' }),
        );
      } else if (st === 'failed') {
        toastFn(tFn('updaterErrInstallFailed'));
      }
    },

    updatePollMaxErrors: 12,
    async onUpdaterPollError(_err, errorCount, { callTool: ct, uiState: state, refreshStateAfterUpdate: refreshFn, showToast: toastFn, tr: tFn, clearTimer }) {
      // Tolerate brief RPC reconnect windows while pluginManager + HMR hot-reloads the Host plugin
      if (errorCount >= 2 && errorCount < 12) {
        const probe = await ct('app_get_state', { refreshClis: false, includeStatic: false }).catch(() => null);
        if (probe?.pluginVersion && state.data?.pluginVersion && probe.pluginVersion !== state.data.pluginVersion) {
          clearTimer();
          await refreshFn();
          toastFn(tFn('updaterLiveReloadedTitle', { ver: probe.pluginVersion }));
          return true;
        }
      }
      return false;
    },
  };
}
