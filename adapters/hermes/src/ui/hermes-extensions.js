/**
 * Hermes Agent platform profile and UI extensions for the shared 9-tab console.
 *
 * Strictly complies with Hermes Plugin Catalog Rule 3: no in-app update checking
 * or self-updating code. Displays the official `hermes plugins update` command.
 */

export const FALLBACK_VERSION = '3.4.0';

export const HERMES_PLATFORM_PROFILE = Object.freeze({
  id: 'hermes',
  builtinProviderId: '',
  cliDisplayOrder: ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'],
  dismissedUpdateStorageKey: 'ms_hermes_dismissed_update_ver',
  fallbackVersion: FALLBACK_VERSION,
  renderShell: true,
  rootClasses: ['ms-root', 'ms-hermes-root'],
  langTarget: 'document',
});

function findAgySubscriptionProvider(providers) {
  return (
    Object.values(providers || {}).find(
      (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
    ) || null
  );
}

export function createHermesExtensions(api) {
  const {
    uiState,
    tr,
    esc,
    topUpdateBtn,
    FALLBACK_VERSION: fallbackVer,
  } = api;

  return {
    routing: {
      isAgyQuotaVisible(data) {
        const agyProv = findAgySubscriptionProvider(data?.config?.providers);
        if (agyProv) return agyProv.enabled !== false;
        return Boolean(data?.clis?.agy?.installed);
      },
    },

    keys: {
      getSubscriptionProviders(config) {
        return Object.values(config?.providers || {}).filter(
          (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli !== 'opencode',
        );
      },
      getSubscriptionsTabLabel(subProviders) {
        return subProviders.length > 1 ? tr('subChannelsMultiTab') : tr('subChannelsTab');
      },
    },

    runs: {
      getRepoSlug(data) {
        return data?.updaterStatus?.effectiveRepo || 'EncoTime/Model_Scheduler';
      },

      renderUpdaterSection() {
        const uSt = uiState.data.updaterStatus || {};
        const updateCmd = uSt.updateCommand || 'hermes plugins update model-scheduler';
        const ver = uiState.data.pluginVersion || fallbackVer;
        return `
          <section class="card">
            <details data-details-id="updater-panel" data-default-open="0">
              <summary>${esc(tr('updaterSummary'))} <span class="badge badge-muted">v${esc(ver)}</span></summary>
              <div class="notice mt-3 ms-hermes-update-cmd">
                <span>${esc(tr('updaterManualHint'))}</span>
                <code class="mono cmd-code">${esc(updateCmd)}</code>
              </div>
            </details>
          </section>`;
      },

      bindUpdaterEvents() {
        // Updates are managed exclusively by `hermes plugins update model-scheduler`.
      },
    },

    syncTopUpdateButton(btn) {
      if (btn) btn.hidden = true;
    },

    async onTopUpdateClick({ openUpdaterEntry }) {
      if (typeof openUpdaterEntry === 'function') {
        openUpdaterEntry();
      }
      if (topUpdateBtn) topUpdateBtn.hidden = true;
    },
  };
}
