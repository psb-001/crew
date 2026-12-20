/**
 * Pure Myers O(ND) line diff and unified diff generator (zero external dependencies).
 */

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
}

const MAX_MYERS_EDIT_DISTANCE = 2000;

interface SplitLinesResult {
  lines: string[];
  trailingNewline: boolean;
}

function splitLines(text: string): SplitLinesResult {
  if (text.length === 0) {
    return { lines: [], trailingNewline: false };
  }
  const trailingNewline = text.endsWith('\n');
  const body = trailingNewline ? text.slice(0, -1) : text;
  const rawLines = body.split('\n');
  const lines = rawLines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return { lines, trailingNewline };
}

interface RawEdit {
  type: 'context' | 'add' | 'del';
  oldIdx?: number;
  newIdx?: number;
  text: string;
}

/**
 * Reorders contiguous runs of `del` and `add` so deletions precede additions within each hunk,
 * matching standard `git diff` readability.
 */
function normalizeEditRuns(edits: RawEdit[]): RawEdit[] {
  const result: RawEdit[] = [];
  let i = 0;
  while (i < edits.length) {
    if (edits[i].type === 'context') {
      result.push(edits[i]);
      i++;
      continue;
    }
    const dels: RawEdit[] = [];
    const adds: RawEdit[] = [];
    while (i < edits.length && edits[i].type !== 'context') {
      if (edits[i].type === 'del') {
        dels.push(edits[i]);
      } else {
        adds.push(edits[i]);
      }
      i++;
    }
    result.push(...dels, ...adds);
  }
  return result;
}

function myersDiffMid(a: readonly string[], b: readonly string[]): RawEdit[] {
  const n = a.length;
  const m = b.length;

  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0) {
    return b.map((text, newIdx) => ({ type: 'add', newIdx, text }));
  }
  if (m === 0) {
    return a.map((text, oldIdx) => ({ type: 'del', oldIdx, text }));
  }

  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // Store compact slices of `v` before each step `d >= 1` for O(D^2) backtracking memory.
  const trace: Int32Array[] = [];

  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    if (d > 0) {
      // At step `d`, backtracking only reads `prevV` for diagonals in `[-(d - 1), d - 1]`.
      trace.push(v.slice(offset - (d - 1), offset + (d - 1) + 1));
    }

    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }

      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }

      v[offset + k] = x;

      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }

    if (foundD !== -1) {
      break;
    }
  }

  // Fallback for huge unrelated files exceeding edit distance cap: emit clean replace block.
  if (foundD === -1) {
    const fallback: RawEdit[] = [];
    for (let i = 0; i < n; i++) {
      fallback.push({ type: 'del', oldIdx: i, text: a[i] });
    }
    for (let j = 0; j < m; j++) {
      fallback.push({ type: 'add', newIdx: j, text: b[j] });
    }
    return fallback;
  }

  // Backtrack from (n, m) through `trace` to reconstruct the shortest edit script.
  const reversed: RawEdit[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d >= 1; d--) {
    const prevV = trace[d - 1];
    const localOffset = d - 1;
    const k = x - y;

    let prevK: number;
    if (
      k === -d ||
      (k !== d && prevV[localOffset + k - 1] < prevV[localOffset + k + 1])
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = prevV[localOffset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      reversed.push({ type: 'context', oldIdx: x - 1, newIdx: y - 1, text: a[x - 1] });
      x--;
      y--;
    }

    if (x === prevX) {
      reversed.push({ type: 'add', newIdx: y - 1, text: b[y - 1] });
      y--;
    } else {
      reversed.push({ type: 'del', oldIdx: x - 1, text: a[x - 1] });
      x--;
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({ type: 'context', oldIdx: x - 1, newIdx: y - 1, text: a[x - 1] });
    x--;
    y--;
  }

  reversed.reverse();
  return normalizeEditRuns(reversed);
}

/**
 * Computes an ordered array of line-level diff entries (`context`, `del`, `add`)
 * with 1-indexed `oldLine` / `newLine` numbers using Myers O(ND) diff.
 */
export function computeDiffLines(oldText: string, newText: string): DiffLine[] {
  const oldSplit = splitLines(oldText);
  const newSplit = splitLines(newText);
  const oldLines = oldSplit.lines;
  const newLines = newSplit.lines;

  const oldLen = oldLines.length;
  const newLen = newLines.length;

  // Trim common prefix and common suffix before running Myers.
  let prefixLen = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLen - 1 - suffixLen] === newLines[newLen - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const diff: DiffLine[] = [];

  for (let i = 0; i < prefixLen; i++) {
    diff.push({
      type: 'context',
      oldLine: i + 1,
      newLine: i + 1,
      text: oldLines[i],
    });
  }

  const midOld = oldLines.slice(prefixLen, oldLen - suffixLen);
  const midNew = newLines.slice(prefixLen, newLen - suffixLen);
  const midEdits = myersDiffMid(midOld, midNew);

  for (const edit of midEdits) {
    if (edit.type === 'context') {
      diff.push({
        type: 'context',
        oldLine: prefixLen + (edit.oldIdx ?? 0) + 1,
        newLine: prefixLen + (edit.newIdx ?? 0) + 1,
        text: edit.text,
      });
    } else if (edit.type === 'del') {
      diff.push({
        type: 'del',
        oldLine: prefixLen + (edit.oldIdx ?? 0) + 1,
        text: edit.text,
      });
    } else {
      diff.push({
        type: 'add',
        newLine: prefixLen + (edit.newIdx ?? 0) + 1,
        text: edit.text,
      });
    }
  }

  for (let i = 0; i < suffixLen; i++) {
    const oldIdx = oldLen - suffixLen + i;
    const newIdx = newLen - suffixLen + i;
    diff.push({
      type: 'context',
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: oldLines[oldIdx],
    });
  }

  return diff;
}

/**
 * Generates a standard unified diff string (`--- a/...`, `+++ b/...`, `@@ ... @@`).
 * Returns an empty string when `oldText` and `newText` are identical.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  filePath?: string,
  contextLines = 3,
): string {
  if (oldText === newText) {
    return '';
  }

  const oldSplit = splitLines(oldText);
  const newSplit = splitLines(newText);
  const lines = computeDiffLines(oldText, newText);

  const label = (filePath ?? 'file').replace(/^\/+/, '') || 'file';
  const ctx = Math.max(0, Math.trunc(contextLines));

  // Locate indices of changed lines.
  const changedIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== 'context') {
      changedIndices.push(i);
    }
  }

  // Handle trailing-newline-only difference when all line contents match.
  if (changedIndices.length === 0) {
    if (oldSplit.lines.length === 0 && newSplit.lines.length === 0) {
      return '';
    }
    const lastIdx = lines.length - 1;
    const startIdx = Math.max(0, lastIdx - ctx);
    const hunkBody: string[] = [];
    for (let i = startIdx; i < lastIdx; i++) {
      hunkBody.push(` ${lines[i].text}`);
    }
    const lastText = lines[lastIdx].text;
    hunkBody.push(`-${lastText}`);
    if (!oldSplit.trailingNewline) {
      hunkBody.push('\\ No newline at end of file');
    }
    hunkBody.push(`+${lastText}`);
    if (!newSplit.trailingNewline) {
      hunkBody.push('\\ No newline at end of file');
    }
    const startLine = startIdx + 1;
    const count = lastIdx - startIdx + 1;
    return [
      `--- a/${label}`,
      `+++ b/${label}`,
      `@@ -${startLine},${count} +${startLine},${count} @@`,
      ...hunkBody,
    ].join('\n');
  }

  // Build merged hunk ranges `[start, end]` inclusive in `lines`.
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(lines.length - 1, idx + ctx);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${label}`, `+++ b/${label}`];

  for (const range of ranges) {
    let oldStart = 0;
    let oldCount = 0;
    let newStart = 0;
    let newCount = 0;

    // Determine preceding line numbers for pure-insertion / pure-deletion hunks.
    let prevOldLine = 0;
    let prevNewLine = 0;
    for (let i = 0; i < range.start; i++) {
      if (lines[i].oldLine !== undefined) prevOldLine = lines[i].oldLine!;
      if (lines[i].newLine !== undefined) prevNewLine = lines[i].newLine!;
    }

    const body: string[] = [];
    for (let i = range.start; i <= range.end; i++) {
      const entry = lines[i];
      if (entry.type === 'context') {
        if (oldCount === 0) oldStart = entry.oldLine!;
        if (newCount === 0) newStart = entry.newLine!;
        oldCount++;
        newCount++;
        body.push(` ${entry.text}`);
        if (
          entry.oldLine === oldSplit.lines.length &&
          entry.newLine === newSplit.lines.length &&
          !oldSplit.trailingNewline &&
          !newSplit.trailingNewline
        ) {
          body.push('\\ No newline at end of file');
        }
      } else if (entry.type === 'del') {
        if (oldCount === 0) oldStart = entry.oldLine!;
        oldCount++;
        body.push(`-${entry.text}`);
        if (entry.oldLine === oldSplit.lines.length && !oldSplit.trailingNewline) {
          body.push('\\ No newline at end of file');
        }
      } else {
        if (newCount === 0) newStart = entry.newLine!;
        newCount++;
        body.push(`+${entry.text}`);
        if (entry.newLine === newSplit.lines.length && !newSplit.trailingNewline) {
          body.push('\\ No newline at end of file');
        }
      }
    }

    if (oldCount === 0) oldStart = prevOldLine;
    if (newCount === 0) newStart = prevNewLine;

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join('\n');
}
