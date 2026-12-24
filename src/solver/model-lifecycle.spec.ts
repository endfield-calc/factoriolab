import { loadModule, Model } from 'glpk-ts';

import { initializeGlpk, releaseGlpkModel } from './model-lifecycle';

describe('GLPK model lifecycle', () => {
  it('releases only the owned model and keeps repeated solves memory-stable', async () => {
    const module = (await loadModule(
      typeof window === 'undefined'
        ? 'node_modules/glpk-wasm/dist/glpk.all.wasm'
        : 'glpk.all.wasm',
    )) as unknown as {
      _malloc(size: number): number;
      _free(pointer: number): void;
      _glp_mem_usage(
        count: number,
        peak: number,
        total: number,
        totalPeak: number,
      ): void;
      getValue(pointer: number, type: 'i32'): number;
    };
    const count = module._malloc(4);
    const peak = module._malloc(4);
    const total = module._malloc(8);
    const totalPeak = module._malloc(8);
    const usage = (): [number, number] => {
      module._glp_mem_usage(count, peak, total, totalPeak);
      return [module.getValue(count, 'i32'), module.getValue(total, 'i32')];
    };
    const other = new Model();
    other.addVar({ lb: 0 });
    try {
      const before = usage();
      // A host can load GLPK directly before the app caches it for synchronous disposal.
      const first = new Model();
      releaseGlpkModel(first);
      releaseGlpkModel(first);
      await initializeGlpk();
      expect(usage()).toEqual(before);

      for (let i = 0; i < 100; i++) {
        const model = new Model();
        try {
          for (let j = 0; j < 50; j++) model.addVar({ lb: 0, ub: 1 });
          expect(model.simplex({ msgLevel: 'off' })).toBe('ok');
        } finally {
          releaseGlpkModel(model);
          releaseGlpkModel(model);
        }
      }
      expect(usage()).toEqual(before);
      expect(other.numVars).toBe(1);
      expect(other.simplex({ msgLevel: 'off' })).toBe('ok');
    } finally {
      releaseGlpkModel(other);
      module._free(count);
      module._free(peak);
      module._free(total);
      module._free(totalPeak);
    }
  });
});
