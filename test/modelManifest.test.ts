import { describe, expect, it } from 'vitest';
import { MODEL_FILES } from '../src/model.js';
import { MODEL_MANIFEST, MODEL_REVISION, MODEL_TOTAL_BYTES, modelFileUrl } from '../src/modelManifest.js';

describe('MODEL_MANIFEST', () => {
  it('lists the 17 files of the pinned revision, 4,341,786,917 bytes in all', () => {
    expect(MODEL_MANIFEST).toHaveLength(17);
    expect(MODEL_TOTAL_BYTES).toBe(4_341_786_917);
    expect(MODEL_MANIFEST.reduce((s, f) => s + f.size, 0)).toBe(MODEL_TOTAL_BYTES);
  });

  it('has a hash of the right length for each kind', () => {
    for (const f of MODEL_MANIFEST) {
      expect(f.hash).toMatch(f.kind === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/);
    }
  });

  it('covers exactly the items the transcription checks for', () => {
    const tops = new Set(MODEL_MANIFEST.map((f) => f.path.split('/')[0]));
    expect([...tops].sort()).toEqual([...MODEL_FILES].sort());
  });

  it('has no duplicate paths and no path that climbs out', () => {
    const paths = MODEL_MANIFEST.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const p of paths) expect(p.split('/')).not.toContain('..');
  });

  it('builds a URL pinned to the revision and the f16 folder', () => {
    expect(modelFileUrl('https://huggingface.co/', 'a b/c.json')).toBe(
      `https://huggingface.co/FluidInference/cohere-transcribe-2.0-coreml/resolve/${MODEL_REVISION}/f16/a%20b/c.json`,
    );
  });
});
