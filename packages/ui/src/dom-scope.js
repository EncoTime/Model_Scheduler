/**
 * Multi-instance safe DOM ID scoping helpers shared by all console tabs and controllers.
 */

let scopeSeq = 0;

export function createDomScope(rootEl, { scoped = true } = {}) {
  const uidPrefix = scoped ? `ms-${++scopeSeq}-` : '';
  const domId = (name) => `${uidPrefix}${name}`;
  const idAttrs = (name) => `id="${uidPrefix}${name}" data-id="${name}"`;
  const escapeDataId = (name) => String(name ?? '').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
  const byId = (name) =>
    rootEl?.querySelector?.(`[data-id="${escapeDataId(name)}"]`) ||
    (!scoped && typeof document !== 'undefined' ? document.getElementById(name) : null);
  const qs = (sel) => rootEl?.querySelector?.(sel) || null;
  const qsa = (sel) => rootEl?.querySelectorAll?.(sel) || [];
  return { uidPrefix, domId, idAttrs, byId, qs, qsa };
}
