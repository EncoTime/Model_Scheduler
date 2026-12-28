/**
 * Antigravity (AGY) store instantiation wrapping the shared `#core/store.mjs` engine.
 */

import { createStoreModule } from '#core/store.mjs';
import { resolveOrchestratorYieldForMode } from '#agy/triggers.mjs';
import { AGY_STORE_PROFILE } from '#agy/store-profile.mjs';

const mod = createStoreModule(AGY_STORE_PROFILE);

export { resolveOrchestratorYieldForMode };

export const {
  BACKUP_FORMAT,
  CONFIG_SCHEMA_VERSION,
  KEY_OUTCOME_WINDOW_MS,
  MAX_KEY_OUTCOME_EVENTS,
  VALID_HOST_SURFACES,
  resolveHostDataSurface,
  createDefaultConfig,
  deepMergeConfig,
  SchedulerStore,
  computeKeyOutcomeCounts,
  countEligibleStageModels,
  resolveSlotCooldownModelKey,
  normalizePlanMode,
  normalizeImplementMode,
  normalizeMaxParallel,
  normalizeColabDriveDirectUpload,
  normalizeColabFallbackChain,
  findColabPresetKeywordConflict,
  normalizeColabPresets,
  normalizeColabMonitor,
  getEffectiveBaseUrl,
  parseSafeHttpUrl,
  OFFICIAL_BASE_URLS,
  DEFAULT_COLAB_DRIVE_FOLDER_NAME,
  COLAB_PRESETS_EXPORT_FORMAT,
  MAX_COLAB_FALLBACK_TIERS,
  VALID_COLAB_ACCELERATORS,
  COLAB_HIGH_MEM_SET,
  VALID_COLAB_LIFECYCLES,
  VALID_COLAB_OUTPUT_MODES,
  VALID_SLOT_EFFORTS,
  VALID_PLAN_MODES,
  VALID_IMPLEMENT_MODES,
  MIN_MAX_PARALLEL,
  MAX_MAX_PARALLEL,
  DEFAULT_FALLBACK_LANGUAGE,
  HOST_LANGUAGE_PREF,
  SUPPORTED_LANGUAGES,
  VALID_UI_LANGUAGE_PREFS,
  parseLocaleTag,
  resolveUiLanguageFromLocale,
} = mod;
