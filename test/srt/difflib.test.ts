import { describe, expect, it } from 'vitest';
import { getOpcodes } from '../../src/srt/difflib.js';
import { codePoints } from '../../src/srt/py.js';
import { golden } from './golden.js';

interface DiffCase {
  readonly a: string;
  readonly b: string;
  readonly opcodes: [string, number, number, number, number][];
}

describe('getOpcodes（difflib.SequenceMatcher, autojunk=False）', () => {
  it('Python と同じ差分の組を返す', () => {
    for (const c of golden<DiffCase[]>('difflib.json')) {
      expect(getOpcodes(codePoints(c.a), codePoints(c.b)), `${c.a} / ${c.b}`).toEqual(c.opcodes);
    }
  });

  it('入力の配列を書き換えない', () => {
    const a = Object.freeze(['a', 'b']);
    const b = Object.freeze(['b', 'a']);
    expect(() => getOpcodes(a, b)).not.toThrow();
  });
});
