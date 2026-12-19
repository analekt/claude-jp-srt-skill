import { describe, expect, it } from 'vitest';
import { attribute } from '../../../src/stereo/bleed/attribute.js';
import { asJson, FIXTURE_NAMES, loadFixture } from './fixtures.js';

describe('attribute reproduces the frozen reference rule (golden fixtures)', () => {
  it('has the fixtures', () => {
    expect(FIXTURE_NAMES.length).toBeGreaterThanOrEqual(6);
  });

  for (const name of FIXTURE_NAMES) {
    describe(name, () => {
      const fx = loadFixture(name);
      const res = attribute(fx.rawL, fx.rawR, fx.levels);

      it('calibrates the same way', () => {
        expect(asJson(res.calib)).toEqual(fx.expected.calib);
      });

      it('decides every token of L the same way', () => {
        expect(asJson(res.sides.L.rows)).toEqual(fx.expected.L);
      });

      it('decides every token of R the same way', () => {
        expect(asJson(res.sides.R.rows)).toEqual(fx.expected.R);
      });

      it('counts the rule hits the same way', () => {
        expect(asJson(res.tally)).toEqual(fx.expected.tally);
      });

      it('keeps exactly the tokens whose row says kept', () => {
        for (const side of ['L', 'R'] as const) {
          const want = fx.expected[side].filter((r) => r['kept'] === true).map((r) => r['i']);
          expect([...res.sides[side].kept].sort((a, b) => a - b)).toEqual(want);
        }
      });
    });
  }
});
