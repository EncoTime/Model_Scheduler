/**
 * Pure rule-driven layout solver for the "API Provider Balances" grid.
 * Each tile shows only the provider balance, so tiles are compact and the grid
 * fills rows left-to-right up to `maxCols` (4) per row. With fewer items than
 * fit, every item sits on a single row (horizontal-first). Column count shrinks
 * strictly from container width — zero hardcoded viewport pixel breakpoints.
 */

export const PROVIDER_QUOTA_LAYOUT_RULES = Object.freeze({
  minCardWidth: 184,
  maxCols: 4,
  comfortableGap: 10,
  compactGap: 8,
  comfortableMaxRows: 2,
});

export function computeProviderQuotaLayout({
  containerWidth,
  itemCount,
  rules = PROVIDER_QUOTA_LAYOUT_RULES,
} = {}) {
  const count = Math.max(0, Math.floor(Number(itemCount) || 0));
  if (count === 0) {
    return { cols: 1, fitCols: 1, rows: 0, density: 'comfortable' };
  }

  const width = Number(containerWidth);
  if (!Number.isFinite(width) || width <= 0) {
    return { cols: null, fitCols: null, rows: null, density: 'comfortable' };
  }

  const minCardWidth = Math.max(120, Number(rules?.minCardWidth) || PROVIDER_QUOTA_LAYOUT_RULES.minCardWidth);
  const maxCols = Math.max(1, Math.floor(Number(rules?.maxCols) || PROVIDER_QUOTA_LAYOUT_RULES.maxCols));
  const comfortableGap = Math.max(0, Number(rules?.comfortableGap ?? PROVIDER_QUOTA_LAYOUT_RULES.comfortableGap));
  const compactGap = Math.max(0, Number(rules?.compactGap ?? PROVIDER_QUOTA_LAYOUT_RULES.compactGap));
  const comfortableMaxRows = Math.max(
    1,
    Math.floor(Number(rules?.comfortableMaxRows) || PROVIDER_QUOTA_LAYOUT_RULES.comfortableMaxRows),
  );

  const calcFitCols = (gap) =>
    Math.max(1, Math.min(maxCols, Math.floor((width + gap) / (minCardWidth + gap))));

  let fitCols = calcFitCols(comfortableGap);
  if (Math.ceil(count / fitCols) > comfortableMaxRows) {
    fitCols = calcFitCols(compactGap);
  }

  // Horizontal-first: fewer items than fit => one row; otherwise fill full rows of fitCols.
  const cols = Math.min(count, fitCols);
  const rows = Math.ceil(count / cols);
  const density = rows > comfortableMaxRows ? 'compact' : 'comfortable';

  return { cols, fitCols, rows, density };
}
