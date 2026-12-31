import { Dialog } from '@angular/cdk/dialog';
import { ApplicationRef } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';

import sample from '/public/data/aef/gypsosia.json';
import zh from '/public/endfield/i18n/zh.json';
import { Select } from '~/components/select/select';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { Compression } from '~/state/router/compression';
import { SettingsStore } from '~/state/settings/settings-store';
import { mockModI18n } from '~/tests/mocks/data';
import { TestModule } from '~/tests/test-module';
import { Translate } from '~/translate/translate';

import { goalBase, type Goals, initialGoals } from './goals';
import { type Plan, type Region } from './model';
import { type OptimizationRequest } from './optimizer-client';
import { Planner } from './planner';
import { assertRegion } from './validate';

describe('Gypsosia goal screen', () => {
  const key = 'aef.gypsosia.goals.v1';
  let f: ComponentFixture<Planner>;
  let planner: Planner;
  let data: Region;
  let root: HTMLElement;
  let stored: string | null;
  let fragment: BehaviorSubject<string | null>;
  let savedWorker: PropertyDescriptor;
  let workers: jasmine.SpyObj<Worker>[];
  let respond: (message: OptimizationRequest, worker: Worker) => void;

  function finish(worker: Worker, result: unknown): void {
    worker.onmessage!(new MessageEvent('message', { data: result }));
  }

  beforeEach(() => {
    const raw: unknown = structuredClone(sample);
    assertRegion(raw);
    data = raw;
    stored = null;
    spyOn(Storage.prototype, 'getItem').and.callFake((name: string) =>
      name === key ? stored : null,
    );
    spyOn(Storage.prototype, 'setItem').and.callFake(
      (name: string, value: string) => {
        if (name === key) stored = value;
      },
    );
    savedWorker = Object.getOwnPropertyDescriptor(window, 'Worker')!;
    workers = [];
    respond = (_, w): void => {
      finish(w, { status: 'infeasible' });
    };
    Object.defineProperty(window, 'Worker', {
      configurable: true,
      value: function () {
        const w = jasmine.createSpyObj<Worker>('worker', [
          'postMessage',
          'terminate',
        ]);
        workers.push(w);
        w.postMessage.and.callFake((message: OptimizationRequest) => {
          respond(message, w);
        });
        return w;
      },
    });
    TestBed.configureTestingModule({ imports: [TestModule, Planner] });
    fragment = new BehaviorSubject<string | null>(null);
    Object.defineProperties(TestBed.inject(ActivatedRoute), {
      fragment: { value: fragment, configurable: true },
      queryParams: {
        value: new BehaviorSubject({ gpFrom: 'list', v: '12' }),
        configurable: true,
      },
    });
    TestBed.inject(PreferencesStore).apply({ language: 'zh' });
    TestBed.inject(SettingsStore)['modI18nResource'].set(mockModI18n);
    f = TestBed.createComponent(Planner);
    planner = f.componentInstance;
    f.componentRef.setInput('data', data);
    root = f.nativeElement;
  });
  afterEach(() => {
    f.destroy();
    Object.defineProperty(window, 'Worker', savedWorker);
  });

  function localSalve(g: Goals): Plan {
    const p = goalBase(data, g);
    p.sites['rift'].machines = { fruit: 1, salve: 2 };
    p.sites['rift'].demand = { salve: g.targets[0].amount };
    return p;
  }
  function button(selector: string): HTMLButtonElement {
    return root.querySelector<HTMLButtonElement>(selector)!;
  }

  function openPicker(selector: string): HTMLElement {
    button(selector).click();
    TestBed.inject(ApplicationRef).tick();
    return document.querySelector<HTMLElement>('lab-goal-picker')!;
  }

  function pick(item: string, selector = '.product'): void {
    openPicker(selector)
      .querySelector<HTMLButtonElement>('[data-item="' + item + '"]')!
      .click();
    f.detectChanges();
  }

  it('starts with one goal, hides manual controls, and offers settlement and production goals', () => {
    f.detectChanges();
    expect(root.querySelectorAll('.goal').length).toBe(1);
    expect(
      root
        .querySelector('header[labHeader] a:not([target])')!
        .getAttribute('href'),
    ).toBe('/aef/list?v=12');
    expect(root.querySelector('lab-gypsosia-editor')).toBeNull();
    const controls = f.debugElement
      .query(By.css('.settings'))
      .queryAll(By.directive(Select));
    expect(controls.length).toBe(5);
    expect(controls[1].injector.get(Select).options().length).toBe(9);
    const picker = openPicker('.product');
    expect(picker.querySelector('button[data-item="catalyst"]')).toBeNull();
    expect(
      picker.querySelector('button[data-item="crystal"] small'),
    ).not.toBeNull();
    expect(picker.querySelector('button[data-item="salve"] small')).toBeNull();
    expect(picker.querySelectorAll('button[data-item]').length).toBe(
      data.items.filter((i) => i.freight).length + 9,
    );
    expect(planner['goals']().targets).toEqual([
      { item: 'component', site: '', amount: 45 },
    ]);
    picker
      .querySelector<HTMLButtonElement>('[data-item="echolingHomes"]')!
      .click();
    f.detectChanges();
    planner['edit'](0, { site: 'pillars' });
    expect(planner['goals']().targets[0].amount).toBe(1);
    planner['toggleSite']('pillars');
    expect(planner['goals']().sites).toContain('pillars');
    pick('component');
    expect(planner['goals']().targets).toEqual([
      { item: 'component', site: '', amount: 45 },
    ]);
    planner['toggleSite']('pillars');
    expect(planner['goals']().sites).not.toContain('pillars');
    pick('population', '.add');
    expect(planner['goals']().targets[1].amount).toBe(120);
    expect(JSON.parse(stored!)).toEqual(planner['goals']());
  });

  it('keeps rapid limit edits and settlement changes made before the next render', () => {
    f.detectChanges();
    button('#gy-resource-limits').click();
    f.detectChanges();
    const field = (id: string): HTMLInputElement =>
      root.querySelector(`[data-limit="${id}"] [data-site="rift"] input`)!;
    function enter(id: string, value: string): void {
      const input = field(id);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    enter('planter', '10');
    f.detectChanges();
    planner['toggleSite']('pillars');
    enter('planter', '1');
    enter('planter', '10');
    enter('orchid', '0');
    enter('fruit', '6.001');
    f.detectChanges();
    expect(planner['goals']().sites).toEqual(['rift', 'citadel']);
    expect(planner['goals']().facilityLimits).toEqual({
      rift: { planter: 10 },
    });
    expect(planner['goals']().resourceLimits).toEqual({
      rift: { orchid: 0, fruit: 6.001 },
    });
    enter('thorns', '0');
    button('lab-gypsosia-resources .actions > button:last-child').click();
    f.detectChanges();
    expect(field('thorns').value).toBe('');
    expect(planner['goals']().resourceLimits).toEqual({});
    expect(planner['goals']().facilityLimits).toEqual({});
  });

  it('never saves an invalid edit or starts a worker for an impossible research order', async () => {
    f.detectChanges();
    planner['edit'](0, { item: 'component', site: '', amount: 45.001 });
    planner['change']({ researchLevel: 2 });
    f.detectChanges();
    await f.whenStable();
    expect(planner['issue']()).toBe('capacityExceeded');
    const last = stored;
    planner['edit'](0, { amount: 0 });
    f.detectChanges();
    expect(planner['issue']()).toBe('invalid');
    expect(stored).toBe(last);
    expect(button('.share').disabled).toBeTrue();
    planner['remove'](0);
    f.detectChanges();
    await f.whenStable();
    expect(planner['issue']()).toBe('empty');
    expect(workers).toEqual([]);
    button('.status button').click();
    expect(planner['goals']().targets).toEqual(initialGoals(data).targets);
    expect(planner['goals']().researchLevel).toBe(2);
  });

  it('offers a locally obtainable example after removing the only order at the Pillars', async () => {
    TestBed.inject(Translate)['httpData'].set(zh);
    f.detectChanges();
    planner['change']({
      sites: ['pillars'],
      targets: [{ item: 'salve', site: '', amount: 24 }],
    });
    f.detectChanges();
    await f.whenStable();
    expect(planner['issue']()).toBe('needFruit');
    planner['remove'](0);
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    const sample = button('.status button');
    expect(sample.textContent).toContain(planner['ui']().item('attar'));
    sample.click();
    expect(planner['goals']().targets).toEqual([
      { item: 'attar', amount: 24, site: '' },
    ]);
    expect(planner['goals']().sites).toEqual(['pillars']);
    planner['change']({ sites: ['rift', 'pillars'], trucks: 0 });
    planner['example']();
    expect(planner['goals']().targets).toEqual([
      { item: 'component', amount: 45, site: '' },
    ]);
    expect(planner['goals']().trucks).toBe(0);
  });

  it('distinguishes additional goods from overlapping headcounts when switching targets', () => {
    f.detectChanges();
    const choose = (item: string, index = -1): void => {
      planner['select'](item, index);
    };
    planner['edit'](0, { item: 'salve', amount: 24, site: 'pillars' });
    choose('salve');
    expect(planner['goals']().targets[1]).toEqual({
      item: 'salve',
      site: '',
      amount: 12,
    });
    expect(planner['overlapping']()).toBeTrue();
    choose('robe', 1);
    expect(planner['overlapping']()).toBeFalse();
    choose('population', 0);
    expect(planner['goals']().targets[0].site).toBe('pillars');
    expect(planner['overlapping']()).toBeFalse();
    choose('echoling', 1);
    expect(planner['overlapping']()).toBeTrue();
    choose('dust');
    expect(planner['goals']().targets[2]).toEqual({
      item: 'dust',
      site: '',
      amount: 360,
    });
    f.detectChanges();
    const before = stored;
    const language = TestBed.inject(PreferencesStore);
    language.apply({ language: 'en' });
    f.detectChanges();
    expect(language.language()).toBe('en');
    expect(
      openPicker('.add').querySelector('button[data-item="salve"]')
        ?.textContent,
    ).toContain('Salve');
    TestBed.inject(Dialog).closeAll();
    language.apply({ language: 'zh' });
    f.detectChanges();
    expect(language.language()).toBe('zh');
    expect(stored).toBe(before);
  });

  it('terminates a running worker immediately if the last goal disappears', async () => {
    const started = Promise.withResolvers<Worker>();
    respond = (_, w): void => {
      started.resolve(w);
    };
    f.detectChanges();
    const active = await started.promise;
    planner['remove'](0);
    f.detectChanges();
    await f.whenStable();
    expect(active.terminate).toHaveBeenCalledTimes(1);
    expect(workers.length).toBe(1);
    expect(planner['issue']()).toBe('empty');
    expect(planner['build']()).toBeUndefined();
  });

  it('discards a late worker reply and copies a checked solution into the manual editor', async () => {
    const started = Promise.withResolvers<Worker>();
    let sent: OptimizationRequest | undefined;
    respond = (job, w): void => {
      if (!('goals' in job)) throw new Error('Expected automatic job');
      if (!sent) {
        sent = job;
        started.resolve(w);
      } else finish(w, { status: 'feasible', plan: localSalve(job.goals) });
    };
    f.detectChanges();
    const first = await started.promise;
    planner['edit'](0, { item: 'salve', amount: 1, site: 'rift' });
    planner['edit'](0, { amount: 12 });
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(workers.length).toBe(2);
    expect(workers[1].terminate).toHaveBeenCalledTimes(1);
    finish(first, { status: 'error' });
    expect(planner['build']()?.plan.sites['rift'].demand).toEqual({
      salve: 12,
    });
    expect(root.querySelector('lab-gypsosia-map')).not.toBeNull();
    button('[text="autoGy.chainView"]').click();
    f.detectChanges();
    expect(root.querySelector('lab-gypsosia-flow')).not.toBeNull();
    expect(workers.length).toBe(2);
    root.querySelector<HTMLElement>('lab-factory-panel [role=tab]')!.click();
    f.detectChanges();
    expect(root.querySelectorAll('.machines tbody tr').length).toBe(2);
    const before = stored;
    button('.manual').click();
    f.detectChanges();
    expect(root.querySelector('lab-gypsosia-editor')).not.toBeNull();
    planner['draft']()!.sites['rift'].machines = {};
    button('button.back').click();
    f.detectChanges();
    expect(planner['manual']()).toBeFalse();
    expect(planner['build']()?.plan.sites['rift'].machines).toEqual({
      fruit: 1,
      salve: 2,
    });
    expect(stored).toBe(before);
  });

  it('keeps fractional hourly targets out of the manual per-minute rounding gap', async () => {
    respond = (job, w): void => {
      if (!('goals' in job)) throw new Error('Expected automatic job');
      finish(w, { status: 'feasible', plan: goalBase(data, job.goals) });
    };
    f.detectChanges();
    planner['edit'](0, { item: 'component', site: '', amount: 33.749 });
    f.detectChanges();
    await f.whenStable();
    planner['openManual']();
    expect(planner['draft']()!.sites['pillars'].demand).toEqual({
      component: 0.562,
    });
    expect(planner['transferNote']()).toBeTruthy();
    expect(planner['build']()!.plan.sites['pillars'].demand).toEqual({});
  });

  it('explains unreachable inputs and suppresses invalid solutions', async () => {
    f.detectChanges();
    planner['change']({
      trucks: 0,
      targets: [{ item: 'salve', site: 'pillars', amount: 24 }],
    });
    f.detectChanges();
    await f.whenStable();
    expect(planner['issue']()).toBe('needFruit');
    planner['change']({
      sites: ['pillars'],
      targets: [{ item: 'wine', amount: 12, site: '' }],
    });
    f.detectChanges();
    await f.whenStable();
    expect(planner['issue']()).toBe('needCitadel');
    respond = (_, w): void => {
      finish(w, {
        status: 'feasible',
        plan: goalBase(data, planner['goals']()),
      });
    };
    planner['change'](initialGoals(data));
    f.detectChanges();
    await f.whenStable();
    expect(planner['build']()).toBeUndefined();
    expect(planner['issue']()).toBe('error');
  });

  it('reads valid shares without replacing the saved plan and ignores stale decompression', async () => {
    const saved = { ...initialGoals(data), trucks: 5 };
    stored = JSON.stringify(saved);
    f.detectChanges();
    expect(planner['goals']()).toEqual(saved);
    const first = Promise.withResolvers<string>();
    const shared = { ...saved, trucks: 3 };
    spyOn(TestBed.inject(Compression), 'inflate').and.returnValues(
      first.promise,
      Promise.resolve(JSON.stringify(shared)),
    );
    fragment.next('gp2-one');
    fragment.next('gp2-two');
    await Promise.resolve();
    first.resolve(JSON.stringify(initialGoals(data)));
    await first.promise;
    expect(planner['goals']()).toEqual(shared);
    expect(stored).toBe(JSON.stringify(saved));
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(
      true,
    );
    planner['edit'](0, { amount: 46 });
    f.detectChanges();
    expect(navigate).toHaveBeenCalledWith([], {
      queryParamsHandling: 'preserve',
      replaceUrl: true,
    });
    fragment.next(null);
    expect(planner['goals']().targets[0].amount).toBe(46);
  });

  it('keeps malformed local data and broken links separate from usable defaults', async () => {
    stored = '{"targets":[]}';
    f.detectChanges();
    expect(planner['notice']()).toBe('badSave');
    expect(stored).toBe('{"targets":[]}');
    const inflate = spyOn(TestBed.inject(Compression), 'inflate').and.resolveTo(
      'null',
    );
    fragment.next('gp1-obsolete');
    expect(planner['notice']()).toBe('badShare');
    fragment.next('gp3-unsupported');
    fragment.next('gp2-' + 'a'.repeat(12001));
    expect(inflate).not.toHaveBeenCalled();
    fragment.next('gp2-broken');
    await Promise.resolve();
    expect(planner['notice']()).toBe('badShare');
    expect(planner['goals']()).toEqual(initialGoals(data));
    expect(stored).toBe('{"targets":[]}');
  });

  it('shares just the goals and discards an outdated clipboard fallback', async () => {
    f.detectChanges();
    const deflate = spyOn(TestBed.inject(Compression), 'deflate').and.resolveTo(
      'compact',
    );
    const copy = spyOn(navigator.clipboard, 'writeText').and.rejectWith(
      new Error('denied'),
    );
    await planner['share']();
    expect(JSON.parse(deflate.calls.first().args[0])).toEqual(
      initialGoals(data),
    );
    expect(new URL(planner['link']()).hash).toBe('#gp2-compact');
    expect(planner['notice']()).toBe('copyManually');
    const late = Promise.withResolvers<undefined>();
    copy.and.returnValue(late.promise);
    const pending = planner['share']();
    await Promise.resolve();
    planner['edit'](0, { amount: 46 });
    late.resolve(undefined);
    await pending;
    expect(planner['link']()).toBe('');
    expect(planner['notice']()).toBe('');
  });
});
