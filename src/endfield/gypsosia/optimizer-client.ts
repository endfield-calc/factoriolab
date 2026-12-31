import type { Goals } from './goals';
import type { Plan, Region } from './model';
import type { OptimizationResult } from './optimizer';

type Input = {
  data: Region;
} & ({ plan: Plan; autoRoutes: boolean } | { goals: Goals });
export type OptimizationRequest = Input & { wasmUrl: string };

export function runGoals(
  data: Region,
  goals: Goals,
  signal: AbortSignal,
): Promise<OptimizationResult> {
  return request({ data, goals }, signal);
}

export function runOptimization(
  data: Region,
  plan: Plan,
  autoRoutes: boolean,
  signal: AbortSignal,
): Promise<OptimizationResult> {
  return request({ data, plan, autoRoutes }, signal);
}

/** Terminating the worker also cancels a running MIP. */
async function request(
  input: Input,
  signal: AbortSignal,
): Promise<OptimizationResult> {
  signal.throwIfAborted();
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL('./optimizer.worker', import.meta.url), {
      type: 'module',
    });
    const job: OptimizationRequest = {
      ...input,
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
