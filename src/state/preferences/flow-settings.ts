import { ElkAlgorithm } from './elk-algorithm';
import { FlowDiagram } from './flow-diagram';
import { LinkValue } from './link-value';
import { SankeyAlign } from './sankey-align';

export interface FlowSettings {
  diagram: FlowDiagram;
  linkSize: LinkValue;
  linkText: LinkValue;
  sankeyAlign: SankeyAlign;
  hideExcluded: boolean;
  simplify: boolean;
  elkAlgorithm: ElkAlgorithm;
}

export const initialFlowSettings: FlowSettings = {
  diagram: FlowDiagram.BoxLine,
  linkSize: LinkValue.Items,
  linkText: LinkValue.Items,
  sankeyAlign: SankeyAlign.Justify,
  hideExcluded: false,
  simplify: false,
  elkAlgorithm: 'layered',
};
