import { Link } from './link';
import { Node } from './node';

export interface FlowData {
  nodes: Node[];
  links: Link[];
  /** Compact site markers used by the regional production graph. */
  groups?: string[];
}
