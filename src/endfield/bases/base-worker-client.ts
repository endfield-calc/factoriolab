import type { BasePlanResult } from './base-solver';
import { BaseJob, reviveRationals } from './base-worker-data';

export function runBaseJob(
  job: BaseJob,
  signal: AbortSignal,
): Promise<BasePlanResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(
      new URL('./base-solver.worker', import.meta.url),
      { type: 'module' },
    );
    const close = (): void => {
      worker.terminate();
      signal.removeEventListener('abort', abort);
    };
    const abort = (): void => {
      close();
      reject(new DOMException('Base calculation cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({
      data,
    }: MessageEvent<BasePlanResult | { error: string }>): void => {
      close();
      if ('error' in data) reject(new Error(data.error));
      else {
        reviveRationals(data);
        resolve(data);
      }
    };
    worker.onerror = (event): void => {
      close();
      reject(new Error(event.message));
    };
    try {
      worker.postMessage(job);
    } catch (error) {
      close();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
