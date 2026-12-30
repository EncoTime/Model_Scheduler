/**
 * Pure rule-driven layout solver for the "API Provider Balances" grid.
 * Derives column counts, orphan-row balancing, density tier, and tag folding
 * strictly from container width, item count, and physical readability invariants
 * — zero hardcoded viewport pixel breakpoints or arbitrary item-count cutoffs.
 */

export const PROVIDER_QUOTA_LAYOUT_RULES = Object.freeze({
  minCardWidth: 228,
  maxCols: 5,
  comfortableGap: 10,
  compactGap: 8,
  comfortableMaxRows: 2,
  balanceMaxRows: 3,
  compactMaxVisibleTags: 2,
});

export function computeProviderQuotaLayout({
  containerWidth,
  itemCount,
  rules = PROVIDER_QUOTA_LAYOUT_RULES,
} = {}) {
  const count = Math.max(0, Math.floor(Number(itemCount) || 0));
  if (count === 0) {
    return { cols: 1, fitCols: 1, rows: 0, density: 'comfortable', capTags: false };
  }

  const width = Number(containerWidth);
  if (!Number.isFinite(width) || width <= 0) {
    return { cols: null, fitCols: null, rows: null, density: 'comfortable', capTags: false };
  }

  const minCardWidth = Math.max(120, Number(rules?.minCardWidth) || PROVIDER_QUOTA_LAYOUT_RULES.minCardWidth);
  const maxCols = Math.max(1, Math.floor(Number(rules?.maxCols) || PROVIDER_QUOTA_LAYOUT_RULES.maxCols));
  const comfortableGap = Math.max(0, Number(rules?.comfortableGap ?? PROVIDER_QUOTA_LAYOUT_RULES.comfortableGap));
  const compactGap = Math.max(0, Number(rules?.compactGap ?? PROVIDER_QUOTA_LAYOUT_RULES.compactGap));
  const comfortableMaxRows = Math.max(
    1,
    Math.floor(Number(rules?.comfortableMaxRows) || PROVIDER_QUOTA_LAYOUT_RULES.comfortableMaxRows),
  );
  const balanceMaxRows = Math.max(
    comfortableMaxRows,
    Math.floor(Number(rules?.balanceMaxRows) || PROVIDER_QUOTA_LAYOUT_RULES.balanceMaxRows),
  );

  const calcFitCols = (gap) =>
    Math.max(1, Math.min(maxCols, Math.floor((width + gap) / (minCardWidth + gap))));

  let fitCols = calcFitCols(comfortableGap);
  let natRows = Math.ceil(count / fitCols);

  if (natRows > comfortableMaxRows) {
    fitCols = calcFitCols(compactGap);
    natRows = Math.ceil(count / fitCols);
  }

  let cols;
  if (count <= fitCols) {
    cols = count;
  } else if (natRows <= balanceMaxRows) {
    cols = Math.ceil(count / natRows);
  } else {
    cols = fitCols;
  }

  const rows = Math.ceil(count / cols);
  const density = rows > comfortableMaxRows ? 'compact' : 'comfortable';
  const capTags = density === 'compact';

  return { cols, fitCols, rows, density, capTags };
}
