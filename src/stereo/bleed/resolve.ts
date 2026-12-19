/**
 * 3文字の照合と島の規則の判定を、側ごとの行にまとめる（drop の形）。
 * 第1段のあとで落とした単語は、理由を xmatch_drop にし、元の理由を prevReason、当たった規則を dropRule
 * （'+' でつなぐ。並びは xmatch_weaker・xmatch_shorter_run・island の順に初めて当たった順）に書く。
 */
import type { Side } from '../split.js';
import type { CrossMatch } from './crossMatch.js';
import { isKept } from './firstPass.js';
import type { IslandResult } from './island.js';
import type { FinalRow, FirstRow, PerSide } from './types.js';

export const RULE = Object.freeze({ weaker: 'xmatch_weaker', shorter: 'xmatch_shorter_run', island: 'island' });

const NONE: readonly number[] = Object.freeze([]);

/** [単語の番号, 値] の並び → 単語の番号ごとの、重複の無い値（出てきた順） */
function groupDistinct<V>(entries: Iterable<readonly [number, V]>): Map<number, V[]> {
  const byTok = new Map<number, V[]>();
  for (const [i, v] of entries) {
    const list = byTok.get(i);
    if (!list) byTok.set(i, [v]);
    else if (!list.includes(v)) list.push(v);
  }
  return byTok;
}

function* hitEntries(xm: CrossMatch, isl: IslandResult, side: Side): Generator<readonly [number, string]> {
  for (const d of xm.decisions) for (const i of d.weaker?.[side] ?? NONE) yield [i, RULE.weaker];
  for (const d of xm.decisions) for (const i of d.shorter?.[side] ?? NONE) yield [i, RULE.shorter];
  for (const x of isl[side]) yield [x.i, RULE.island];
}

function* againstEntries(xm: CrossMatch, isl: IslandResult, side: Side): Generator<readonly [number, number]> {
  for (const d of xm.decisions) for (const i of d.shorter?.[side] ?? NONE) for (const j of d.against ?? NONE) yield [i, j];
  for (const x of isl[side]) for (const j of x.anchors) yield [x.i, j];
}

function finishSide(
  rows: readonly FirstRow[], hits: ReadonlyMap<number, readonly string[]>, against: ReadonlyMap<number, readonly number[]>,
  overlap: ReadonlySet<number>,
): FinalRow[] {
  return rows.map((r): FinalRow => {
    const i = r.tok.i;
    const rules = hits.get(i);
    if (!isKept(r) || !rules) return Object.freeze({ ...r, overlap: isKept(r) && overlap.has(i) });
    const ag = against.get(i);
    const why = ag ? { against: [...ag].sort((a, b) => a - b) } : {};
    return Object.freeze({ ...r, reason: 'xmatch_drop', prevReason: r.reason, overlap: false, dropRule: rules.join('+'), ...why });
  });
}

/** first は第1段の行、xm は3文字の照合、isl は島の規則 */
export function resolveRows(first: PerSide<readonly FirstRow[]>, xm: CrossMatch, isl: IslandResult): PerSide<readonly FinalRow[]> {
  const side = (s: Side): readonly FinalRow[] => {
    const overlap = new Set(xm.decisions.flatMap((d) => d.overlap?.[s] ?? NONE));
    return Object.freeze(finishSide(first[s], groupDistinct(hitEntries(xm, isl, s)), groupDistinct(againstEntries(xm, isl, s)), overlap));
  };
  return Object.freeze({ L: side('L'), R: side('R') });
}
