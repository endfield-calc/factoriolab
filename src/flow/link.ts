import { IconData } from '~/data/schema/icon-data';

import { BaseData } from './base-data';

/** Display metadata survives link copies but stays out of JSON exports. */
export const linkMaterial = Symbol('linkMaterial');

export interface Link extends BaseData {
  source: string;
  target: string;
  value: number;
  [linkMaterial]?: {
    id: string;
    name: string;
    icon: IconData;
    returning?: boolean;
  };
  // Bidirectional link between two nodes
  bidi?: boolean;
}
