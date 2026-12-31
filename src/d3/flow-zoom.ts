import { select, zoom, type ZoomBehavior, type ZoomTransform } from 'd3';

/** Keep the SVG viewBox fitted to the container. Pan and zoom its content
 * in diagram coordinates without changing the size of the page. */
export function flowZoom(): ZoomBehavior<SVGSVGElement, unknown> {
  return zoom<SVGSVGElement, unknown>().on(
    'zoom',
    function ({ transform }: { transform: ZoomTransform }) {
      select(this).selectChildren('g').attr('transform', transform.toString());
    },
  );
}
