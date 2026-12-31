import { initializeGlpk } from '~/solver/model-lifecycle';

import { planGoals } from './goal-solver';
import { optimize } from './optimizer';
import type { OptimizationRequest } from './optimizer-client';

self.onmessage = async ({
  data: job,
}: MessageEvent<OptimizationRequest>): Promise<void> => {
  try {
    await initializeGlpk(job.wasmUrl);
    self.postMessage(
      'goals' in job
        ? planGoals(job.data, job.goals)
        : optimize(job.data, job.plan, job.autoRoutes),
    );
  } catch {
    self.postMessage({ status: 'error' });
  }
};

self.onmessageerror = (): void => {
  self.postMessage({ status: 'error' });
};
