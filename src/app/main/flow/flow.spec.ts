import { ComponentFixture, TestBed } from '@angular/core/testing';
import { select } from 'd3';

import { boxEdges, boxGraph } from '~/d3/box-line/production-layout';
import { linkMaterial } from '~/flow/link';
import { FlowDiagram } from '~/state/preferences/flow-diagram';
import { initialFlowSettings } from '~/state/preferences/flow-settings';
import { Mocks } from '~/tests/mocks/mocks';
import { TestModule } from '~/tests/test-module';
import {
  altClickSelector,
  assert,
  dragAndDropSelector,
  zoomSelector,
} from '~/tests/utils';
import { spread } from '~/utils/object';

import { Flow, SVG_ID } from './flow';

describe('Flow', () => {
  let component: Flow;
  let fixture: ComponentFixture<Flow>;
  let mocks: Mocks;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestModule, Flow],
    }).compileComponents();

    // Switching the diagram in one fixture must not set another's preferences.
    spyOn(Storage.prototype, 'setItem');
    mocks = TestBed.inject(Mocks);
    mocks.preferencesStore.apply({ flowSettings: initialFlowSettings });
    fixture = TestBed.createComponent(Flow);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('shares the simplify preference and only offers collapse after expansion', async () => {
    const root: HTMLElement = fixture.nativeElement;
    const builder = component['flowBuilder'];
    const first = mocks.flow().nodes[0];
    spyOn(builder, 'flowData').and.returnValue({
      nodes: [{ ...first, simplifiedRecipeNames: ['A'] }],
      links: [],
    });
    const settings = { ...initialFlowSettings, hideExcluded: true };
    mocks.preferencesStore.apply({ flowSettings: settings });
    fixture.detectChanges();
    await fixture.whenStable();
    const collapse = (): HTMLButtonElement | null =>
      root.querySelector('button[text="flowSettings.collapseAll"]');
    const checkbox =
      root.querySelector<HTMLInputElement>('lab-checkbox input')!;
    expect(checkbox.checked).toBeFalse();
    checkbox.click();
    fixture.detectChanges();
    expect(mocks.preferencesStore.flowSettings()).toEqual({
      ...settings,
      simplify: true,
    });
    expect(collapse()).toBeNull();
    builder.toggleGroup(first.id);
    fixture.detectChanges();
    collapse()!.click();
    expect(builder.expanded().size).toBe(0);
    fixture.detectChanges();
    expect(collapse()).toBeNull();
  });

  it('restores the return path to the feedstock inlet after left-to-right layout', () => {
    const sample = mocks.flow();
    const nodes = ['i|copper', 'array'].map((id) => ({
      ...sample.nodes[0],
      id,
    }));
    const material = { id: 'copper', name: 'Copper', icon: nodes[0].icon };
    const links = [
      {
        ...sample.links[0],
        source: nodes[0].id,
        target: nodes[1].id,
        [linkMaterial]: material,
      },
      {
        ...sample.links[0],
        source: nodes[1].id,
        target: nodes[0].id,
        [linkMaterial]: { ...material, returning: true },
      },
    ];
    const graph = boxGraph({ nodes, links }, 'layered', true);
    const feed = graph.children[0];
    feed.x = 10;
    const returning = graph.edges[1];
    expect(feed.ports?.map((p) => p.id)).toContain(returning.sources[0]);
    expect(returning.sources).not.toEqual(graph.edges[0].sources);
    const section = {
      id: 'return',
      startPoint: { x: 120, y: 50 },
      bendPoints: [
        { x: 200, y: 50 },
        { x: 200, y: 20 },
      ],
      endPoint: { x: 800, y: 20 },
    };
    returning.sections = [section];
    const edge = boxEdges(graph.children, [returning], links, true)[0];
    expect(edge.sourceNode.id).toBe('array');
    expect(edge.section?.startPoint).toEqual(section.endPoint);
    expect(edge.section?.bendPoints).toEqual([...section.bendPoints].reverse());
    expect(edge.section?.endPoint).toEqual({ x: feed.x + feed.width!, y: 50 });
    expect(edge.inlet?.reverse).toBeTrue();
    expect(edge.local).toBeFalsy();
  });

  it('shares only matching outlets and keeps distant inputs traceable across switching and dragging', async () => {
    const sample = mocks.flow();
    const nodes = ['i|a', 'b', 'c', 'd', 'e', 'o|product'].map((id) => ({
      ...sample.nodes[0],
      id,
      name: id,
    }));
    const links = [
      ['i|a', 'b', 'a'],
      ['b', 'c', 'b'],
      ['c', 'd', 'c'],
      ['d', 'e', 'd'],
      ['e', 'o|product', 'e'],
      ['i|a', 'o|product', 'a'],
      ['i|a', 'o|product', 'different'],
    ].map(([source, target, id]) => ({
      ...sample.links[0],
      source,
      target,
      text: '5/m',
      [linkMaterial]: { id, name: id, icon: nodes[0].icon },
    }));
    const graph = boxGraph({ nodes, links }, 'layered', true);
    expect(graph.edges[0].sources).toEqual(graph.edges[5].sources);
    expect(graph.edges[5].sources).not.toEqual(graph.edges[6].sources);
    const settings = { ...initialFlowSettings, simplify: true };
    mocks.preferencesStore.apply({ flowSettings: settings });
    fixture.detectChanges();
    await component.rebuildChart({ nodes, links }, settings);
    const root: HTMLElement = fixture.nativeElement;
    const svg = component['svg']!.node()!;
    const local = svg.querySelectorAll('.is-local');
    expect(local.length).toBe(1);
    const port = local[0].querySelector<SVGGElement>('.flow-port')!;
    const wire = local[0].querySelector('.flow-wire')!;
    expect(getComputedStyle(wire).visibility).toBe('hidden');
    port.dispatchEvent(new MouseEvent('mouseenter'));
    expect(getComputedStyle(wire).visibility).toBe('visible');
    port.dispatchEvent(new MouseEvent('mouseleave'));
    expect(getComputedStyle(wire).visibility).toBe('hidden');
    root
      .querySelector<HTMLButtonElement>(
        'button[text="flowSettings.sharedTrunk"]',
      )!
      .click();
    fixture.detectChanges();
    expect(getComputedStyle(wire).visibility).toBe('visible');
    expect(component['svg']!.node()).toBe(svg);
    const before = port.getAttribute('transform');
    dragAndDropSelector(fixture, '#lab-flow-svg svg.flow-product', 20, 20);
    expect(port.isConnected).toBeTrue();
    expect(port.getAttribute('transform')).not.toBe(before);
  });

  for (const diagram of [FlowDiagram.Sankey, FlowDiagram.BoxLine]) {
    it(`traces directed ${FlowDiagram[diagram]} routes through cycles only in simplified mode`, async () => {
      const sample = mocks.flow();
      const nodes = ['raw', 'mix', 'part', 'finish', 'output', 'other'].map(
        (id) => ({ ...sample.nodes[0], id, name: id }),
      );
      const links = [
        ['raw', 'mix'],
        ['raw', 'mix'],
        ['mix', 'part'],
        ['part', 'mix'],
        ['part', 'finish'],
        ['finish', 'output'],
        ['raw', 'other'],
        ['other', 'output'],
        ['raw', 'output'],
      ].map(([source, target]) => ({
        ...sample.links[0],
        source,
        target,
        text: `${source}-${target}`,
      }));

      for (const simplify of [false, true]) {
        await component.rebuildChart(
          { nodes, links },
          { ...initialFlowSettings, diagram, simplify },
        );
        const svg = component['svg']!.node()!;
        const titles = Array.from(svg.querySelectorAll('title'));
        const mix = titles.find((t) => t.textContent === 'mix')!.parentElement!;
        mix.dispatchEvent(new MouseEvent('mouseenter'));
        for (const title of titles) {
          expect(title.parentElement!.getAttribute('opacity')).toBe(
            simplify && title.textContent === 'other' ? '0.15' : null,
          );
        }

        const labels = Array.from(svg.querySelectorAll('textPath'));
        const hrefs = labels.map((label) => label.getAttribute('href'));
        expect(new Set(hrefs).size).toBe(links.length);
        for (const label of labels) {
          const id = label.getAttribute('href')!.slice(1);
          const path = svg.querySelector(`[id="${id}"]`)!;
          // The raw-to-output shortcut bypasses mix, even though both
          // endpoints belong to highlighted routes.
          const muted = ['raw-other', 'other-output', 'raw-output'].includes(
            label.textContent,
          );
          const opacity = simplify && muted ? '0.15' : null;
          expect(path.parentElement!.getAttribute('opacity')).toBe(opacity);
          expect(label.parentElement!.getAttribute('opacity')).toBe(opacity);
        }
        mix.dispatchEvent(new MouseEvent('mouseleave'));
        expect(svg.querySelector('[opacity]')).toBeNull();
      }
    });

    it(`toggles ${FlowDiagram[diagram]} groups without losing focus or zoom`, async () => {
      const settings = { ...initialFlowSettings, diagram, simplify: true };
      const { nodes, links } = mocks.flow();
      const [first, ...rest] = nodes;
      const toggle = spyOn(component['flowBuilder'], 'toggleGroup');
      const group = (): SVGSVGElement =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '#lab-flow-svg svg[role="button"]',
        )!;
      await component.rebuildChart(
        {
          nodes: [{ ...first, simplifiedRecipeNames: ['A', 'B'] }, ...rest],
          links,
        },
        settings,
      );
      const folded = group();
      expect(folded.getAttribute('aria-expanded')).toBe('false');
      expect(folded.getAttribute('aria-label')).toContain('A, B');
      expect(folded.lastElementChild?.textContent).toBe('+2');
      folded.dispatchEvent(new MouseEvent('click', { shiftKey: true }));
      expect(component['selectedId']()).toBe(first.stepId);
      expect(toggle).not.toHaveBeenCalled();
      component['selectedId'].set(undefined);

      zoomSelector(fixture, '#lab-flow-svg > svg', -100);
      const badge = folded.querySelector('g')!;
      const before = badge.getScreenCTM()!;
      badge.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(toggle).toHaveBeenCalledOnceWith(first.id);
      expect(component['selectedId']()).toBeUndefined();

      const input = { ...first, id: 'new-input' };
      await component.rebuildChart(
        {
          nodes: [{ ...first, expanded: true }, ...rest, input],
          links: [
            ...links,
            { ...links[0], source: input.id, target: first.id },
          ],
        },
        settings,
      );
      const expanded = group();
      expect(expanded.getAttribute('aria-expanded')).toBe('true');
      expect(expanded.lastElementChild?.textContent).toBe('−');
      expect(document.activeElement).toBe(expanded);
      const after = expanded.querySelector('g')!.getScreenCTM()!;
      expect(after.a).toBeCloseTo(before.a, 3);
      expect(after.e).toBeCloseTo(before.e, 1);
      expect(after.f).toBeCloseTo(before.f, 1);
      for (const key of ['Enter', ' ']) {
        toggle.calls.reset();
        const event = new KeyboardEvent('keydown', { key, cancelable: true });
        expanded.dispatchEvent(event);
        expect(event.defaultPrevented).toBeTrue();
        expect(toggle).toHaveBeenCalledOnceWith(first.id);
      }
    });
  }

  describe('rebuildChart', () => {
    it('leaves space for every product in a wide simplified Sankey', () => {
      const { nodes, links } = mocks.flow();
      const source = nodes[0];
      const products = Array.from({ length: 17 }, (_, i) => ({
        ...nodes[1],
        id: `product${i}`,
        simplifiedRecipeNames: ['A'],
      }));
      component.rebuildSankey(
        {
          nodes: [source, ...products],
          links: products.map((n) => ({
            ...links[0],
            source: source.id,
            target: n.id,
            value: 1,
          })),
        },
        { ...initialFlowSettings, simplify: true },
      );
      const boxes = component['svg']!.node()!.querySelectorAll(
        'svg[role="button"] > rect:first-of-type',
      );
      expect(boxes.length).toBe(products.length);
      for (const box of boxes)
        expect(Number(box.getAttribute('height'))).toBeGreaterThanOrEqual(32);
    });

    it('shows isolated nodes when hidden inputs leave a Sankey without links', async () => {
      spyOn(component, 'rebuildBoxLine');
      const flow = { nodes: mocks.flow().nodes, links: [] };
      const settings = { ...initialFlowSettings, diagram: FlowDiagram.Sankey };
      await component.rebuildChart(flow, settings);
      expect(component.rebuildBoxLine).toHaveBeenCalledWith(flow, settings);
    });

    it('should call to rebuild the sankey', async () => {
      spyOn(component, 'rebuildSankey');
      const settings = { ...initialFlowSettings, diagram: FlowDiagram.Sankey };
      await component.rebuildChart(mocks.flow(), settings);
      expect(component.rebuildSankey).toHaveBeenCalledWith(
        mocks.flow(),
        settings,
      );
    });

    it('should call to rebuild the box-line', async () => {
      spyOn(component, 'rebuildBoxLine');
      const flow = mocks.flow();
      const flowSettings = spread(initialFlowSettings, {
        diagram: FlowDiagram.BoxLine,
      });
      await component.rebuildChart(flow, flowSettings);
      expect(component.rebuildBoxLine).toHaveBeenCalledWith(flow, flowSettings);
    });
  });

  describe('rebuildSankey', () => {
    beforeEach(() => {
      select(`#${SVG_ID} > *`).remove();
      component.rebuildSankey(mocks.flow(), initialFlowSettings);
    });

    it('should build the sankey', () => {
      const gElements = document.getElementsByTagName('g');
      expect(gElements.length).toEqual(8);
    });

    it('should handle drag and drop', () => {
      dragAndDropSelector(fixture, '#lab-flow-svg svg svg', 100, 200);
      assert(component['svg'] != null);
      expect(component['svg'].select('svg').attr('transform')).toBeTruthy();
    });

    it('should handle zoom', () => {
      zoomSelector(fixture, '#lab-flow-svg > svg', 500);
      assert(component['svg'] != null);
      expect(component['svg'].select('svg > g').attr('transform')).toBeTruthy();
    });

    it('should set selectedId when a rect is clicked', () => {
      altClickSelector(fixture, '#lab-flow-svg svg svg');
      expect(component['selectedId']()).toEqual(mocks.flow().nodes[0].stepId);
    });

    it('should not set selectedId when default is prevented', () => {
      spyOn(component['selectedId'], 'set');
      altClickSelector(fixture, '#lab-flow-svg svg svg', 0, true);
      expect(component['selectedId'].set).not.toHaveBeenCalled();
    });
  });

  describe('rebuildBoxLine', () => {
    beforeEach(() => {
      select(`#${SVG_ID} > *`).remove();
    });

    it('should build the box-line', async () => {
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      const gElements = document.getElementsByTagName('g');
      expect(gElements.length).toEqual(8);
    });

    it('should exit early if result is invalid', async () => {
      spyOn(component['elk'], 'layout').and.returnValue(
        Promise.resolve({ children: [], edges: [], width: 1 }),
      );
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      const gElements = document.getElementsByTagName('g');
      expect(gElements.length).toEqual(0);
    });

    it('ignores an ELK layout superseded by a Sankey render', async () => {
      const pending = component.rebuildBoxLine(
        mocks.flow(),
        initialFlowSettings,
      );
      component.rebuildSankey(mocks.flow(), initialFlowSettings);
      const svg = component['svg'];
      await pending;
      expect(component['svg']).toBe(svg);
    });

    it('ignores an ELK layout completed after destruction', async () => {
      const pending = component.rebuildBoxLine(
        mocks.flow(),
        initialFlowSettings,
      );
      fixture.destroy();
      await pending;
      expect(component['svg']).toBeUndefined();
    });

    it('should handle drag and drop', async () => {
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      assert(component['svg'] != null);
      const movingEl = component['svg'].select('svg');
      const x = movingEl.attr('x');
      const y = movingEl.attr('y');
      dragAndDropSelector(fixture, '#lab-flow-svg svg svg', 100, 200);
      expect(movingEl.attr('x')).not.toEqual(x);
      expect(movingEl.attr('y')).not.toEqual(y);
    });

    it('should handle zoom', async () => {
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      zoomSelector(fixture, '#lab-flow-svg > svg', 500);
      assert(component['svg'] != null);
      expect(component['svg'].select('svg > g').attr('transform')).toBeTruthy();
    });

    it('should set selectedId when a rect is clicked', async () => {
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      altClickSelector(fixture, '#lab-flow-svg svg svg');
      expect(component['selectedId']()).toEqual(mocks.flow().nodes[0].stepId);
    });

    it('should not set selectedId when default is prevented', async () => {
      await component.rebuildBoxLine(mocks.flow(), initialFlowSettings);
      spyOn(component['selectedId'], 'set');
      altClickSelector(fixture, '#lab-flow-svg svg svg', 0, true);
      expect(component['selectedId'].set).not.toHaveBeenCalled();
    });
  });
});
