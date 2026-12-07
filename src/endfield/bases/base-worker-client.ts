import { InjectionToken } from '@angular/core';

import type { SimplexResult } from '~/solver/simplex-result';

import type { BasePlanResult } from './base-solver';
import { BaseJob, DraftJob, reviveRationals } from './base-worker-data';

export function runBaseJob(
  job: BaseJob,
  signal: AbortSignal,
): Promise<BasePlanResult> {
  return runWorkerJob(job, signal, 'Base calculation cancelled');
}

export function runDraftJob(
  job: DraftJob,
  signal: AbortSignal,
): Promise<SimplexResult> {
  return runWorkerJob(job, signal, 'Draft calculation cancelled');
}

export const DRAFT_WORKER = new InjectionToken<typeof runDraftJob>(
  'DRAFT_WORKER',
);

function runWorkerJob<T extends BasePlanResult | SimplexResult>(
  job: BaseJob | DraftJob,
  signal: AbortSignal,
  cancellationMessage: string,
): Promise<T> {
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
      reject(new DOMException(cancellationMessage, 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({
      data,
    }: MessageEvent<T | { error: string }>): void => {
      close();
      try {
        if ('error' in data) reject(new Error(data.error));
        else {
          reviveRationals(data);
          resolve(data);
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    worker.onerror = (event): void => {
      close();
      reject(new Error(event.message));
    };
    worker.onmessageerror = (): void => {
      close();
      reject(new Error('Failed to deserialize worker response'));
    };
    try {
      worker.postMessage(job);
    } catch (error) {
      close();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
