/**
 * Shared dual-switch main-chat routing UI mixin for non-AGY consoles
 * (DSH, OpenCode, Pi). Strictly excluded from `packages/ui/` and `adapters/agy/`.
 */

import { isDirectModelActive } from './routing-extension.mjs';

export function createDirectRoutingUiMixin(
  api,
  {
    platformId = '',
    builtinCli = '',
    allowBuiltinInDirect = false,
    renderDirectBanner = null,
    bindDirectBannerEvents = null,
  } = {},
) {
  const {
    byId,
    domId,
    idAttrs,
    uiState,
    tr,
    esc,
    render,
    renderInfoTip,
    isConfigLockedByActiveRun,
    getConfiguredPackyGroupsUi,
    isPackyGroupRestrictedUi,
    isPackyRestrictedGroupUi,
    isUnifiedPackyProviderUi,
  } = api;
  const safeDomId = typeof domId === 'function' ? domId : (id) => String(id || '');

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

  const isBuiltinDirectAllowed = (provider) =>
    Boolean(allowBuiltinInDirect && builtinCli && provider?.cli === builtinCli);

  const isRestrictedDirectPackyGroup = (groupId) => {
    const g = String(groupId ?? '').trim().toLowerCase();
    if (!g) return false;
    if (typeof isPackyGroupRestrictedUi === 'function') return Boolean(isPackyGroupRestrictedUi(g));
    return g === 'cc' || g === 'codex' || g === 'codex-sale';
  };

  return {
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
        const isOpencode = provider.cli === 'opencode';
        const isAllowedBuiltin = isBuiltinDirectAllowed(provider);
        if (!isOpencode && !isAllowedBuiltin) {
          const label = tFn('directAgyUnsupportedBadge');
          return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
        }
        if (isOpencode) {
          const ocKeys =
            data.keys && Object.hasOwn(data.keys, slot.providerId) && Array.isArray(data.keys[slot.providerId])
              ? data.keys[slot.providerId].filter((k) => k && typeof k === 'object')
              : [];
          if (!ocKeys.some((k) => isKeyUsableUi(k))) {
            const label = ocKeys.length === 0 ? tFn('noKeyConfigured') : tFn('noUsableKey');
            return {
              state: 'err',
              title: label,
              html: `<span class="badge ${ocKeys.length === 0 ? 'badge-warn' : 'badge-err'}">${eFn(label)}</span>`,
            };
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
        ? slotGroup || (typeof getPackyGroupUi === 'function' ? String(getPackyGroupUi(provider) || '').trim().toLowerCase() : '')
        : '';
      if (isUnifiedPacky && !effGroup) {
        const label = tFn('packyGroupSelectPlaceholder');
        return { state: 'err', title: label, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }
      if (isPacky && effGroup && typeof isPackyGroupRestrictedUi === 'function' && isPackyGroupRestrictedUi(effGroup)) {
        const reqCli = typeof getPackyGroupRequiredCliUi === 'function' ? getPackyGroupRequiredCliUi(effGroup) : '';
        const label = tFn('packyStrictCliBadge');
        const tip = reqCli
          ? tFn('packyStrictCliNotice', {
              group: effGroup,
              cli: typeof cliDisplayName === 'function' ? cliDisplayName(reqCli) : reqCli,
            })
          : label;
        return { state: 'err', title: tip, html: `<span class="badge badge-warn">${eFn(label)}</span>` };
      }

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
        const disjointNonRestrictedRe =
          /^(?:deepseek|glm|zai|minimax|qwen|kimi|moonshot|grok|gemini|hunyuan|mimo|baichuan|yi-|llama|mistral|command-)/iu;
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
            if (
              typeof isPackyGroupRestrictedUi === 'function' &&
              autoGroups.some((ag) => isPackyGroupRestrictedUi(ag))
            ) {
              return false;
            }
          }
          if (typeof isPackyGroupRestrictedUi === 'function') {
            const otherRestricted = [...new Set([...kGroups, ...autoGroups])].filter(
              (g) => g && g !== kg && isPackyGroupRestrictedUi(g),
            );
            for (const rg of otherRestricted) {
              const gMeta = catMap.get(rg);
              const rgModels =
                Array.isArray(gMeta?.models) && gMeta.models.length > 0
                  ? new Set(gMeta.models.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
                  : null;
              const reqCli =
                typeof getPackyGroupRequiredCliUi === 'function' ? getPackyGroupRequiredCliUi(rg) || '' : '';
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
      isStagePromptsVisible(data) {
        return data?.config?.routing?.workflowEnabled !== false;
      },
      getActiveStages() {
        return ['plan', 'implement', 'direct'];
      },
      filterAddSlotProviders(stage, providers) {
        if (stage !== 'direct') return providers;
        return providers.filter((p) => {
          if (!p || typeof p !== 'object' || p.cli === 'agy') return false;
          if (p.kind === 'subscription' && p.cli !== 'opencode' && !isBuiltinDirectAllowed(p)) return false;
          const tpl = String(p.templateId || '').trim().toLowerCase();
          if (tpl === 'packycode-codex' || tpl === 'packycode-claude') return false;
          if (typeof isPackyRestrictedGroupUi === 'function' && isPackyRestrictedGroupUi(p)) return false;
          if (
            typeof isUnifiedPackyProviderUi === 'function' &&
            isUnifiedPackyProviderUi(p) &&
            typeof getConfiguredPackyGroupsUi === 'function'
          ) {
            const configured = getConfiguredPackyGroupsUi(p.id);
            if (
              Array.isArray(configured) &&
              configured.length > 0 &&
              !configured.some((g) => !isRestrictedDirectPackyGroup(g))
            ) {
              return false;
            }
          }
          return true;
        });
      },
      filterSlotPackyGroups(stage, groups) {
        const list = Array.isArray(groups) ? groups : [];
        if (stage !== 'direct') return list;
        return list.filter((g) => !isRestrictedDirectPackyGroup(g));
      },
      renderSerialStageBadge() {
        return '';
      },
      getSerialStageHint(stage, tFn) {
        return stage === 'direct' ? tFn('directQueueHint') : '';
      },

      renderBeforeQueues() {
        return '';
      },

      renderQueues(_extCtx, renderStageQueue) {
        const config = uiState.data.config || {};
        const configLocked = isConfigLockedByActiveRun();
        const workflowEnabled = config.routing?.workflowEnabled !== false;
        const directModelEnabled = isDirectModelActive(config);
        const disabledAttr = uiState.routingSaving || configLocked ? ' disabled' : '';
        const tipPrefix = platformId ? `${platformId}-` : '';
        const directList = Array.isArray(config.routing?.direct) ? config.routing.direct : [];
        const enabledDirectCount = directList.filter((s) => s && typeof s === 'object' && s.enabled !== false).length;
        const directCollapsed = Boolean(uiState.directQueueCollapsed);
        const directBodyOpen = directModelEnabled && !directCollapsed;
        const bannerHtml =
          directBodyOpen && typeof renderDirectBanner === 'function' ? renderDirectBanner() || '' : '';

        const directSectionHtml = `
          <section class="card routing-section-card routing-direct-card${directModelEnabled ? '' : ' is-off'}${directModelEnabled && directCollapsed ? ' is-collapsed' : ''}" ${idAttrs('direct-section-card')}>
            <div class="routing-section-head">
              <div class="routing-section-title-group">
                ${
                  directModelEnabled
                    ? `<button type="button" class="routing-collapse-btn" ${idAttrs('btn-direct-fold-toggle')} aria-expanded="${directBodyOpen ? 'true' : 'false'}" aria-controls="${safeDomId('direct-section-body')}">
                         <span class="routing-collapse-chevron" aria-hidden="true">${directBodyOpen ? '▾' : '▸'}</span>
                         <span class="card-title">${esc(tr('directQueueFoldLabel', { count: enabledDirectCount }))}</span>
                       </button>`
                    : `<h2 class="card-title">${esc(tr('stageDirect'))}</h2>`
                }
                ${renderInfoTip({
                  id: `${tipPrefix}direct-model-mode`,
                  title: tr('stageDirect'),
                  text: tr(directModelEnabled ? 'directQueueHint' : 'directModelToggleDescOff'),
                })}
              </div>
              <div class="routing-section-controls">
                <span class="badge ${directModelEnabled ? 'badge-info' : 'badge-muted'}">${esc(tr(directModelEnabled ? 'directModelBadgeOn' : 'directModelBadgeOff'))}</span>
                <label class="brew-switch-wrap">
                  <input ${idAttrs('toggle-direct-model-enabled')} type="checkbox" switch role="switch" aria-label="${esc(tr('directModelToggleTitle'))}" ${directModelEnabled ? 'checked' : ''}${disabledAttr} />
                </label>
              </div>
            </div>
            ${
              directBodyOpen
                ? `<div class="routing-section-body" ${idAttrs('direct-section-body')}>
                     ${bannerHtml}
                     ${renderStageQueue('direct', tr('stageDirect'), { bare: true })}
                   </div>`
                : ''
            }
          </section>`;

        const workflowSectionHtml = `
          <section class="card routing-section-card routing-workflow-card${workflowEnabled ? '' : ' is-off'}" ${idAttrs('workflow-mode-card')}>
            <div class="routing-section-head">
              <div class="routing-section-title-group">
                <h2 class="card-title">${esc(tr('workflowToggleTitle'))}</h2>
                ${renderInfoTip({
                  id: `${tipPrefix}workflow-mode`,
                  title: tr('workflowToggleTitle'),
                  text: tr(workflowEnabled ? 'workflowToggleDescOn' : 'workflowToggleDescOff'),
                })}
              </div>
              <div class="routing-section-controls">
                <span class="badge ${workflowEnabled ? 'badge-ok' : 'badge-muted'}">${esc(tr(workflowEnabled ? 'workflowBadgeOn' : 'workflowBadgeOff'))}</span>
                <label class="brew-switch-wrap">
                  <input ${idAttrs('toggle-workflow-enabled')} type="checkbox" switch role="switch" aria-label="${esc(tr('workflowToggleTitle'))}" ${workflowEnabled ? 'checked' : ''}${disabledAttr} />
                </label>
              </div>
            </div>
            ${
              workflowEnabled
                ? `<div class="routing-section-body">
                     <div class="grid-2 routing-subgrid">
                       ${renderStageQueue('plan', tr('stagePlan'), { pane: true })}
                       ${renderStageQueue('implement', tr('stageImplement'), { pane: true })}
                     </div>
                   </div>`
                : ''
            }
          </section>`;

        const bothDisabledNotice =
          !workflowEnabled && !directModelEnabled
            ? `<div class="notice"><span>${esc(tr('routingBothDisabledNotice'))}</span></div>`
            : '';

        return `${directSectionHtml}${workflowSectionHtml}${bothDisabledNotice}`;
      },

      bindEvents(extCtx, helpers) {
        const { saveRoutingLocked } = helpers;
        byId('btn-direct-fold-toggle')?.addEventListener('click', () => {
          uiState.directQueueCollapsed = !uiState.directQueueCollapsed;
          render?.({ preserveView: true });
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

        byId('toggle-direct-model-enabled')?.addEventListener('change', async (ev) => {
          const toggleEl = ev.currentTarget;
          const nextEnabled = Boolean(toggleEl.checked);
          if (nextEnabled) uiState.directQueueCollapsed = false;
          const ok = await saveRoutingLocked(
            { routing: { directModelEnabled: nextEnabled } },
            nextEnabled ? 'toastDirectModelEnabled' : 'toastDirectModelDisabled',
            toggleEl,
          );
          if (!ok && toggleEl.isConnected) {
            toggleEl.checked = !nextEnabled;
          }
        });

        if (typeof bindDirectBannerEvents === 'function') {
          bindDirectBannerEvents(extCtx, helpers);
        }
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

    stats: {
      supportsSourceFilter: true,
      getAvailableScopes(config, statsData) {
        const workflowEnabled = config?.routing?.workflowEnabled !== false;
        const directModelEnabled = isDirectModelActive(config);
        const sb = statsData?.stageBreakdown || {};
        const hasWorkflowHistory =
          (Number(sb.plan?.count) || 0) + (Number(sb.implement?.count) || 0) > 0;
        const hasChatHistory = (Number(sb.chat?.count) || 0) > 0;
        const showWorkflow = workflowEnabled || hasWorkflowHistory;
        const showChat = directModelEnabled || hasChatHistory;
        const scopes = [];
        if (showWorkflow && showChat) {
          scopes.push('all', 'plan', 'implement', 'chat');
        } else if (showWorkflow) {
          scopes.push('all', 'plan', 'implement');
        } else if (showChat) {
          scopes.push('chat');
        } else {
          scopes.push('all');
        }
        return {
          scopes,
          bothDisabled: !workflowEnabled && !directModelEnabled,
          workflowEnabled,
          directModelEnabled,
        };
      },
      renderEmptyStateNotice(config, _statsData, summary) {
        const workflowEnabled = config?.routing?.workflowEnabled !== false;
        const directModelEnabled = isDirectModelActive(config);
        if (workflowEnabled || directModelEnabled || (Number(summary?.eventCount) || 0) > 0) return '';
        return `<div class="notice warn stats-compliance-tip">
          <span>${esc(tr('routingBothDisabledNotice'))}</span>
          <button type="button" class="btn btn-sm" data-goto-tab="routing">${esc(tr('gotoRouting'))}</button>
        </div>`;
      },
    },
  };
}
