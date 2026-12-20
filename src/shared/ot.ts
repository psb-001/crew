/**
 * Operational Transformation splice primitives (MECHANICS.md — live/ops).
 */

export interface TextSplice {
  pos: number;
  del: number;
  ins: string;
}

function normalizeSplice(splice: TextSplice): TextSplice {
  const pos = Number.isFinite(splice.pos) ? Math.max(0, Math.trunc(splice.pos)) : 0;
  const del = Number.isFinite(splice.del) ? Math.max(0, Math.trunc(splice.del)) : 0;
  return { pos, del, ins: splice.ins };
}

/**
 * Applies a splice to `doc`, clamping `pos` to `[0, doc.length]` and `del`
 * to the remaining characters from `pos` to `doc.length`.
 */
export function applySplice(doc: string, splice: TextSplice): string {
  const norm = normalizeSplice(splice);
  const pos = Math.min(doc.length, norm.pos);
  const del = Math.min(doc.length - pos, norm.del);
  return doc.slice(0, pos) + norm.ins + doc.slice(pos + del);
}

/**
 * Transforms a cursor position against a splice:
 * - Strictly before `splice.pos`: stays put.
 * - At exact `splice.pos`: `tieAfter ? pos + ins.length : pos`.
 * - Strictly inside the deleted span `(pos, pos + del)`: lands at `pos + ins.length`.
 * - At or beyond the deleted span `>= pos + del`: shifts by `ins.length - del`.
 */
export function transformCursor(cursor: number, splice: TextSplice, tieAfter = false): number {
  const c = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
  const { pos, del, ins } = normalizeSplice(splice);
  const end = pos + del;

  if (c < pos) {
    return c;
  }
  if (c === pos) {
    return tieAfter ? pos + ins.length : pos;
  }
  if (c < end) {
    return pos + ins.length;
  }
  return c + ins.length - del;
}

/**
 * Transforms splice `a` against concurrent splice `b` (which was already applied to the same base doc),
 * returning `a'` such that TP1 convergence holds:
 *   applySplice(applySplice(doc, b), transformSplice(a, b, aWinsTie))
 *     === applySplice(applySplice(doc, a), transformSplice(b, a, !aWinsTie))
 *
 * When `aWinsTie` is true and both operations start at the same position, `a.ins` precedes `b.ins`.
 */
export function transformSplice(a: TextSplice, b: TextSplice, aWinsTie: boolean): TextSplice {
  const na = normalizeSplice(a);
  const nb = normalizeSplice(b);

  const a0 = na.pos;
  const a1 = a0 + na.del;
  const b0 = nb.pos;
  const b1 = b0 + nb.del;
  const bDelta = nb.ins.length - nb.del;

  // Case 1: Both are pure insertions at the exact same position.
  if (a0 === b0 && na.del === 0 && nb.del === 0) {
    return {
      pos: aWinsTie ? a0 : a0 + nb.ins.length,
      del: 0,
      ins: na.ins,
    };
  }

  // Case 2: `a` is entirely before `b` (including adjacent boundaries when not both empty deletes).
  if (a1 < b0 || (a1 === b0 && (na.del > 0 || nb.del > 0))) {
    return { pos: a0, del: na.del, ins: na.ins };
  }

  // Case 3: `a` is entirely after `b` (including adjacent boundaries when not both empty deletes).
  if (b1 < a0 || (b1 === a0 && (na.del > 0 || nb.del > 0))) {
    return { pos: a0 + bDelta, del: na.del, ins: na.ins };
  }

  // Remaining cases have genuine overlap: a0 < b1 && b0 < a1.
  const aFirst = a0 < b0 || (a0 === b0 && aWinsTie);

  // Case 4: `b` completely covers `a` (`b0 <= a0 && a1 <= b1`).
  // `b.ins` is already placed at `[b0, b0 + nb.ins.length)`.
  if (b0 <= a0 && a1 <= b1) {
    return {
      pos: aFirst ? b0 : b0 + nb.ins.length,
      del: 0,
      ins: na.ins,
    };
  }

  // Case 5: `a` strictly covers `b` (`a0 <= b0 && b1 <= a1`).
  if (a0 <= b0 && b1 <= a1) {
    if (a0 === b0 && !aFirst) {
      // `b.ins` is already at the front; replace remaining suffix `[b1, a1)` with `a.ins`.
      return {
        pos: a0 + nb.ins.length,
        del: a1 - b1,
        ins: na.ins,
      };
    }
    if (a0 < b0 && b1 === a1) {
      // `b.ins` is already at the back; replace prefix `[a0, b0)` with `a.ins`.
      return {
        pos: a0,
        del: b0 - a0,
        ins: na.ins,
      };
    }
    // `b.ins` sits inside `a`'s deleted span or needs to follow `a.ins`; rewrite merged span once.
    return {
      pos: a0,
      del: na.del + bDelta,
      ins: aFirst ? na.ins + nb.ins : nb.ins + na.ins,
    };
  }

  // Case 6: Partial overlap — `a` starts before `b` (`a0 < b0 < a1 < b1`).
  // `b.ins` is already placed right at `b0`; replace `[a0, b0)` with `a.ins`.
  if (a0 < b0) {
    return {
      pos: a0,
      del: b0 - a0,
      ins: na.ins,
    };
  }

  // Case 7: Partial overlap — `b` starts before `a` (`b0 < a0 < b1 < a1`).
  // `b.ins` is already at `[b0, b0 + nb.ins.length)`; replace `[b1, a1)` with `a.ins`.
  return {
    pos: b0 + nb.ins.length,
    del: a1 - b1,
    ins: na.ins,
  };
}

/**
 * Rebases an incoming splice against an ordered list of already-applied history splices.
 */
export function rebaseSplice(
  op: TextSplice,
  history: readonly TextSplice[],
  opWinsTie = false,
): TextSplice {
  let current = normalizeSplice(op);
  for (const committed of history) {
    current = transformSplice(current, committed, opWinsTie);
  }
  return current;
}
