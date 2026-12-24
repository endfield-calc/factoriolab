import { ElkEdgeSection, ElkNode } from 'elkjs';

import { Link } from '~/flow/link';
import { Node } from '~/flow/node';

export type BoxNode = Node & ElkNode & { product?: boolean; caption?: string };
export type BoxEdge = Link & {
  id: string;
  sourceNode: BoxNode;
  targetNode: BoxNode;
  section?: ElkEdgeSection;
  inlet?: {
    x: number;
    y: number;
    width: number;
    reverse: boolean;
    chip?: boolean;
  };
  local?: boolean;
  junctions?: { x: number; y: number; trunkOnly?: boolean }[];
};
