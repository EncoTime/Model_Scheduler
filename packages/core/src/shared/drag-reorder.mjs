/**
 * Pure geometry helpers for responsive, symmetric drag-and-drop reordering.
 *
 * Uses the dragged ghost card's leading edge overlap (~25% of the neighbor,
 * capped at 40px vertically / 72px horizontally / 28px across grid rows) instead
 * of raw pointer midpoints so wide cards with left-aligned drag handles no
 * longer suffer from a 1.5-card dead zone when dragged left-to-right.
 */

const IDLE_RESULT = (fromIdx) => ({
  insertIdx: fromIdx,
  indicatorIdx: -1,
  indicatorSide: null,
});

function rectSpan(rect, startKey, endKey, sizeKey) {
  const explicit = Number(rect?.[sizeKey]);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const start = Number(rect?.[startKey]);
  const end = Number(rect?.[endKey]);
  if (Number.isFinite(start) && Number.isFinite(end)) return Math.max(1, end - start);
  return 1;
}

export function computeVerticalDropIndex(rects, fromIdx, ghostTop, ghostHeight) {
  if (
    !Array.isArray(rects) ||
    rects.length <= 1 ||
    !Number.isInteger(fromIdx) ||
    fromIdx < 0 ||
    fromIdx >= rects.length
  ) {
    return IDLE_RESULT(fromIdx);
  }

  const source = rects[fromIdx];
  const sourceTop = Number(source?.top) || 0;
  const sourceHeight = rectSpan(source, 'top', 'bottom', 'height');
  const sourceMidY = sourceTop + sourceHeight / 2;

  const hGhost = Math.max(1, Number(ghostHeight) || sourceHeight);
  const gTop = Number(ghostTop) || 0;
  const ghostBottom = gTop + hGhost;
  const ghostMidY = gTop + hGhost / 2;

  if (ghostMidY > sourceMidY) {
    let targetIdx = fromIdx;
    for (let i = fromIdx + 1; i < rects.length; i++) {
      const r = rects[i];
      const h = rectSpan(r, 'top', 'bottom', 'height');
      const thresh = Math.min(h * 0.25, 40);
      if (ghostBottom >= (Number(r?.top) || 0) + thresh) {
        targetIdx = i;
      }
    }
    if (targetIdx > fromIdx) {
      return { insertIdx: targetIdx, indicatorIdx: targetIdx, indicatorSide: 'after' };
    }
  } else if (ghostMidY < sourceMidY) {
    let targetIdx = fromIdx;
    for (let i = fromIdx - 1; i >= 0; i--) {
      const r = rects[i];
      const h = rectSpan(r, 'top', 'bottom', 'height');
      const thresh = Math.min(h * 0.25, 40);
      const rBottom = Number.isFinite(Number(r?.bottom)) ? Number(r.bottom) : (Number(r?.top) || 0) + h;
      if (gTop <= rBottom - thresh) {
        targetIdx = i;
      }
    }
    if (targetIdx < fromIdx) {
      return { insertIdx: targetIdx, indicatorIdx: targetIdx, indicatorSide: 'before' };
    }
  }

  return IDLE_RESULT(fromIdx);
}

export function computeGrid2dDropIndex(rows, fromIdx, ghostRect) {
  if (!Array.isArray(rows) || rows.length === 0 || !ghostRect || typeof ghostRect !== 'object') {
    return IDLE_RESULT(fromIdx);
  }

  let sourceRowIdx = -1;
  let sourcePos = -1;
  for (let r = 0; r < rows.length; r++) {
    const items = rows[r]?.items;
    if (!Array.isArray(items)) continue;
    for (let k = 0; k < items.length; k++) {
      if (items[k]?.idx === fromIdx) {
        sourceRowIdx = r;
        sourcePos = k;
        break;
      }
    }
    if (sourceRowIdx !== -1) break;
  }

  if (sourceRowIdx === -1 || sourcePos === -1) {
    return IDLE_RESULT(fromIdx);
  }

  const sourceItem = rows[sourceRowIdx].items[sourcePos];
  const sourceRect = sourceItem.rect || {};
  const sourceH = rectSpan(sourceRect, 'top', 'bottom', 'height');
  const sourceMidY = (Number(sourceRect.top) || 0) + sourceH / 2;

  const gTop = Number(ghostRect.top) || 0;
  const gBottom = Number(ghostRect.bottom) || 0;
  const gLeft = Number(ghostRect.left) || 0;
  const gRight = Number(ghostRect.right) || 0;
  const gCenterX = Number(ghostRect.centerX) || (gLeft + gRight) / 2;
  const gCenterY = Number(ghostRect.centerY) || (gTop + gBottom) / 2;

  // Row selection
  let targetRowIdx = sourceRowIdx;
  if (gCenterY > sourceMidY) {
    for (let r = sourceRowIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      const rowH = Math.max(1, Number(row?.avgHeight) || ((Number(row?.bottom) || 0) - (Number(row?.top) || 0)));
      const threshY = Math.min(rowH * 0.25, 28);
      if (gBottom >= (Number(row?.top) || 0) + threshY) {
        targetRowIdx = r;
      }
    }
  } else if (gCenterY < sourceMidY) {
    for (let r = sourceRowIdx - 1; r >= 0; r--) {
      const row = rows[r];
      const rowH = Math.max(1, Number(row?.avgHeight) || ((Number(row?.bottom) || 0) - (Number(row?.top) || 0)));
      const threshY = Math.min(rowH * 0.25, 28);
      if (gTop <= (Number(row?.bottom) || 0) - threshY) {
        targetRowIdx = r;
      }
    }
  }

  const targetRow = rows[targetRowIdx];
  if (!targetRow || !Array.isArray(targetRow.items) || targetRow.items.length === 0) {
    return IDLE_RESULT(fromIdx);
  }

  // Column selection
  if (targetRowIdx === sourceRowIdx) {
    const sourceW = rectSpan(sourceRect, 'left', 'right', 'width');
    const sourceMidX = (Number(sourceRect.left) || 0) + sourceW / 2;
    let targetPos = sourcePos;

    if (gCenterX > sourceMidX) {
      for (let k = sourcePos + 1; k < targetRow.items.length; k++) {
        const item = targetRow.items[k];
        const w = rectSpan(item.rect, 'left', 'right', 'width');
        const threshX = Math.min(w * 0.25, 72);
        if (gRight >= (Number(item.rect?.left) || 0) + threshX) {
          targetPos = k;
        }
      }
    } else if (gCenterX < sourceMidX) {
      for (let k = sourcePos - 1; k >= 0; k--) {
        const item = targetRow.items[k];
        const w = rectSpan(item.rect, 'left', 'right', 'width');
        const threshX = Math.min(w * 0.25, 72);
        const itemRight = Number.isFinite(Number(item.rect?.right))
          ? Number(item.rect.right)
          : (Number(item.rect?.left) || 0) + w;
        if (gLeft <= itemRight - threshX) {
          targetPos = k;
        }
      }
    }

    const insertIdx = targetRow.items[targetPos].idx;
    if (insertIdx === fromIdx) return IDLE_RESULT(fromIdx);
    return {
      insertIdx,
      indicatorIdx: insertIdx,
      indicatorSide: insertIdx > fromIdx ? 'after' : 'before',
    };
  }

  // Different row
  let picked = targetRow.items[targetRow.items.length - 1];
  for (let k = 0; k < targetRow.items.length - 1; k++) {
    const curRight = Number.isFinite(Number(targetRow.items[k].rect?.right))
      ? Number(targetRow.items[k].rect.right)
      : (Number(targetRow.items[k].rect?.left) || 0) + rectSpan(targetRow.items[k].rect, 'left', 'right', 'width');
    const nextLeft = Number(targetRow.items[k + 1].rect?.left) || 0;
    const boundary = (curRight + nextLeft) / 2;
    if (gCenterX < boundary) {
      picked = targetRow.items[k];
      break;
    }
  }

  const insertIdx = picked.idx;
  if (insertIdx === fromIdx) return IDLE_RESULT(fromIdx);
  return {
    insertIdx,
    indicatorIdx: insertIdx,
    indicatorSide: insertIdx > fromIdx ? 'after' : 'before',
  };
}
