/**
 * 3文字の照合：両側に残した正規化文字の 3-gram が ±0.6 秒以内で一致したら、その組ごとに決める。
 * - 両方とも強いわけではない：弱い側が MID よりかぶり側にあり、相手より 3 dB 以上弱ければ、弱い側の
 *   own に届かない単語を落とす
 * - 両方とも強い：両方の連なりが長ければ両方残す（重なり）。そうでなく中心が ±0.3 秒以内なら、短い連なりの側を
 *   強い単語も含めて落とす。離れているか、連なりの長さが同じなら両方残す
 * 判定は第1段の結果を1つの写しとして読み、行を変えるのは resolve.ts。
 */
import { BLEED_CONFIG as C, EPS } from './config.js';
import { isKept } from './firstPass.js';
import { buildNgrams, indexNgrams, matchesWithin, type Gram } from './ngrams.js';
import type { KeptRuns } from './runs.js';
import type { FirstRow, PerSide, SideThresholds } from './types.js';

export type DecisionKind =
  | 'overlapKeepBoth'
  | 'dropL'
  | 'dropR'
  | 'unresolved'
  | 'shorterRunDropL'
  | 'shorterRunDropR'
  | 'strongApart'
  | 'strongEqualRuns';

export interface Decision {
  readonly kind: DecisionKind;
  /** 弱い側を落とす規則が落とす単語 */
  readonly weaker?: PerSide<readonly number[]>;
  /** 短い連なりの側を落とす規則が落とす単語と、照らし合わせた相手の単語 */
  readonly shorter?: PerSide<readonly number[]>;
  readonly against?: readonly number[];
  /** 両方残した重なり */
  readonly overlap?: PerSide<readonly number[]>;
}

export type CrossMatchTally = { readonly pairs: number } & { readonly [K in DecisionKind]: number };

export interface CrossMatch {
  readonly decisions: readonly Decision[];
  readonly tally: CrossMatchTally;
}

/** 島の規則の値（長い連なりの字数、同じときとみなす幅） */
export interface StrongParams {
  readonly longChars: number;
  readonly tol: number;
}

const NONE: readonly number[] = Object.freeze([]);

function occDiff(occ: Gram, rows: readonly FirstRow[]): number | null {
  const ds = occ.toks.map((i) => rows[i]!.diff).filter((d): d is number => d !== null);
  return ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null;
}

/** A が MID よりかぶり側にあり、B より xmatchWeakerDb 以上弱いとき、A の own に届かない単語 */
function weakerSideDrops(occA: Gram, dA: number, dB: number, rowsA: readonly FirstRow[], thA: SideThresholds): readonly number[] {
  if (!(dA < thA.midX && dA <= dB - C.xmatchWeakerDb)) return NONE;
  return occA.toks.filter((i) => rowsA[i]!.diff === null || rowsA[i]!.diff! < thA.own);
}

function strongPair(gL: Gram, gR: Gram, runs: PerSide<KeptRuns>, p: StrongParams): Decision {
  const lenL = runs.L.lenOf[gL.toks[0]!]!;
  const lenR = runs.R.lenOf[gR.toks[0]!]!;
  if (lenL >= p.longChars && lenR >= p.longChars) return { kind: 'overlapKeepBoth', overlap: { L: gL.toks, R: gR.toks } };
  if (Math.abs(gL.t - gR.t) > p.tol + EPS) return { kind: 'strongApart' };
  if (lenL < lenR) return { kind: 'shorterRunDropL', shorter: { L: gL.toks, R: NONE }, against: gR.toks };
  if (lenR < lenL) return { kind: 'shorterRunDropR', shorter: { L: NONE, R: gR.toks }, against: gL.toks };
  return { kind: 'strongEqualRuns' };
}

function pairDecision(
  gL: Gram, gR: Gram, rows: PerSide<readonly FirstRow[]>, th: PerSide<SideThresholds>, runs: PerSide<KeptRuns>, p: StrongParams,
): Decision {
  const dL = occDiff(gL, rows.L);
  const dR = occDiff(gR, rows.R);
  if (dL === null || dR === null) return { kind: 'unresolved' };
  if (dL >= th.L.own && dR >= th.R.own) return strongPair(gL, gR, runs, p);
  const weaker = { L: weakerSideDrops(gL, dL, dR, rows.L, th.L), R: weakerSideDrops(gR, dR, dL, rows.R, th.R) };
  return { kind: weaker.L.length ? 'dropL' : weaker.R.length ? 'dropR' : 'unresolved', weaker };
}

const TALLY_KINDS: readonly DecisionKind[] = [
  'overlapKeepBoth', 'dropL', 'dropR', 'unresolved', 'shorterRunDropL', 'shorterRunDropR', 'strongApart', 'strongEqualRuns',
];

/** 第1段の写しに対する3文字の照合。runs は第1段の残した連なり */
export function crossMatch(
  rows: PerSide<readonly FirstRow[]>, th: PerSide<SideThresholds>, runs: PerSide<KeptRuns>, p: StrongParams,
): CrossMatch {
  const gramsL = buildNgrams(rows.L.map((r) => r.tok), (t) => isKept(rows.L[t.i]!), C.xmatchN);
  const idxR = indexNgrams(buildNgrams(rows.R.map((r) => r.tok), (t) => isKept(rows.R[t.i]!), C.xmatchN));
  const decisions = gramsL.flatMap((gL) =>
    matchesWithin(idxR, gL, C.xmatchWindowSec).map((gR) => Object.freeze(pairDecision(gL, gR, rows, th, runs, p))));
  const counts = Object.fromEntries(TALLY_KINDS.map((k) => [k, decisions.filter((d) => d.kind === k).length])) as Record<DecisionKind, number>;
  return Object.freeze({ decisions: Object.freeze(decisions), tally: { pairs: decisions.length, ...counts } });
}
