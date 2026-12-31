import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';

import sample from '/public/data/aef/gypsosia.json';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { Compression } from '~/state/router/compression';
import { TestModule } from '~/tests/test-module';

import { Editor } from './editor';
import { Gypsosia } from './gypsosia';
import type { Region, Route } from './model';
import { injectCalculatorLink } from './navigation';
import { runOptimization } from './optimizer-client';
import { assertPlan, assertRegion } from './validate';

describe('Gypsosia editor', () => {
  let f: ComponentFixture<Editor>;
  let editor: Editor;
  let data: Region;
  let root: HTMLElement;
  let fragment: BehaviorSubject<string | null>;
  let query: BehaviorSubject<Params>;
  let storage: string | null;
  const key = 'aef.gypsosia.manual.v3';

  beforeEach(() => {
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
    storage = null;
    spyOn(Storage.prototype, 'getItem').and.callFake((k: string) =>
      k === key ? storage : null,
    );
    spyOn(Storage.prototype, 'setItem').and.callFake((k: string, v: string) => {
      if (k === key) storage = v;
    });
    TestBed.configureTestingModule({ imports: [TestModule, Editor] });
    query = new BehaviorSubject<Params>({});
    Object.defineProperty(TestBed.inject(ActivatedRoute), 'queryParams', {
      value: query,
      configurable: true,
    });
    fragment = new BehaviorSubject<string | null>(null);
    Object.defineProperty(TestBed.inject(ActivatedRoute), 'fragment', {
      value: fragment,
      configurable: true,
    });
    TestBed.inject(PreferencesStore).apply({ language: 'zh' });
    f = TestBed.createComponent(Editor);
    editor = f.componentInstance;
    f.componentRef.setInput('data', data);
    root = f.nativeElement;
  });

  it('compares local goods with separate footage, including zeros, missing panels and yellow markers', () => {
    f.detectChanges();
    editor['tab']('economy', 'pillars');
    f.detectChanges();
    const row = (ref: string): HTMLTableRowElement =>
      root.querySelector<HTMLTableRowElement>(`tr[data-frame="${ref}"]`)!;
    const live = row('');
    const recorded = row('V07 01:02');
    const lab = (ref: string): string | undefined =>
      row(ref).querySelector('.lab-speed')?.textContent;
    expect(lab('')).toContain('200%');
    expect(lab('V46 03:42.70')).toContain('200%');
    expect(lab('V46 03:52')).toBeUndefined();
    expect(lab('V47 05:16')).toContain('300%');
    expect(lab('V49 02:57')).toContain('300%');
    expect(lab('V51 07:52.15')).toContain('100%');
    editor['setLocal']('machines', 'component', 0);
    f.detectChanges();
    expect(lab('')).toBeUndefined();
    editor['undo']();
    f.detectChanges();
    expect(recorded.querySelector('a')!.href).toContain('t=62');
    expect(row('V46 03:52').cells[3].textContent.trim()).toBe('—');
    expect(row('V52 00:30.90').cells[3].textContent.trim()).toBe('—102万');
    expect(row('V52 00:38.79').cells[3].textContent.trim()).toBe('—102万');
    expect(row('V46 03:52').cells[6].textContent.trim()).toBe('-36');
    expect(row('V51 07:52.15').cells[2].textContent.trim()).toBe('—');
    expect(row('V51 07:52.15').cells[1].textContent.trim()).toBe('14/20');
    expect(row('V43 02:57.15').cells.length).toBe(5);
    expect(
      row('V43 02:57.15').cells[1].querySelector('small')!.textContent,
    ).toContain('9');
    expect(live.cells[6].textContent.trim()).toBe('0');
    expect(recorded.cells[6].textContent.trim()).toBe('0');
    // 60/min from homes plus an extra 12/min entered by hand.
    editor['setLocal']('demand', 'salve', 12);
    f.detectChanges();
    expect(live.cells[6].textContent.trim()).toBe('-12');
    expect(recorded.cells[6].textContent.trim()).toBe('0');
    editor['focus'].set('rift');
    f.detectChanges();
    expect(row('V07 01:02')).toBeNull();
    const partial = row('V51 04:17.70');
    expect(partial.cells[4].textContent.trim()).toBe('-48');
    expect(partial.cells[7].textContent.trim()).toBe('—');
    expect(partial.cells[8].textContent.trim()).toBe('—');
    expect(row('V43 03:00.3').cells[5].textContent.trim()).toBe('-30');
    expect(row('V43 03:00.3').cells[5].querySelector('.gain')).toBeNull();
    expect(row('V43 03:00.3').querySelectorAll('.gain').length).toBe(3);
    editor['focus'].set('citadel');
    f.detectChanges();
    expect(row('V42 09:50').querySelectorAll('.gain').length).toBe(5);
    const older = structuredClone(data);
    delete older.readings;
    f.componentRef.setInput('data', older);
    f.detectChanges();
    expect(root.querySelector('.frames')).toBeNull();
  });

  it('only takes a return workspace from the base editor and strips its marker', () => {
    const back = TestBed.runInInjectionContext(injectCalculatorLink);
    const router = TestBed.inject(Router);
    const href = (params: Params): string => {
      query.next(params);
      return router.serializeUrl(back());
    };
    expect(href({})).toBe('/');
    expect(href({ v: '12' })).toBe('/');
    expect(href({ v: '12', utm_source: 'post' })).toBe('/');
    expect(href({ gpFrom: 'https://example.com/' })).toBe('/');
    expect(href({ gpFrom: 'list', v: '12', o: ['a*1', 'b*2'], ef: '3' })).toBe(
      '/aef/list?v=12&o=a*1&o=b*2&ef=3',
    );
    expect(href({ gpFrom: 'list', z: 'compressed' })).toBe(
      '/aef/list?z=compressed',
    );
    expect(href({ v: '12' })).toBe('/');
  });

  it('opens a headcount-only result without selecting an unrelated production line', () => {
    const plan = data.presets.find((p) => p.id === 'empty')!.plan;
    f.componentRef.setInput('initial', plan);
    f.detectChanges();
    expect(editor['focus']()).toBe(data.presets[0].focus);
    expect(editor['labCount']()).toBe(0);
    expect(editor['preset']()).toBe('');
    expect(editor['plan']()).toEqual(plan);
  });

  it('opens an independent automatic plan and can load and undo a previous manual save', () => {
    const initial = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    initial.sites['rift'].machines = { component: 0 };
    initial.sites['citadel'].homes = { lodge: 1 };
    const old = JSON.stringify({
      plan: data.presets[0].plan,
      focus: 'rift',
      version: data.version,
    });
    storage = old;
    f.componentRef.setInput('initial', initial);
    f.detectChanges();
    expect(editor['plan']()).toEqual(initial);
    expect(editor['plan']()).not.toBe(initial);
    expect(editor['district']()).not.toBe(initial.sites['citadel']);
    expect(editor['focus']()).toBe('citadel');
    expect(editor['preset']()).toBe('');
    expect(editor['previous']()).toBeUndefined();
    expect(editor['saved']()).toBeTrue();
    const load = Array.from(
      root.querySelectorAll<HTMLButtonElement>('.manual-files button'),
    ).find((b) => b.textContent.trim() === editor['t']('load'))!;
    load.click();
    expect(editor['notice']()).toBe('loaded');
    expect(editor['plan']()).toEqual(data.presets[0].plan);
    expect(editor['focus']()).toBe('rift');
    editor['undo']();
    expect(editor['plan']()).toEqual(initial);
    expect(editor['focus']()).toBe('citadel');
    const leave = jasmine.createSpy();
    editor.leave.subscribe(leave);
    root.querySelector<HTMLButtonElement>('button.back')!.click();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(storage).toBe(old);
  });

  it('opens a copy of the automatic result unless the user follows a manual share', async () => {
    const initial = structuredClone(
      data.presets.find((p) => p.id === 'empty')!.plan,
    );
    initial.sites['citadel'].reserved.echoling = 1;
    const inflate = spyOn(TestBed.inject(Compression), 'inflate').and.resolveTo(
      JSON.stringify({
        plan: data.presets[0].plan,
        focus: 'pillars',
        version: data.version,
      }),
    );
    storage = 'corrupted';
    fragment.next('gp2-automatic');
    f.componentRef.setInput('initial', initial);
    f.detectChanges();
    expect(inflate).not.toHaveBeenCalled();
    expect(editor['notice']()).toBe('');
    expect(editor['focus']()).toBe('citadel');
    expect(editor['plan']()).toEqual(initial);
    fragment.next('gpm-shared');
    await Promise.resolve();
    expect(inflate).toHaveBeenCalledOnceWith('shared');
    expect(editor['notice']()).toBe('received');
    expect(editor['focus']()).toBe('pillars');
    expect(editor['plan']()).toEqual(data.presets[0].plan);
    initial.sites['rift'].machines['component'] = 1;
    fragment.next(null);
    expect(editor['focus']()).toBe('rift');
    expect(editor['plan']()).toEqual(initial);
    expect(storage).toBe('corrupted');
  });

  function field(css: string): HTMLInputElement {
    return root.querySelector<HTMLInputElement>(css + ' input')!;
  }

  function input(el: HTMLInputElement, n: string, finish = false): void {
    el.value = n;
    el.dispatchEvent(new Event(finish ? 'change' : 'input', { bubbles: true }));
    f.detectChanges();
  }

  it('renders all recipes, per-site balances and the three-way dispatch without mutating the source', () => {
    f.detectChanges();
    expect(root.querySelectorAll('tbody tr').length).toBe(data.recipes.length);
    expect(root.querySelector('.stats')!.textContent).toContain('+2,292');
    const original = structuredClone(data.presets[0]);
    editor['tab']('warehouse', 'rift');
    f.detectChanges();
    expect(field('[data-item="fruit"] .cell-stock').value).toBe('49900');
    editor['setLocal']('stock', 'fruit', 10);
    editor['setLocal']('supply', 'fruit', 20);
    editor['efficiency']('fruit', 80);
    editor['tab']('routes');
    f.detectChanges();
    expect(root.querySelectorAll('.vehicle').length).toBe(5);
    expect(root.querySelector('[data-truck="3"] .load')!.textContent).toContain(
      '48',
    );
    editor['tab']('economy');
    expect(editor['summary']().gearPerHour).toBe(60);
    editor['setLocal']('machines', 'component', 1);
    editor['focus'].set('citadel');
    editor['setLocal']('machines', 'component', 1);
    editor['focus'].set('rift');
    editor['money']('purchase', 100);
    f.detectChanges();
    expect(editor['summary']().cost).toBe(5000000);
    expect(editor['summary']().batches).toBe(2);
    expect(editor['summary']().gearPerHour).toBe(180);
    expect(root.textContent).toContain(editor['t']('multipleLabs'));
    editor['gearDemand']('rift', 1.5);
    expect(editor['plan']().sites['rift'].demand['component']).toBe(1.5);
    expect(editor['focus']()).toBe('rift');
    expect(data.presets[0]).toEqual(original);
    TestBed.inject(PreferencesStore).apply({ language: 'en' });
    expect(editor['item']('fruit')).toBe('Firelance Fruit');
    TestBed.inject(PreferencesStore).apply({ language: 'zh' });
    expect(editor['item']('fruit')).toBe('火矛果');
    expect(editor['number'](0.0001)).toBe('1.00e-4');
  });

  it('sets local component targets from current production, then restores the whole draft in one undo', () => {
    f.detectChanges();
    const original = editor['plan']();
    const targets = (): number[] =>
      data.sites.map(
        ({ id }) => editor['plan']().sites[id].demand['component'] ?? 0,
      );
    const copy = (): HTMLButtonElement | null =>
      root.querySelector('.set-component-targets');
    expect(root.querySelector('.stats .target-note')).not.toBeNull();
    root.querySelectorAll<HTMLButtonElement>('.stats button')[1].click();
    f.detectChanges();
    copy()!.click();
    f.detectChanges();
    expect(targets()).toEqual([0, 1, 0]);
    expect(root.querySelector('.stats .target-note')).toBeNull();
    expect(copy()).toBeNull();
    expect(editor['summary']().shortfalls).toEqual([]);
    assertPlan(data, editor['plan']());
    editor['undo']();
    expect(editor['plan']()).toEqual(original);

    editor['focus'].set('rift');
    editor['setResearchLevel'](1);
    editor['setLocal']('machines', 'component', 1);
    editor['setLocal']('supply', 'component', 0.123);
    editor['gearDemand']('pillars', 7);
    editor['focus'].set('citadel');
    editor['setLocal']('machines', 'component', 1);
    editor['idleMachines']('component', 1);
    f.detectChanges();
    copy()!.click();
    expect(targets()).toEqual([0.623, 7, 0]);
    assertPlan(data, editor['plan']());
  });

  it('truncates fractional targets without ordering an extra lab and rejects out-of-range bulk edits', () => {
    f.detectChanges();
    editor['example']('empty');
    editor['focus'].set('rift');
    editor['setLocal']('machines', 'component', 1);
    editor['inspect']('component');
    editor['coefficient']('jobs', 3);
    editor['setLocal']('vacancies', 'component', 1);
    editor['tab']('economy', 'rift');
    f.detectChanges();
    root.querySelector<HTMLButtonElement>('.set-component-targets')!.click();
    f.detectChanges();
    expect(editor['district']().demand['component']).toBe(0.666);
    expect(editor['summary']().shortfalls).toEqual([]);
    expect(root.querySelector('.stats .target-note')).toBeNull();
    editor['undo']();
    editor['setLocal']('supply', 'component', 1e6);
    f.detectChanges();
    expect(root.querySelector('.target-limit')).not.toBeNull();
    expect(root.querySelector('.set-component-targets')).toBeNull();
    editor['setLocal']('supply', 'component', 0);
    editor['edit']((p) => {
      for (const d of Object.values(p.sites))
        d.population = { echoling: 0, songseeker: 0 };
      p.sites['rift'].population.songseeker = 1;
    });
    editor['coefficient']('jobs', 100);
    editor['setLocal']('vacancies', 'component', 99);
    f.detectChanges();
    expect(editor['summary']().sites['rift'].balances['component'].made).toBe(
      0.00025,
    );
    expect(root.querySelector('.target-limit')).not.toBeNull();
    expect(root.querySelector('.set-component-targets')).toBeNull();
  });

  it('shows stock-free limits separately from the planned balance', () => {
    f.detectChanges();
    editor['example']('salve');
    editor['assign'](5, false);
    f.detectChanges();
    const row = root.querySelector('[data-item="salve"]')!;
    expect(row.querySelector('.cell-demand small')!.textContent).toContain(
      '≤ 48',
    );
    expect(row.querySelector('.cell-made small')!.textContent).toContain(
      '≤ 48',
    );
    expect(row.querySelector('.cell-net')!.textContent).toContain(
      editor['t']('risk'),
    );
    editor['tab']('warehouse');
    f.detectChanges();
    expect(root.textContent).toContain(
      editor['t']('productionLimit') + ' ≤ 48',
    );
  });

  it('preserves vacancies across intermediate prefixes of a longer number', () => {
    f.detectChanges();
    editor['setLocal']('machines', 'salve', 10);
    editor['setLocal']('vacancies', 'salve', 15);
    f.detectChanges();
    const vacancies = (): number => editor['district']().vacancies['salve'];
    const count = field('[data-item="salve"] .cell-count');
    count.focus();
    input(count, '1');
    expect(vacancies()).toBe(3);
    input(count, '12');
    count.blur();
    f.detectChanges();
    expect(vacancies()).toBe(15);
    editor['tab']('production', 'rift');
    editor['setLocal']('vacancies', 'salve', 13);
    editor['inspect']('salve');
    f.detectChanges();
    const jobs = root.querySelectorAll<HTMLInputElement>('.adjust input')[2];
    jobs.focus();
    input(jobs, '1');
    expect(vacancies()).toBe(8);
    input(jobs, '12');
    jobs.blur();
    f.detectChanges();
    expect(vacancies()).toBe(13);
    expect(editor['plan']().sites['pillars'].vacancies['salve']).toBe(15);
    editor['undo']();
    expect(editor['formula']().jobs).toBe(3);
    expect(vacancies()).toBe(13);
    assertPlan(data, editor['plan']());
  });

  it('coalesces successive keystrokes and clamps numbers when editing ends', () => {
    f.detectChanges();
    const el = field('[data-item="salve"] .cell-demand');
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input(el, '1');
    input(el, '12');
    input(el, '127.1239');
    expect(editor['district']().demand['salve']).toBe(12);
    input(el, '127.1239', true);
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(editor['district']().demand['salve']).toBe(127.124);
    editor['undo']();
    f.detectChanges();
    expect(el.value).toBe('0');
    expect(editor['current']().balances['salve'].demand).toBe(60);
    const count = field('[data-item="salve"] .cell-count');
    input(count, '2.7');
    expect(editor['district']().machines['salve']).toBe(5);
    input(count, '2.7', true);
    expect(count.value).toBe('3');
    input(count, '-1', true);
    expect(count.value).toBe('0');
    input(count, '10000', true);
    expect(count.value).toBe('9999');
    input(count, '', true);
    expect(count.value).toBe('0');
    expect(editor['summary']().shortfalls.length).toBeGreaterThan(0);
  });

  it('shows both input branches of wine, updates the whole chain and lets users inspect a source', () => {
    f.detectChanges();
    editor['inspect']('wine');
    editor['chainRate'].set(24);
    f.detectChanges();
    const amount = (id: string): string =>
      root.querySelector('[data-node="' + id + '"] b')!.textContent;
    expect(root.querySelectorAll('.chain-item').length).toBe(6);
    expect(amount('harmonium')).toContain('12');
    expect(amount('herb')).toContain('12');
    editor['coefficient']('quantity', 1);
    f.detectChanges();
    expect(amount('harmonium')).toContain('24');
    editor['coefficient']('inputs', 2, 'flask');
    f.detectChanges();
    expect(amount('herb')).toContain('24');
    expect(amount('flask')).toContain('48');
    expect(amount('harmonium')).toContain('48');
    root.querySelector<HTMLButtonElement>('[data-node="flask"]')!.click();
    f.detectChanges();
    expect(editor['selected']()).toBe('flask');
    expect(editor['chain']().facilities).toBe(2);
    expect(root.querySelectorAll('.chain-item').length).toBe(4);
  });

  it('limits vacancies after global coefficient and local capacity changes', () => {
    f.detectChanges();
    editor['setLocal']('vacancies', 'salve', 15);
    editor['setLocal']('machines', 'salve', 2);
    expect(editor['district']().vacancies['salve']).toBe(6);
    editor['inspect']('salve');
    editor['coefficient']('jobs', 1);
    editor['coefficient']('inputs', 2, 'fruit');
    editor['coefficient']('role', 'songseeker');
    editor['coefficient']('quantity', 3);
    editor['coefficient']('seconds', 7);
    f.detectChanges();
    assertPlan(data, editor['plan']());
    expect(editor['district']().vacancies['salve']).toBe(2);
    expect(editor['plan']().changes['salve']).toEqual({
      jobs: 1,
      inputs: { fruit: 2 },
      role: 'songseeker',
      quantity: 3,
      seconds: 7,
    });
    expect(root.querySelectorAll('.catalog tbody tr').length).toBe(3);
    expect(root.querySelector('.catalog')!.textContent).toContain('V35 02:37');
    editor['resetRecipe']();
    expect(editor['plan']().changes).toEqual({});
    editor['inspect']('orchid');
    f.detectChanges();
    expect(editor['consumers']().length).toBe(4);
    expect(editor['source']('V42 10:00')).toContain('&t=600');
    expect(editor['source']('V01 02:13.3')).toContain('?t=133');
    editor['tab']('production', 'citadel');
    editor['setLocal']('population', 'echoling', 1);
    editor['setLocal']('reserved', 'songseeker', 10);
    editor['setLocal']('machines', 'robe', 0);
    f.detectChanges();
    expect(editor['attached']()).toContain('weaver');
    const jobs = editor['current']().jobs;
    editor['emptyHost']('weaver', 1);
    assertPlan(data, editor['plan']());
    expect(editor['current']().jobs).toEqual(jobs);
    expect(editor['current']().lines['robe'].output).toBe(0);
    expect(editor['attached']()).not.toContain('weaver');
    editor['undo']();
    expect(editor['attached']()).toContain('weaver');
  });

  it('keeps the numeric load editor for larger fleets without creating an unbounded row of buttons', () => {
    data.trade.capacities.push(16);
    f.detectChanges();
    editor['resizeTruck'](3, 16);
    editor['tab']('routes');
    f.detectChanges();
    const truck = root.querySelector('[data-truck="3"]')!;
    expect(truck.querySelector('.compartments')).toBeNull();
    expect(field('[data-truck="3"] .load').max).toBe('16');
  });

  it('previews each of the eight cargo loads against the other active truck', () => {
    f.detectChanges();
    editor['tab']('routes');
    f.detectChanges();
    const truck = root.querySelector('[data-truck="3"]')!;
    const buttons = truck.querySelectorAll<HTMLButtonElement>(
      '.compartments button',
    );
    expect(buttons.length).toBe(8);
    expect(truck.querySelector('b')!.dataset['color']).toBe('red');
    for (const [index, button] of Array.from(buttons).entries()) {
      button.click();
      f.detectChanges();
      expect(truck.querySelectorAll('.filled').length).toBe(index + 1);
      expect(button.getAttribute('aria-pressed')).toBe('true');
      expect(editor['summary']().sites['pillars'].balances['fruit'].net).toBe(
        -42 + 6 * (index + 1),
      );
    }
  });

  it('does not recommend an extra purchase at a fractional-hour threshold', () => {
    f.detectChanges();
    editor['money']('balance', 1139046);
    editor['hours'].set(32.075);
    expect(editor['projection']()).toEqual({
      balance: 5550000,
      overflow: 50000,
      extra: 1,
      risk: 0,
    });
    editor['hours'].set(32.076);
    expect(editor['projection']().extra).toBe(2);
  });

  it('budgets only affordable purchases within the remaining shop stock', () => {
    f.detectChanges();
    editor['tab']('economy');
    f.detectChanges();
    expect(editor['projection']()).toEqual({
      balance: 5940000,
      overflow: 440000,
      extra: 9,
      risk: 0,
    });
    root.querySelector<HTMLButtonElement>('.forecast button')!.click();
    f.detectChanges();
    expect(editor['summary']().after).toBe(5490000);
    editor['hours'].set(72);
    expect(editor['projection']().extra).toBe(91);
    expect(editor['projection']().risk).toBe(
      5940000 + 2292 * 72 * 60 - 5000000 - 5500000,
    );
    editor['hours'].set(0);
    editor['example']('finances');
    expect(editor['summary']().income).toBe(147);
    expect(editor['projection']().overflow).toBe(0);
    editor['money']('price', 5000000);
    editor['money']('threshold', 0);
    editor['money']('balance', 12886539);
    expect(editor['projection']().extra).toBe(2);
    expect(editor['projection']().risk).toBe(2886539);
  });

  it('can stop, renumber, reassign and reverse a vehicle without sharing a truck twice', () => {
    f.detectChanges();
    editor['assign'](2, false);
    editor['removeTruck'](2);
    const r = (): Route => editor['plan']().routes.find((r) => r.truck === 2)!;
    expect(r().item).toBe('fruit');
    editor['resizeTruck'](2, 6);
    expect(r().slots).toBe(6);
    editor['changeRoute'](2, { from: 'pillars' });
    expect(r().to).toBe('rift');
    editor['changeRoute'](2, { to: 'pillars' });
    expect(r().from).toBe('rift');
    editor['changeRoute'](2, { from: 'pillars', to: 'rift', seconds: 90 });
    expect(editor['routeRate'](r())).toBe(24);
    editor['resizeTruck'](2, 4);
    expect(r().slots).toBe(4);
    expect(editor['routeRate'](r())).toBe(16);
    for (let i = 0; i < 6; i++) editor['addTruck']();
    expect(editor['plan']().fleet.length).toBe(8);
    expect(editor['plan']().fleet[7]).toBe(4);
    editor['assign'](8, true);
    editor['assign'](8, true);
    assertPlan(data, editor['plan']());
    expect(editor['fleetRows']().length).toBe(8);
  });

  it('edits and restores blocked counts without changing the labor pool or the full forecast', () => {
    f.detectChanges();
    editor['example']('sleeping');
    f.detectChanges();
    const sel = '[data-item="attar"] ';
    const panel = root.querySelector(sel + '.stoppage')!;
    expect(panel.querySelector('summary')!.textContent).toContain('2');
    const net = (): string =>
      root.querySelector(sel + '.cell-net')!.textContent;
    expect(net()).toContain('-18');
    expect(net()).toContain('+6');
    expect(root.querySelector(sel + '.cell-made small')!.textContent).toContain(
      '36',
    );
    input(field(sel + '.stoppage'), '1', true);
    expect(net()).toContain('-6');
    expect(editor['current']().free.echoling).toBe(1);
    editor['save']();
    editor['setLocal']('machines', 'attar', 0);
    expect(editor['district']().idle?.['attar']).toBe(0);
    editor['load']();
    expect(editor['district']().idle?.['attar']).toBe(1);
    editor['idleMachines']('component', 1);
    expect(editor['district']().idle?.['component']).toBe(0);
    assertPlan(data, editor['plan']());
  });

  it('shows shortages, conflicting housing priorities and upstream stock risk without applying them to jobs', () => {
    f.detectChanges();
    editor['example']('partialHome');
    f.detectChanges();
    expect(root.querySelector('.place-scenario')!.textContent).toContain(
      '10/15',
    );
    expect(root.querySelector('.home-supply .warn')!.textContent).toContain(
      '0 / 6',
    );
    editor['setHomes']('wanderer', 1);
    f.detectChanges();
    expect(root.querySelectorAll('.place-scenario').length).toBe(2);
    expect(root.querySelectorAll('.place-scenario')[1].textContent).toContain(
      '8/20',
    );
    editor['setLocal']('machines', 'attar', 1);
    f.detectChanges();
    expect(root.querySelector('.places small.warn')).not.toBeNull();
    expect(editor['district']().population.echoling).toBe(25);
  });

  it('shows a strict supply bound below one full home and upstream risk on truck endpoints', () => {
    f.detectChanges();
    editor['example']('empty');
    editor['tab']('production', 'pillars');
    editor['edit']((p) => {
      p.sites['rift'].supply = { attar: 6 };
      p.sites['pillars'].homes = { starter: 2 };
      p.sites['pillars'].supply = { attar: 0.098 };
      p.routes = [
        {
          truck: 1,
          slots: 1,
          from: 'rift',
          to: 'pillars',
          seconds: 61,
          item: 'attar',
        },
      ];
    });
    f.detectChanges();
    expect(root.querySelector('.home-supply')!.textContent).toContain(
      '<6 / 12',
    );
    expect(root.querySelector('.place-scenario')!.textContent).toContain(
      '0/10',
    );
    editor['edit']((p) => {
      p.sites['rift'].supply = {};
      p.sites['rift'].machines = { attar: 1 };
      p.sites['pillars'].homes = { starter: 1 };
      p.sites['pillars'].supply = {};
      p.routes[0].seconds = 60;
    });
    assertPlan(data, editor['plan']());
    editor['tab']('routes');
    f.detectChanges();
    const ends = root.querySelectorAll<HTMLElement>(
      '[data-truck="1"] .nets span',
    );
    expect(ends.length).toBe(2);
    expect(ends[0].textContent).toContain('+12 →');
    expect(ends[1].textContent).toContain('-6 →');
    for (const end of Array.from(ends)) {
      expect(end.querySelector('small.warn')).not.toBeNull();
    }
  });

  it('keeps manual demand separate when counting, pausing, reducing and refilling homes', () => {
    f.detectChanges();
    editor['example']('empty');
    editor['tab']('production', 'rift');
    f.detectChanges();
    const level = root.querySelectorAll<HTMLElement>('.home-type')[2];
    const count = level.querySelector('input')!;
    input(count, '3', true);
    editor['setLocal']('demand', 'wine', 0.075);
    f.detectChanges();
    input(
      level.querySelectorAll<HTMLInputElement>('.pause input')[4],
      '2',
      true,
    );
    expect(editor['current']().balances['wine'].demand).toBe(6.075);
    expect(editor['capacity']()).toEqual({ echoling: 0, songseeker: 52 });
    expect(editor['district']().population.songseeker).toBe(40);
    editor['fillHomes']();
    expect(editor['district']().population).toEqual({
      echoling: 15,
      songseeker: 52,
    });
    input(count, '1', true);
    expect(editor['district']().paused?.['wanderer']['wine']).toBe(1);
    expect(editor['current']().balances['wine'].demand).toBe(0.075);
    editor['undo']();
    expect(editor['district']().paused?.['wanderer']['wine']).toBe(2);
    editor['setHomes']('wanderer', 9999);
    expect(editor['canFillHomes']()).toBeFalse();
    editor['fillHomes']();
    expect(editor['district']().population.songseeker).toBe(52);
    assertPlan(data, editor['plan']());
  });

  it('keeps optional facility limits local and applies one research level across sites', () => {
    f.detectChanges();
    const mine = editor['limits']().find((l) => l.id === 'mine')!;
    const farm = editor['limits']().find((l) => l.id === 'planter')!;
    expect(mine.limit).toBeUndefined();
    expect(farm.proposal).toBe(30);
    expect(root.querySelectorAll('.limit-group .plot').length).toBe(3);
    editor['setLimit']('planter', 0);
    expect(editor['current']().overLimit).toBe(10);
    editor['setLimit']('planter');
    expect(editor['current']().overLimit).toBe(0);
    editor['focus'].set('rift');
    f.detectChanges();
    expect(editor['limits']().find((l) => l.id === 'mine')!.proposal).toBe(10);
    expect(editor['summary']().gearPerHour).toBe(60);
    const levels = root.querySelectorAll<HTMLButtonElement>('.cycles button');
    expect(levels.length).toBe(3);
    expect(levels[2].getAttribute('aria-pressed')).toBe('true');
    levels[1].click();
    f.detectChanges();
    expect(editor['summary']().gearPerHour).toBe(45);
    expect(editor['plan']().researchLevel).toBe(2);
    expect(editor['research']()).toBe(150);
    levels[1].click();
    editor['undo']();
    expect(editor['plan']().researchLevel).toBe(3);
    editor['focus'].set('pillars');
    editor['inspect']('component');
    f.detectChanges();
    expect(root.querySelectorAll('.adjust input').length).toBe(1);
    expect(field('.adjust').getAttribute('aria-label')).toBe(
      editor['t']('jobs'),
    );
    expect(editor['lab']().seconds).toBe(120);
    expect(editor['lab']().quantity).toBe(1);
    expect(editor['lab']().inputs).toEqual({});
    editor['coefficient']('seconds', 10);
    editor['coefficient']('quantity', 2);
    expect(editor['plan']().changes).toEqual({});
    editor['coefficient']('jobs', 2);
    editor['coefficient']('role', 'echoling');
    expect(editor['lab']().role).toBe('echoling');
    editor['setLocal']('vacancies', 'component', 2);
    expect(editor['summary']().gearPerHour).toBe(0);
    editor['resetRecipe']();
    expect(editor['district']().vacancies['component']).toBe(0);
    expect(editor['summary']().gearPerHour).toBe(60);
    expect(editor['lab']().jobs).toBe(0);
    editor['inspect']('gold');
    f.detectChanges();
    expect(root.querySelector('[data-node="crystal"]')).not.toBeNull();
    expect(root.querySelector('[data-node="harmonium"]')).not.toBeNull();
    editor['inspect']('harmonium');
    f.detectChanges();
    expect(root.querySelector('.catalog')!.textContent).toContain('130');
    expect(root.querySelector('.catalog')!.textContent).toContain(
      'V51 04:24.60',
    );
  });

  it('shows regional research for 317 people, including residents at sites without a lab', () => {
    f.detectChanges();
    editor['example']('research');
    expect(editor['plan']().researchLevel).toBe(1);
    expect(editor['summary']().gearPerHour).toBe(30);
    editor['focus'].set('rift');
    editor['setLocal']('population', 'echoling', 282);
    editor['setResearchLevel'](2);
    editor['tab']('economy', 'pillars');
    f.detectChanges();
    expect(editor['residents']()).toBe(317);
    expect(editor['summary']().gearPerHour).toBe(45);
    expect(
      Array.from(root.querySelectorAll('.cell-research'), (el) =>
        el.textContent.trim(),
      ),
    ).toEqual(['150%', '150%', '150%']);
    expect(editor['labCount']()).toBe(1);
    const live = (): string =>
      root.querySelector('tr[data-frame=""] .lab-speed')!.textContent.trim();
    expect(live()).toBe(editor['t']('lab') + ' 150%');
    editor['setResearchLevel'](3);
    f.detectChanges();
    expect(live()).toBe(editor['t']('lab') + ' 199.25%');
    expect(editor['summary']().gearPerHour).toBe(59.775);
    editor['edit']((p) => {
      for (const d of Object.values(p.sites))
        d.population = { echoling: 0, songseeker: 0 };
    });
    f.detectChanges();
    expect(live()).toBe(editor['t']('lab') + ' 0%');
    expect(editor['summary']().gearPerHour).toBe(0);
  });

  it('shows the hourly conversion only on the original transferred snapshot', () => {
    const initial = structuredClone(data.presets[0].plan);
    initial.sites['pillars'].demand['component'] = 0.996;
    const note = '59.775 per hour / 0.996 per minute';
    f.componentRef.setInput('initial', initial);
    f.componentRef.setInput('transferNote', note);
    storage = JSON.stringify({
      focus: 'rift',
      version: data.version,
      plan: data.presets.find((p) => p.id === 'empty')!.plan,
    });
    f.detectChanges();
    expect(root.textContent).toContain(note);
    editor['load']();
    f.detectChanges();
    expect(root.textContent).not.toContain(note);
    expect(editor['labCount']()).toBe(0);
    editor['undo']();
    f.detectChanges();
    expect(root.textContent).toContain(note);
    editor['tab']('warehouse', 'pillars');
    editor['setLocal']('demand', 'component', 0.75);
    f.detectChanges();
    expect(root.textContent).not.toContain(note);
    editor['example']('research');
    f.detectChanges();
    expect(root.textContent).not.toContain(note);
  });

  it('round-trips fractional housing demands through local storage and a compressed link', async () => {
    f.detectChanges();
    editor['example']('empty');
    editor['setLocal']('demand', 'attar', 0.137);
    editor['addHomes'](0);
    editor['setHomes']('lodge', 3);
    editor['pauseHomes']('lodge', 'attar', 1);
    editor['setLimit']('planter', 2);
    expect(editor['current']().balances['attar'].demand).toBe(18.137);
    expect(editor['district']().demand['attar']).toBe(6.137);
    editor['save']();
    expect(editor['notice']()).toBe('saved');
    const saved = storage ?? '';
    expect(JSON.parse(saved).version).toBe(data.version);
    editor['example']('tutorial');
    editor['load']();
    expect(editor['district']().demand['attar']).toBe(6.137);
    expect(editor['current']().balances['attar'].demand).toBe(18.137);
    expect(editor['district']().facilityLimits).toEqual({ planter: 2 });
    const copy = spyOn(navigator.clipboard, 'writeText').and.resolveTo();
    await editor['share']();
    const url = new URL(copy.calls.mostRecent().args[0]);
    expect(url.hash).toMatch(/^#gpm-/);
    expect(url.search).toBe('');
    const decoded = await TestBed.inject(Compression).inflate(
      url.hash.slice(5),
    );
    expect(decoded).toBe(saved);
    copy.and.rejectWith(new Error('denied'));
    await editor['share']();
    expect(editor['link']()).toBe(url.href);
    editor['example']('five');
    expect(editor['link']()).toBe('');
    spyOn(TestBed.inject(Compression), 'deflate').and.rejectWith(
      new Error('codec'),
    );
    await editor['share']();
    expect(editor['notice']()).toBe('shareFailed');
    editor['setLocal']('population', 'echoling', -1);
    editor['save']();
    expect(editor['notice']()).toBe('saveFailed');
    expect(storage).toBe(saved);
  });

  it('rejects untagged and outdated manual plans without replacing a current plan or writing storage', async () => {
    const saved = { plan: data.presets[2].plan, focus: 'rift' };
    const raw = JSON.stringify({ ...saved, version: '2.0-preview.20261227' });
    storage = raw;
    f.detectChanges();
    expect(editor['notice']()).toBe('badSave');
    expect(editor['plan']()).toBe(data.presets[0].plan);
    expect(storage).toBe(raw);
    editor['example']('empty');
    const current = editor['plan']();
    storage = JSON.stringify(saved);
    editor['load']();
    expect(editor['notice']()).toBe('badSave');
    expect(editor['plan']()).toBe(current);
    spyOn(TestBed.inject(Compression), 'inflate').and.resolveTo(raw);
    fragment.next('gpm-stale');
    await Promise.resolve();
    expect(editor['notice']()).toBe('badShare');
    expect(editor['plan']()).toBe(data.presets[0].plan);
    expect(storage).toBe(JSON.stringify(saved));
  });

  it('does not show stale success or manual links after a clipboard prompt', async () => {
    f.detectChanges();
    spyOn(TestBed.inject(Compression), 'deflate').and.resolveTo('url');
    const copy = spyOn(navigator.clipboard, 'writeText');
    for (const denied of [false, true]) {
      const pending = Promise.withResolvers<undefined>();
      copy.and.returnValue(pending.promise);
      const task = editor['share']();
      await Promise.resolve();
      editor['example']('tutorial');
      if (denied) pending.reject(new Error('denied'));
      else pending.resolve(undefined);
      await task;
      expect(editor['link']()).toBe('');
      expect(editor['notice']()).toBe('');
    }
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it('keeps corrupted storage from replacing a valid plan', () => {
    storage = 'bad';
    f.detectChanges();
    expect(editor['notice']()).toBe('badSave');
    const original = editor['plan']();
    storage = JSON.stringify({
      plan: original,
      focus: 'invalid',
      version: data.version,
    });
    editor['load']();
    expect(editor['notice']()).toBe('badSave');
    expect(editor['plan']()).toBe(original);
    storage = JSON.stringify({
      plan: data.presets[1].plan,
      focus: 'rift',
      version: data.version,
    });
    fragment.next('bad');
    expect(editor['notice']()).toBe('badShare');
    fragment.next(null);
    expect(editor['focus']()).toBe('rift');
    expect(editor['plan']()).toEqual(data.presets[1].plan);
  });

  it('does not copy a link after the user has changed the plan', async () => {
    f.detectChanges();
    const pending = Promise.withResolvers<string>();
    spyOn(TestBed.inject(Compression), 'deflate').and.returnValue(
      pending.promise,
    );
    const copy = spyOn(navigator.clipboard, 'writeText');
    const sharing = editor['share']();
    editor['example']('empty');
    pending.resolve('old');
    await sharing;
    expect(copy).not.toHaveBeenCalled();
    expect(editor['link']()).toBe('');
  });

  it('leaves the current plan intact on stale controls and missing saves', () => {
    f.detectChanges();
    const current = editor['plan']();
    editor['undo']();
    editor['example']('unknown');
    editor['load']();
    expect(editor['notice']()).toBe('badSave');
    expect(editor['plan']()).toBe(current);
    editor['changeRoute'](8, { slots: 2 });
    expect(editor['plan']()).toEqual(current);
    editor['example']('empty');
    editor['addHomes'](0);
    expect(editor['district']().demand['attar']).toBe(6);
    editor['setLocal']('vacancies', 'attar', 1);
    expect(editor['district']().vacancies['attar']).toBe(0);
    editor['inspect']('future');
    expect(editor['formula']()).toEqual(data.recipes[0]);
    editor['resetRecipe']();
    assertPlan(data, editor['plan']());
  });

  describe('background optimization', () => {
    let worker: jasmine.SpyObj<Worker>;
    let original: PropertyDescriptor;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(window, 'Worker')!;
      worker = jasmine.createSpyObj<Worker>('worker', [
        'postMessage',
        'terminate',
      ]);
      Object.defineProperty(window, 'Worker', {
        configurable: true,
        value: function () {
          return worker;
        },
      });
      f.detectChanges();
      editor['example']('empty');
      editor['setLocal']('demand', 'attar', 6);
    });

    afterEach(() => {
      Object.defineProperty(window, 'Worker', original);
    });

    function reply(result: unknown): void {
      worker.onmessage!(new MessageEvent('message', { data: result }));
    }

    it('applies a checked plan once and allows undo', async () => {
      const input = editor['plan']();
      const next = structuredClone(input);
      next.sites['pillars'].machines = { orchid: 1, attar: 1 };
      const pending = editor['solve'](true);
      expect(editor['busy']()).toBeTrue();
      expect(worker.postMessage).toHaveBeenCalledWith({
        plan: input,
        data,
        autoRoutes: true,
        wasmUrl: new URL('glpk.all.wasm', document.baseURI).href,
      });
      reply({ status: 'optimal', plan: next });
      await pending;
      expect(editor['notice']()).toBe('optimal');
      expect(editor['comparison']()).toContain(['jobs', 0, 6]);
      expect(editor['comparison']()).toContain(['score', 0, 6]);
      f.detectChanges();
      expect(root.querySelector('.comparison')!.textContent).toContain('0 → 6');
      expect(editor['busy']()).toBeFalse();
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(editor['plan']()).toEqual(next);
      editor['undo']();
      expect(editor['plan']()).toEqual(input);
    });

    it('refuses incomplete, unsupplied, unstaffed and disconnected plans', async () => {
      const prev = editor['plan']();
      const next = structuredClone(prev);
      const site = next.sites['pillars'];
      const rejected = async (plan: unknown): Promise<void> => {
        const pending = editor['solve'](false);
        reply({ status: 'feasible', plan });
        await pending;
        expect(editor['notice']()).toBe('error');
        expect(editor['busy']()).toBeFalse();
        expect(editor['plan']()).toBe(prev);
      };
      await rejected({});
      await rejected(next);
      site.demand = {};
      site.machines = { orchid: 40 };
      await rejected(next);
      site.machines = { wine: 1 };
      await rejected(next);
      site.machines = { orchid: 1 };
      site.idle = { orchid: 1 };
      await rejected(next);
      delete site.idle;
      site.vacancies = { orchid: 1 };
      await rejected(next);
      const pending = editor['solve'](false);
      reply({ status: 'infeasible' });
      await pending;
      expect(editor['notice']()).toBe('infeasible');
      expect(editor['plan']()).toBe(prev);
    });

    it('starts an edit on the applied plan when a number received focus during the solve', async () => {
      editor['edit']((p) => {
        const d = p.sites['pillars'];
        d.machines = { orchid: 1, attar: 2 };
        d.vacancies = { attar: 1 };
        d.idle = { attar: 1 };
      });
      f.detectChanges();
      const next = structuredClone(editor['plan']());
      const d = next.sites['pillars'];
      d.machines = { orchid: 1, attar: 1 };
      d.vacancies = {};
      delete d.idle;
      const pending = editor['solve'](true);
      const el = field('[data-item="attar"] .cell-demand');
      el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      reply({ status: 'optimal', plan: next });
      await pending;
      f.detectChanges();
      expect(editor['plan']()).toEqual(next);
      input(el, '7');
      input(el, '7.5', true);
      expect(editor['district']().machines).toEqual(d.machines);
      expect(editor['district']().vacancies).toEqual({});
      expect(editor['district']().idle).toBeUndefined();
      expect(editor['district']().demand['attar']).toBe(7.5);
      el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      editor['undo']();
      expect(editor['plan']()).toEqual(next);
    });

    it('keeps edits made while running or while a message is queued', async () => {
      const first = editor['solve'](false);
      editor['setLocal']('demand', 'attar', 17);
      await first;
      expect(editor['notice']()).toBe('');
      expect(editor['busy']()).toBeFalse();
      const second = editor['solve'](false);
      reply({ status: 'timeout' });
      editor['setLocal']('demand', 'attar', 25);
      await second;
      expect(editor['notice']()).toBe('');
      expect(editor['district']().demand['attar']).toBe(25);
      expect(worker.terminate).toHaveBeenCalledTimes(2);
    });

    it('reports worker and message failures without changing the plan', async () => {
      const prev = editor['plan']();
      const first = editor['solve'](true);
      worker.onerror!(new ErrorEvent('error'));
      await first;
      expect(editor['notice']()).toBe('error');
      worker.postMessage.and.throwError('Cannot clone');
      await editor['solve'](true);
      expect(editor['notice']()).toBe('error');
      expect(editor['plan']()).toBe(prev);
      expect(worker.terminate).toHaveBeenCalledTimes(2);
    });

    it('times out a stalled worker and does not start a cancelled request', async () => {
      const plan = editor['plan']();
      const controller = new AbortController();
      jasmine.clock().install();
      try {
        const job = runOptimization(data, plan, true, controller.signal);
        jasmine.clock().tick(8001);
        expect(await job).toEqual({ status: 'timeout' });
        controller.abort();
        await expectAsync(
          runOptimization(data, plan, true, controller.signal),
        ).toBeRejected();
        expect(worker.postMessage).toHaveBeenCalledTimes(1);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
      } finally {
        jasmine.clock().uninstall();
      }
    });
  });

  it('accepts only the latest link after two same-page navigations', async () => {
    const pending = Promise.withResolvers<string>();
    const inflate = spyOn(
      TestBed.inject(Compression),
      'inflate',
    ).and.returnValues(
      pending.promise,
      Promise.resolve(
        JSON.stringify({
          plan: data.presets[1].plan,
          focus: 'rift',
          version: data.version,
        }),
      ),
    );
    fragment.next('gpm-first');
    f.detectChanges();
    expect(editor['restoring']()).toBeTrue();
    fragment.next('gpm-second');
    await Promise.resolve();
    expect(editor['notice']()).toBe('received');
    expect(editor['restoring']()).toBeFalse();
    pending.resolve(
      JSON.stringify({ plan: data.presets[0].plan, focus: 'pillars' }),
    );
    await pending.promise;
    expect(editor['focus']()).toBe('rift');
    expect(inflate).toHaveBeenCalledTimes(2);
  });
});

describe('Gypsosia catalog loading', () => {
  it('offers retry on malformed data and restores the manual share with the validated replacement', async () => {
    TestBed.configureTestingModule({ imports: [TestModule, Gypsosia] });
    Object.defineProperty(TestBed.inject(ActivatedRoute), 'queryParams', {
      value: new BehaviorSubject({ v: '12' }),
      configurable: true,
    });
    Object.defineProperty(TestBed.inject(ActivatedRoute), 'fragment', {
      value: new BehaviorSubject('gpm-manual'),
      configurable: true,
    });
    const inflate = spyOn(TestBed.inject(Compression), 'inflate').and.resolveTo(
      JSON.stringify({
        plan: sample.presets[0].plan,
        focus: 'rift',
        version: sample.version,
      }),
    );
    const f = TestBed.createComponent(Gypsosia);
    const http = TestBed.inject(HttpTestingController);
    f.detectChanges();
    const url = 'data/aef/gypsosia.json';
    http.expectOne(url).flush({});
    await f.whenStable();
    f.detectChanges();
    const node = f.nativeElement as HTMLElement;
    expect(node.querySelector('[role="alert"]')).not.toBeNull();
    expect(node.querySelector('a')!.getAttribute('href')).toBe('/');
    node.querySelector('button')!.click();
    f.detectChanges();
    http.expectOne(url).flush(structuredClone(sample));
    await f.whenStable();
    f.detectChanges();
    expect(node.querySelector('lab-gypsosia-editor')).not.toBeNull();
    expect(node.querySelector('lab-gypsosia-planner')).toBeNull();
    expect(inflate).toHaveBeenCalledOnceWith('manual');
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(
      true,
    );
    node.querySelector<HTMLButtonElement>('button.back')!.click();
    expect(navigate).toHaveBeenCalledOnceWith([], {
      queryParamsHandling: 'preserve',
      replaceUrl: true,
    });
  });
});
