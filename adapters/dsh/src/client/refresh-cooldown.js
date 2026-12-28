/**
 * Pure UI helpers for refresh-button cooldown timing and markup.
 * Zero DOM or external dependencies so the module can be unit-tested directly in Node.
 */

export const REFRESH_COOLDOWN_MS = 10_000;
export const REFRESH_COOLDOWN_TICK_MS = 200;
export const COOLDOWN_RING_RADIUS = 8;
export const COOLDOWN_RING_CIRCUMFERENCE = Number((2 * Math.PI * COOLDOWN_RING_RADIUS).toFixed(4));

export function getCooldownRemainingMs(untilMs, now = Date.now()) {
  const until = Number(untilMs);
  const current = Number(now);
  if (!Number.isFinite(until) || !Number.isFinite(current)) return 0;
  return Math.max(0, until - current);
}

export function getCooldownRingState(remainingMs, totalMs = REFRESH_COOLDOWN_MS) {
  const safeTotal = Number.isFinite(Number(totalMs)) && Number(totalMs) > 0 ? Number(totalMs) : REFRESH_COOLDOWN_MS;
  const safeRem = Number.isFinite(Number(remainingMs)) && Number(remainingMs) > 0 ? Number(remainingMs) : 0;
  const ratio = Math.max(0, Math.min(1, safeRem / safeTotal));
  const seconds =
    safeRem > 0
      ? Math.max(1, Math.min(Math.ceil(safeTotal / 1000), Math.ceil(safeRem / 1000)))
      : 0;
  const dashOffset = Number(((1 - ratio) * COOLDOWN_RING_CIRCUMFERENCE).toFixed(2));
  return {
    active: safeRem > 0,
    remainingMs: safeRem,
    ratio,
    seconds,
    circumference: COOLDOWN_RING_CIRCUMFERENCE,
    dashOffset,
  };
}

export function renderRefreshIconSvg({ spinning = false } = {}) {
  const cls = `refresh-icon${spinning ? ' is-spinning' : ''}`;
  return (
    `<svg class="${cls}" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">` +
    `<path d="M13.3 8a5.3 5.3 0 1 1-1.55-3.75" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="M13.3 2.8v2.9h-2.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`
  );
}

export function renderCooldownRingSvgFromState(state) {
  return (
    `<svg class="cooldown-ring" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">` +
    `<circle class="cooldown-ring-bg" cx="10" cy="10" r="8" />` +
    `<circle class="cooldown-ring-fg" cx="10" cy="10" r="8" transform="rotate(-90 10 10)" stroke-dasharray="${state.circumference}" stroke-dashoffset="${state.dashOffset}" />` +
    `<text class="cooldown-ring-num" x="10" y="10" text-anchor="middle" dominant-baseline="central">${state.seconds}</text>` +
    `</svg>`
  );
}

export function renderCooldownRingSvg(remainingMs, totalMs = REFRESH_COOLDOWN_MS) {
  return renderCooldownRingSvgFromState(getCooldownRingState(remainingMs, totalMs));
}

export function computeRefreshButtonView({
  loading,
  unavailable,
  remainingMs,
  idleLabel,
  loadingLabel,
  totalMs = REFRESH_COOLDOWN_MS,
  includeIconHtml = true,
}) {
  if (loading === true) {
    return {
      kind: 'loading',
      disabled: true,
      cooling: false,
      ariaDisabled: false,
      ...(includeIconHtml ? { iconHtml: renderRefreshIconSvg({ spinning: true }) } : {}),
      label: loadingLabel,
    };
  }
  if (unavailable === true) {
    return {
      kind: 'unavailable',
      disabled: true,
      cooling: false,
      ariaDisabled: false,
      ...(includeIconHtml ? { iconHtml: renderRefreshIconSvg({ spinning: false }) } : {}),
      label: idleLabel,
    };
  }
  const safeRemainingMs = Number.isFinite(Number(remainingMs)) ? Number(remainingMs) : 0;
  if (safeRemainingMs > 0) {
    const ring = getCooldownRingState(safeRemainingMs, totalMs);
    return {
      kind: 'cooling',
      disabled: false,
      cooling: true,
      ariaDisabled: true,
      circumference: ring.circumference,
      dashOffset: ring.dashOffset,
      seconds: ring.seconds,
      ...(includeIconHtml ? { iconHtml: renderCooldownRingSvgFromState(ring) } : {}),
      label: idleLabel,
    };
  }
  return {
    kind: 'idle',
    disabled: false,
    cooling: false,
    ariaDisabled: false,
    ...(includeIconHtml ? { iconHtml: renderRefreshIconSvg({ spinning: false }) } : {}),
    label: idleLabel,
  };
}
