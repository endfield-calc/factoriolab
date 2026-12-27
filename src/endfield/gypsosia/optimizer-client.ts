import type { Plan, Region } from './model';
import type { OptimizationResult } from './optimizer';

export interface OptimizationRequest {
  wasmUrl: string;
  data: Region;
  plan: Plan;
  autoRoutes: boolean;
}

/** Run only on request. Terminating the worker also cancels a running MIP. */
export async function runOptimization(
  data: Region,
  plan: Plan,
  autoRoutes: boolean,
  signal: AbortSignal,
): Promise<OptimizationResult> {
  signal.throwIfAborted();
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL('./optimizer.worker', import.meta.url), {
      type: 'module',
    });
    const job: OptimizationRequest = {
      data,
      plan,
      autoRoutes,
      wasmUrl: new URL('glpk.all.wasm', document.baseURI).href,
    };
    const { promise, resolve, reject } =
      Promise.withResolvers<OptimizationResult>();
    // Backstop for an unresponsive worker or a stalled wasm request.
    const timer = setTimeout(() => {
      resolve({ status: 'timeout' });
    }, 8000);
    const abort = (): void => {
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.onmessage = ({ data }: MessageEvent<OptimizationResult>): void => {
        resolve(data);
      };
      worker.onerror = worker.onmessageerror = (): void => {
        resolve({ status: 'error' });
      };
      worker.postMessage(job);
      return await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  } catch {
    signal.throwIfAborted();
    return { status: 'error' };
  } finally {
    worker?.terminate();
  }
}
