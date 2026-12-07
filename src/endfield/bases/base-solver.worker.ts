import { Injector, runInInjectionContext } from '@angular/core';

import { initializeGlpk } from '~/solver/model-lifecycle';
import { SIMPLEX_CONFIG } from '~/solver/simplex-config';
import { Solver } from '~/solver/solver';

import { createDraftContext } from '../adapters/draft-model';
import { createEndfieldEnvironment } from '../domain/environment';
import { solveBasePlan } from './base-solver';
import { BaseJob, DraftJob, reviveRationals } from './base-worker-data';

self.onmessage = async ({
  data,
}: MessageEvent<BaseJob | DraftJob>): Promise<void> => {
  try {
    reviveRationals(data);
    await initializeGlpk(data.wasmUrl);
    const injector = Injector.create({
      providers: [
        {
          provide: SIMPLEX_CONFIG,
          useValue: data.simplexConfig ?? { msgLevel: 'off' },
        },
      ],
    });
    const solver = runInInjectionContext(injector, () => new Solver());
    if ('prepared' in data) {
      self.postMessage(
        solver.solvePrepared({
          ...data.prepared,
          modelContext: createDraftContext(data.prepared.data, data.context),
        }),
      );
      return;
    }
    const regions = Object.fromEntries(
      Object.entries(data.regions).map(([id, region]) => [
        id,
        {
          ...region,
          environment: createEndfieldEnvironment(
            region.data,
            data.metadata,
            {},
            region.settings.availableRecipeIds,
          ),
        },
      ]),
    );
    self.postMessage(solveBasePlan({ ...data, regions, solver }));
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

self.onmessageerror = (): void => {
  self.postMessage({ error: 'Failed to deserialize worker request' });
};
