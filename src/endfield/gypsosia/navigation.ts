import { computed, inject, Signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, UrlTree } from '@angular/router';

export const goalsPrefix = 'gp2-';
export const manualPrefix = 'gpm-';

// The landing page may carry a codec version even when no workspace is open.
// Only the base editor sets gpFrom. Never resume an empty list from a campaign
// parameter or carry these parameters to the root's saved-workspace guard.
export function injectCalculatorLink(): Signal<UrlTree> {
  const router = inject(Router);
  const params = toSignal(inject(ActivatedRoute).queryParams, {
    requireSync: true,
  });
  return computed(() => {
    const { gpFrom, ...queryParams } = params();
    return gpFrom === 'list'
      ? router.createUrlTree(['/aef/list'], { queryParams })
      : router.createUrlTree(['/']);
  });
}
