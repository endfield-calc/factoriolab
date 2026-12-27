import { initializeGlpk } from '~/solver/model-lifecycle';

import { optimize } from './optimizer';
import type { OptimizationRequest } from './optimizer-client';

self.onmessage = async ({
  data: { data, plan, autoRoutes, wasmUrl },
}: MessageEvent<OptimizationRequest>): Promise<void> => {
  try {
    await initializeGlpk(wasmUrl);
    self.postMessage(optimize(data, plan, autoRoutes));
  } catch {
    self.postMessage({ status: 'error' });
  }
};

self.onmessageerror = (): void => {
  self.postMessage({ status: 'error' });
};
