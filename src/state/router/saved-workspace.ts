import { PRIMARY_OUTLET, Router, UrlTree } from '@angular/router';

import { DEFAULT_MOD } from '~/data/datasets';

/** A recovery navigation must reach the start page even with auto-resume on. */
export const invalidWorkspace = Symbol('invalid workspace');

/** Only the factory's own views can be restored from its last-workspace key. */
export function savedWorkspace(
  router: Router,
  value: string | null | undefined,
): UrlTree | undefined {
  if (!value) return undefined;
  const tree = router.parseUrl(value);
  const path = tree.root.children[PRIMARY_OUTLET]?.segments;
  if (
    path?.[0]?.path !== DEFAULT_MOD ||
    (path[1]?.path !== 'data' &&
      !(path.length === 2 && ['list', 'flow'].includes(path[1].path)))
  )
    return undefined;
  return tree;
}
