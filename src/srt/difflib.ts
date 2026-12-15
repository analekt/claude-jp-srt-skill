/**
 * Python の difflib.SequenceMatcher(None, a, b, autojunk=False) の移植。
 * get_matching_blocks と get_opcodes を、同じ手順・同じ同点の決め方で再現する。
 * 本文と単語の行の対応（align_times）は、この差分の取り方に結果が左右される。
 */

export type OpTag = 'equal' | 'replace' | 'delete' | 'insert';
export type Opcode = readonly [OpTag, number, number, number, number];
/** [a の位置, b の位置, 長さ] */
export type Match = readonly [number, number, number];

type Seq = readonly string[];

/** b の要素 → 出てくる位置（昇順）。autojunk=False なので、よく出る要素も外さない */
function indexB(b: Seq): ReadonlyMap<string, readonly number[]> {
  const b2j = new Map<string, number[]>();
  b.forEach((elt, j) => {
    const list = b2j.get(elt);
    if (list) list.push(j);
    else b2j.set(elt, [j]);
  });
  return b2j;
}

/** 昇順の list で、値が lo 以上になる最初の添字 */
function lowerBound(list: readonly number[], lo: number): number {
  let a = 0;
  let b = list.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (list[mid]! < lo) a = mid + 1;
    else b = mid;
  }
  return a;
}

interface Bounds {
  readonly alo: number;
  readonly ahi: number;
  readonly blo: number;
  readonly bhi: number;
}

/**
 * find_longest_match：a[alo:ahi] と b[blo:bhi] の最長の一致。
 * 同じ長さなら a で先、その中で b で先のものを選ぶ（Python と同じ）。
 */
function longestMatch(a: Seq, b: Seq, b2j: ReadonlyMap<string, readonly number[]>, r: Bounds): Match {
  let besti = r.alo;
  let bestj = r.blo;
  let bestsize = 0;
  let j2len = new Map<number, number>();
  for (let i = r.alo; i < r.ahi; i++) {
    const newj2len = new Map<number, number>();
    const js = b2j.get(a[i]!) ?? [];
    for (let x = lowerBound(js, r.blo); x < js.length; x++) {
      const j = js[x]!;
      if (j >= r.bhi) break;
      const k = (j2len.get(j - 1) ?? 0) + 1;
      newj2len.set(j, k);
      if (k > bestsize) {
        besti = i - k + 1;
        bestj = j - k + 1;
        bestsize = k;
      }
    }
    j2len = newj2len;
  }
  while (besti > r.alo && bestj > r.blo && a[besti - 1] === b[bestj - 1]) {
    besti--;
    bestj--;
    bestsize++;
  }
  while (besti + bestsize < r.ahi && bestj + bestsize < r.bhi && a[besti + bestsize] === b[bestj + bestsize]) {
    bestsize++;
  }
  return [besti, bestj, bestsize];
}

function compareMatch(x: Match, y: Match): number {
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** 隣り合う一致をつなげ、最後に [len(a), len(b), 0] を足す */
function collapse(sorted: readonly Match[], la: number, lb: number): Match[] {
  const out: Match[] = [];
  let [i1, j1, k1] = [0, 0, 0];
  for (const [i2, j2, k2] of sorted) {
    if (i1 + k1 === i2 && j1 + k1 === j2) {
      k1 += k2;
    } else {
      if (k1) out.push([i1, j1, k1]);
      [i1, j1, k1] = [i2, j2, k2];
    }
  }
  if (k1) out.push([i1, j1, k1]);
  out.push([la, lb, 0]);
  return out;
}

/** get_matching_blocks */
export function matchingBlocks(a: Seq, b: Seq): Match[] {
  const b2j = indexB(b);
  const queue: Bounds[] = [{ alo: 0, ahi: a.length, blo: 0, bhi: b.length }];
  const found: Match[] = [];
  while (queue.length > 0) {
    const r = queue.pop()!;
    const m = longestMatch(a, b, b2j, r);
    const [i, j, k] = m;
    if (k === 0) continue;
    found.push(m);
    if (r.alo < i && r.blo < j) queue.push({ alo: r.alo, ahi: i, blo: r.blo, bhi: j });
    if (i + k < r.ahi && j + k < r.bhi) queue.push({ alo: i + k, ahi: r.ahi, blo: j + k, bhi: r.bhi });
  }
  return collapse([...found].sort(compareMatch), a.length, b.length);
}

/** get_opcodes：a を b に変える操作の並び */
export function opcodesFromBlocks(blocks: readonly Match[]): Opcode[] {
  const out: Opcode[] = [];
  let i = 0;
  let j = 0;
  for (const [ai, bj, size] of blocks) {
    const tag: OpTag | null = i < ai && j < bj ? 'replace' : i < ai ? 'delete' : j < bj ? 'insert' : null;
    if (tag) out.push([tag, i, ai, j, bj]);
    i = ai + size;
    j = bj + size;
    if (size) out.push(['equal', ai, i, bj, j]);
  }
  return out;
}

export function getOpcodes(a: Seq, b: Seq): Opcode[] {
  return opcodesFromBlocks(matchingBlocks(a, b));
}
