import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  linkedSignal,
  OnDestroy,
  OnInit,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import {
  faArrowLeft,
  faArrowRightArrowLeft,
  faArrowRotateLeft,
  faCoins,
  faDatabase,
  faFloppyDisk,
  faFolderOpen,
  faIndustry,
  faPlus,
  faShareNodes,
  faTruck,
  faWarehouse,
} from '@fortawesome/free-solid-svg-icons';

import { AccordionModule } from '~/components/accordion/accordion-module';
import { Button } from '~/components/button/button';
import { FormField } from '~/components/form-field/form-field';
import { Select } from '~/components/select/select';
import type { TabData } from '~/components/tabs/tab-data';
import { Tabs } from '~/components/tabs/tabs';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { Compression } from '~/state/router/compression';
import { Translate } from '~/translate/translate';

import { type Balance, budget, roles } from './budget';
import { LimitField } from './limit-field';
import {
  activeHomes,
  available,
  type Formula,
  formulas,
  hostMachines,
  housingCapacity,
  limitedMachines,
  type Name,
  observedLimits,
  type Plan,
  planSize,
  type Reading,
  type Region,
  type Role,
  type Route,
  throughput,
} from './model';
import { goalsPrefix, manualPrefix } from './navigation';
import { runOptimization } from './optimizer-client';
import { Quantity } from './quantity';
import { RegionWorkspace } from './region-workspace';
import { researchPercent, researchPopulation } from './research';
import { assertPlan } from './validate';

type Panel = 'production' | 'warehouse' | 'routes' | 'economy' | 'recipes';
type Change = (plan: Plan) => void;
interface Ingredient {
  item: string;
  machine: string;
  units: number;
  facilities: number;
  estimated: boolean;
  inputs: Ingredient[];
}
const storageKey = 'aef.gypsosia.manual.v3';

@Component({
  selector: 'lab-gypsosia-editor',
  host: {
    style: '--atlas: url("data/aef/gypsosia.webp")',
    '(focusin)': 'beginEdit($event)',
    '(focusout)': 'endEdit()',
    '[attr.inert]': 'restoring() ? "" : null',
  },
  imports: [
    FormsModule,
    NgTemplateOutlet,
    AccordionModule,
    Button,
    FormField,
    Select,
    Tabs,
    Quantity,
    LimitField,
    RegionWorkspace,
  ],
  templateUrl: './editor.html',
  styleUrls: [
    './editor.css',
    './ledger.css',
    './dispatch.css',
    './truck-colors.css',
    './chain.css',
    './housing.css',
    './mobile.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Editor implements OnInit, OnDestroy {
  readonly data = input.required<Region>();
  readonly initial = input<Plan>();
  readonly transferNote = input('');
  protected readonly transferred = signal<Plan | undefined>(undefined);
  readonly leave = output();
  private readonly translate = inject(Translate);
  private readonly prefs = inject(PreferencesStore);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private navigation = 0;
  private sharing = 0;
  private readonly compression = inject(Compression);
  private job?: AbortController;
  private inputGroup = false;
  private grouped = false;
  protected readonly restoring = signal(false);
  protected readonly expanded = window.matchMedia('(min-width: 781px)').matches;
  protected readonly chinese = computed(() => this.prefs.language() === 'zh');

  // Group keystrokes in a single numeric field into one undo operation.
  protected beginEdit(event: FocusEvent): void {
    this.inputGroup =
      event.target instanceof HTMLInputElement &&
      event.target.type === 'number';
    this.grouped = false;
  }
  protected endEdit(): void {
    this.inputGroup = this.grouped = false;
  }

  protected readonly plan = linkedSignal(() => this.data().presets[0].plan);
  protected readonly focus = linkedSignal(() => this.data().presets[0].focus);
  protected readonly preset = linkedSignal(() => this.data().presets[0].id);
  protected readonly presetOptions = computed(() =>
    this.data().presets.map((p) => ({ label: this.name(p.name), value: p.id })),
  );
  protected readonly sample = computed(() =>
    this.data().presets.find((p) => p.id === this.preset()),
  );
  protected readonly selected = signal('salve');
  protected readonly panel = signal<Panel>('production');
  protected readonly panels: TabData<Panel>[] = [
    { label: 'gy.production', value: 'production', faIcon: faIndustry },
    { label: 'gy.warehouse', value: 'warehouse', faIcon: faWarehouse },
    { label: 'gy.routes', value: 'routes', faIcon: faTruck },
    { label: 'gy.economy', value: 'economy', faIcon: faCoins },
    { label: 'gy.recipes', value: 'recipes', faIcon: faDatabase },
  ];
  protected readonly icons = {
    faArrowLeft,
    faArrowRightArrowLeft,
    faArrowRotateLeft,
    faFloppyDisk,
    faFolderOpen,
    faPlus,
    faShareNodes,
  };
  protected readonly roles = roles;
  protected readonly entries = Object.entries<number>;
  private readonly formatter = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 3,
  });
  protected readonly moneyKeys = [
    'balance',
    'threshold',
    'price',
    'purchase',
  ] as const;
  protected readonly formulaKeys = computed(() =>
    this.formula().research
      ? (['jobs'] as const)
      : (['seconds', 'quantity', 'jobs'] as const),
  );
  protected readonly site = computed(() => this.locations()[this.focus()]);
  protected readonly district = computed(() => this.plan().sites[this.focus()]);
  protected readonly summary = computed(() => budget(this.data(), this.plan()));
  protected readonly current = computed(
    () => this.summary().sites[this.focus()],
  );
  protected readonly items = computed(() =>
    Object.fromEntries(this.data().items.map((i) => [i.id, i])),
  );
  protected readonly machines = computed(() =>
    Object.fromEntries(this.data().machines.map((i) => [i.id, i])),
  );
  protected readonly hosts = computed(() => hostMachines(this.data()));
  protected readonly locations = computed(() =>
    Object.fromEntries(this.data().sites.map((i) => [i.id, i])),
  );
  protected readonly freight = computed(() =>
    this.data().items.filter((i) => i.freight),
  );
  protected readonly formulas = computed(() =>
    formulas(this.data(), this.plan()),
  );
  protected readonly formula = computed(
    () =>
      this.formulas().find((f) => f.item === this.selected()) ??
      this.formulas()[0],
  );
  protected readonly groups = [
    'resident',
    'gear',
    'intermediate',
    'construction',
    'raw',
  ];
  protected readonly rows = computed(() =>
    this.groups.flatMap((group) =>
      this.formulas().filter((f) => this.items()[f.item].kind === group),
    ),
  );
  protected readonly notes = computed(() =>
    this.data().observations.filter((o) => o.item === this.selected()),
  );
  protected readonly residentGoods = computed(() =>
    this.data().items.filter((i) => i.kind === 'resident'),
  );
  protected readonly residents = computed(() =>
    researchPopulation(this.plan()),
  );
  protected readonly research = computed(() =>
    researchPercent(this.data(), this.residents(), this.plan().researchLevel),
  );
  protected readonly labCount = computed(() =>
    Object.values(this.plan().sites).reduce(
      (total, d) => total + (d.machines['component'] ?? 0),
      0,
    ),
  );
  protected readonly readings = computed<Reading[]>(() => {
    const here = this.current();
    const live = {
      source: '',
      site: this.focus(),
      researchSpeed: here.lines['component'].count
        ? this.research() / 100
        : undefined,
      balance: this.number(this.plan().treasury.balance),
      income: this.number(this.summary().income),
      population: this.district().population,
      free: here.free,
      shortage: here.shortage,
      products: {
        net: Object.fromEntries(
          this.residentGoods().map(({ id }) => [id, here.balances[id].net]),
        ),
        triangles: [],
      },
    };
    return [
      live,
      ...(this.data().readings ?? []).filter((r) => r.site === live.site),
    ];
  });
  protected readonly gearTarget = signal(50);

  protected readonly consumers = computed(() =>
    this.formulas().filter((f) => f.inputs[this.selected()]),
  );
  // Independent of the saved plan, for checking ingredient ratios at full speed.
  protected readonly chainRate = signal(12);
  protected readonly chain = computed(() => {
    const index = Object.fromEntries(this.formulas().map((f) => [f.item, f]));
    const expand = (f: Formula, units: number): Ingredient => {
      const rounds = units / f.quantity;
      return {
        item: f.item,
        machine: f.machine,
        units,
        facilities: (rounds * f.seconds) / 60,
        estimated: !!f.estimates.length,
        inputs: Object.entries(f.inputs).map(([id, n]) =>
          expand(index[id], rounds * n),
        ),
      };
    };
    return expand(this.formula(), this.chainRate());
  });
  protected readonly previous = signal<
    { plan: Plan; focus: string; preset: string } | undefined
  >(undefined);
  protected readonly notice = signal('');
  protected readonly comparison = computed(() => {
    const original = this.previous()?.plan;
    if (!original || !['optimal', 'feasible'].includes(this.notice()))
      return [];
    const before = planSize(this.data(), original);
    const after = planSize(this.data(), this.plan());
    return [
      ['score', before.score / 10, after.score / 10] as const,
      ['jobs', before.jobs, after.jobs] as const,
      ['truck', before.trucks, after.trucks] as const,
      ['slots', before.slots, after.slots] as const,
      [
        'gear',
        budget(this.data(), original).gearPerHour,
        this.summary().gearPerHour,
      ] as const,
    ];
  });
  protected readonly link = signal('');
  protected readonly busy = signal(false);
  protected readonly fleetRows = computed(() =>
    this.plan().fleet.map((capacity, index) => ({
      truck: index + 1,
      capacity,
      color: this.data().trade.colors[index],
      compartments: Array.from(
        { length: capacity <= 12 ? capacity : 0 },
        (_, i) => i + 1,
      ),
      order: this.plan().routes.find((r) => r.truck === index + 1),
    })),
  );
  protected readonly saved = signal(false);
  protected readonly attached = computed(() =>
    Object.values(this.current().lines)
      .filter((l) => l.disconnected)
      .map((l) => this.machines()[l.recipe.machine].adjacent)
      .filter((id) => id !== undefined),
  );
  protected readonly housing = signal(1);
  protected readonly homes = computed(() => {
    const district = this.district();
    return this.data().housing.levels.map((level) => {
      const count = district.homes?.[level.id] ?? 0;
      const items = Object.entries(level.demand).map(([id, rate]) => {
        const enabled = activeHomes(district, level, id);
        return {
          id,
          rate,
          paused: count - enabled,
          total: enabled * rate,
          estimated: level.estimates.includes(id),
        };
      });
      return { ...level, count, items };
    });
  });
  protected readonly capacity = computed(() =>
    housingCapacity(this.data(), this.district()),
  );
  protected readonly homeRisk = computed(() =>
    Object.values(this.current().balances).some(
      (b) => b.housing > 0 && b.exposed,
    ),
  );
  protected readonly samePlaces = computed(() => {
    const places = this.current().places;
    return roles.every((r) => places.echoling[r] === places.songseeker[r]);
  });
  protected readonly fullPopulation = computed(() => ({
    echoling: this.capacity().echoling + this.data().income.exempt,
    songseeker: this.capacity().songseeker,
  }));
  protected readonly canFillHomes = computed(
    () =>
      this.homes().some((l) => l.count > 0) &&
      roles.every((role) => this.fullPopulation()[role] <= 9999),
  );
  protected readonly limits = computed(() => {
    const site = this.site();
    const observed = observedLimits(site);
    return limitedMachines(this.data(), site).map((id) => {
      const plots = (site.plots ?? []).filter((p) => p.machine === id);
      const count = this.current().facilities[id];
      const limit = this.district().facilityLimits?.[id];
      const proposal = observed[id] ?? 0;
      const research = this.data().recipes.some(
        (f) => f.research && f.machine === id,
      );
      return {
        id,
        plots,
        count,
        limit,
        proposal,
        initial: Math.min(
          9999,
          proposal || (research ? 1 : Math.max(count, 1)),
        ),
      };
    });
  });
  protected readonly lab = computed(
    () => this.current().lines['component'].recipe,
  );
  protected readonly gearTargets = computed(() => {
    const changes: [string, number][] = [];
    for (const [site, b] of Object.entries(this.summary().sites)) {
      const { labTarget, supply, demand, net } = b.balances['component'];
      if (labTarget === undefined || net <= 0) continue;
      if (labTarget > 1e6 || labTarget === supply)
        return { blocked: true, changes };
      if (labTarget > demand) changes.push([site, labTarget]);
    }
    return changes.length ? { blocked: false, changes } : undefined;
  });
  protected readonly hours = signal(0);
  protected readonly projection = computed(() => {
    const { income, after } = this.summary();
    const { threshold, price, purchase } = this.plan().treasury;
    // The input has at most three decimal places. Round the time first so
    // exactly one order's worth of excess cannot round up to two orders.
    const balance =
      after * 1000 + Math.round(this.hours() * 1000) * 60 * income;
    const overflow = Math.max(0, balance - threshold * 1000);
    const unit = price * 1000;
    const extra = Math.min(
      this.data().shop.stock - purchase,
      Math.max(0, Math.floor(balance / unit)),
      Math.ceil(overflow / unit),
    );
    return {
      balance: balance / 1000,
      overflow: overflow / 1000,
      extra,
      risk: Math.max(0, overflow - extra * unit) / 1000,
    };
  });

  protected t(key: string): string {
    return this.translate.get('gy.' + key);
  }
  protected name(name: Name): string {
    return this.chinese() ? name.zh : name.en;
  }
  protected item(id: string): string {
    return this.name(this.items()[id].name);
  }
  protected icon(index: number): string {
    return `${(index / 31) * 100}% 0`;
  }
  protected number(n: number): string {
    if (n !== 0 && Math.abs(n) < 0.001) return n.toExponential(2);
    return this.formatter.format(n);
  }
  protected homeRate(b: Balance): string {
    return b.housingUpper === undefined
      ? this.number(b.housingSupply)
      : '<' + this.number(b.housingUpper);
  }
  protected upper(n: number): string {
    return this.number(Math.ceil(n * 1000) / 1000);
  }
  protected delta(n: number): string {
    return (n > 0 ? '+' : '') + this.number(n);
  }
  protected canMake(f: Formula): boolean {
    return available(this.data(), this.site(), f);
  }
  protected source(source: string): string {
    const [id, time] = source.split(' ');
    const [minutes, seconds] = time.split(':').map(Number);
    const url = new URL(this.data().sources[id]);
    url.searchParams.set('t', String(Math.floor(minutes * 60 + seconds)));
    return url.href;
  }
  protected routeRate(route: Route): number {
    return throughput(this.data(), route);
  }
  protected routeBalance(route: Route, from: boolean): Balance {
    return this.summary().sites[from ? route.from : route.to].balances[
      route.item
    ];
  }

  ngOnInit(): void {
    this.route.fragment
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((fragment) => {
        void this.initialize(fragment, ++this.navigation);
      });
  }

  private async initialize(
    fragment: string | null,
    navigation: number,
  ): Promise<void> {
    this.cancel();
    this.sharing++;
    this.restoring.set(false);
    this.link.set('');
    this.notice.set('');
    if (navigation > 1) {
      this.example(this.data().presets[0].id);
    }
    if (fragment?.startsWith(goalsPrefix)) fragment = null;
    const initial = fragment?.startsWith(manualPrefix)
      ? undefined
      : this.initial();
    this.transferred.set(undefined);
    if (initial) {
      const active = this.data().sites.find(({ id }) => {
        const d = initial.sites[id];
        return (
          Object.values(d.machines).some(Boolean) ||
          Object.values(d.homes ?? {}).some(Boolean) ||
          Object.values(d.reserved).some(Boolean)
        );
      });
      this.plan.set(structuredClone(initial));
      this.transferred.set(this.plan());
      this.focus.set(active?.id ?? this.data().presets[0].focus);
      this.preset.set('');
    }
    try {
      const saved = localStorage.getItem(storageKey);
      this.saved.set(saved !== null);
      if (saved !== null && !fragment && !initial) this.read(saved);
    } catch {
      this.notice.set('badSave');
    }
    if (!fragment || initial) return;
    this.restoring.set(true);
    this.busy.set(true);
    try {
      if (!fragment.startsWith(manualPrefix) || fragment.length > 12000)
        throw new Error('Invalid preview link');
      const raw = await this.compression.inflate(
        fragment.slice(manualPrefix.length),
      );
      if (this.navigation !== navigation) return;
      this.read(raw);
      this.notice.set('received');
    } catch {
      if (this.navigation === navigation) this.notice.set('badShare');
    } finally {
      if (this.navigation === navigation) {
        this.restoring.set(false);
        this.busy.set(false);
      }
    }
  }
  ngOnDestroy(): void {
    this.navigation++;
    this.sharing++;
    this.job?.abort();
  }

  private read(raw: string, remember = false): void {
    const { plan, focus, version } = JSON.parse(raw) as {
      plan: unknown;
      focus: string;
      version: unknown;
    };
    if (version !== this.data().version)
      throw new Error('Preview data changed');
    assertPlan(this.data(), plan);
    if (!this.data().sites.some((s) => s.id === focus))
      throw new Error('Unknown settlement');
    if (remember) this.remember();
    this.focus.set(focus);
    this.preset.set('');
    this.plan.set(plan);
  }
  private serialize(): string {
    assertPlan(this.data(), this.plan());
    return JSON.stringify({
      version: this.data().version,
      focus: this.focus(),
      plan: this.plan(),
    });
  }
  protected save(): void {
    try {
      localStorage.setItem(storageKey, this.serialize());
      this.saved.set(true);
      this.notice.set('saved');
    } catch {
      this.notice.set('saveFailed');
    }
  }
  protected load(): void {
    try {
      this.read(localStorage.getItem(storageKey) ?? '', true);
      this.notice.set('loaded');
    } catch {
      this.notice.set('badSave');
    }
  }
  protected async share(): Promise<void> {
    const request = ++this.sharing;
    const initial = this.plan(),
      focus = this.focus();
    const current = (): boolean =>
      request === this.sharing &&
      initial === this.plan() &&
      focus === this.focus();
    this.link.set('');
    try {
      const raw = this.serialize();
      const url = new URL('aef/gypsosia', document.baseURI);
      url.hash = manualPrefix + (await this.compression.deflate(raw));
      if (!current()) return;
      try {
        await navigator.clipboard.writeText(url.href);
        if (current()) this.notice.set('copied');
      } catch {
        if (!current()) return;
        this.link.set(url.href);
        this.notice.set('copyManually');
      }
    } catch {
      if (current()) this.notice.set('shareFailed');
    }
  }
  // Only consecutive changes of the focused input share a baseline. A solver
  // result can arrive while that input is focused but before its first change.
  private remember(editing = false): Plan {
    this.cancel();
    this.sharing++;
    this.link.set('');
    this.notice.set('');
    const previous = this.previous();
    if (editing && this.grouped && previous) return previous.plan;
    this.grouped = editing && this.inputGroup;
    this.previous.set({
      plan: this.plan(),
      focus: this.focus(),
      preset: this.preset(),
    });
    return this.plan();
  }
  protected undo(): void {
    const prev = this.previous();
    if (!prev) return;
    this.remember();
    this.plan.set(prev.plan);
    this.preset.set(prev.preset);
    this.focus.set(prev.focus);
    this.previous.set(undefined);
  }
  protected example(id: string): void {
    const p = this.data().presets.find((row) => row.id === id);
    if (!p) return;
    this.remember();
    this.plan.set(p.plan);
    this.focus.set(p.focus);
    this.preset.set(p.id);
    this.panel.set('production');
  }
  protected tab(panel: Panel, site?: string): void {
    this.panel.set(panel);
    if (site) this.focus.set(site);
  }
  protected inspect(item: string): void {
    this.selected.set(item);
    this.panel.set('recipes');
  }
  private edit(update: Change): void {
    // Each prefix of a multi-digit input starts from the same plan. Clamping
    // the value "1" on the way to "12" must not permanently delete vacancies.
    const next = structuredClone(this.remember(true));
    update(next);
    this.plan.set(next);
  }
  protected setLocal(
    key:
      | 'population'
      | 'reserved'
      | 'demand'
      | 'machines'
      | 'vacancies'
      | 'supply'
      | 'stock',
    id: string,
    n: number,
  ): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      if (key === 'population' || key === 'reserved') d[key][id as Role] = n;
      else d[key][id] = n;
      if (key === 'machines' && d.idle?.[id])
        d.idle[id] = Math.min(n, d.idle[id]);
      if (key === 'machines' || key === 'vacancies') this.clampVacancies(p, id);
    });
  }
  private clampVacancies(plan: Plan, id: string): void {
    const f = formulas(this.data(), plan).find((f) => f.item === id);
    if (!f) return;
    for (const d of Object.values(plan.sites))
      if (d.vacancies[id])
        d.vacancies[id] = Math.min(
          d.vacancies[id],
          (d.machines[id] ?? 0) * f.jobs,
        );
  }
  protected idleMachines(id: string, n: number): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      (d.idle ??= {})[id] = Math.min(n, d.machines[id] ?? 0);
    });
  }
  protected setResearchLevel(n: number): void {
    if (n !== this.plan().researchLevel)
      this.edit((p) => (p.researchLevel = n));
  }
  protected efficiency(id: string, n: number): void {
    this.edit((p) => ((p.sites[this.focus()].plotEfficiency ??= {})[id] = n));
  }
  protected emptyHost(id: string, n: number): void {
    this.edit((p) => ((p.sites[this.focus()].emptyHosts ??= {})[id] = n));
  }
  protected money(field: keyof Plan['treasury'], n: number): void {
    this.edit((p) => (p.treasury[field] = n));
  }
  protected gearDemand(site: string, n: number): void {
    this.edit((p) => (p.sites[site].demand['component'] = n));
  }
  protected setGearTargets(changes: [string, number][]): void {
    this.edit((plan) => {
      for (const [id, value] of changes)
        plan.sites[id].demand['component'] = value;
    });
  }
  protected setHomes(id: string, n: number): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      (d.homes ??= {})[id] = n;
      const paused = d.paused?.[id];
      if (paused)
        for (const key of Object.keys(paused))
          paused[key] = Math.min(paused[key], n);
    });
  }
  protected pauseHomes(id: string, item: string, n: number): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      ((d.paused ??= {})[id] ??= {})[item] = n;
    });
  }
  protected fillHomes(): void {
    if (!this.canFillHomes()) return;
    this.edit(
      (p) => (p.sites[this.focus()].population = { ...this.fullPopulation() }),
    );
  }
  protected setLimit(machine: string, limit?: number): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      if (limit === undefined) delete d.facilityLimits?.[machine];
      else (d.facilityLimits ??= {})[machine] = limit;
    });
  }
  protected setResourceLimit(item: string, limit?: number): void {
    this.edit((p) => {
      const d = p.sites[this.focus()];
      if (limit === undefined) {
        delete d.resourceLimits?.[item];
        if (d.resourceLimits && !Object.keys(d.resourceLimits).length)
          delete d.resourceLimits;
      } else (d.resourceLimits ??= {})[item] = limit;
    });
  }
  protected addHomes(level: number): void {
    const needs = this.data().housing.levels[level].demand;
    this.edit((p) => {
      const demand = p.sites[this.focus()].demand;
      for (const [id, n] of Object.entries(needs))
        demand[id] = Math.min(
          1e6,
          Math.round(((demand[id] ?? 0) + n * this.housing()) * 1000) / 1000,
        );
    });
  }
  protected coefficient(
    key: 'quantity' | 'seconds' | 'jobs' | 'inputs' | 'role',
    n: number | Role,
    input?: string,
  ): void {
    const formula = this.formula();
    if (formula.research && key !== 'jobs' && key !== 'role') return;
    const { item, seconds, quantity, jobs, inputs, role } = formula;
    this.edit((p) => {
      const value = { seconds, quantity, jobs, inputs: { ...inputs }, role };
      if (key === 'inputs' && input) value.inputs[input] = Number(n);
      else if (key === 'role') value.role = n as Role;
      else if (key !== 'inputs') value[key] = Number(n);
      p.changes[item] = value;
      this.clampVacancies(p, item);
    });
  }
  protected resetRecipe(): void {
    this.edit((p) => {
      delete p.changes[this.selected()];
      this.clampVacancies(p, this.selected());
    });
  }
  protected addTruck(): void {
    if (this.plan().fleet.length < this.data().trade.truckLimit)
      this.edit((p) => p.fleet.push(this.data().trade.capacities[0]));
  }
  protected resizeTruck(truck: number, n: number): void {
    this.edit((p) => {
      p.fleet[truck - 1] = n;
      const r = p.routes.find((v) => v.truck === truck);
      if (r) r.slots = Math.min(r.slots, n);
    });
  }
  protected removeTruck(truck: number): void {
    this.edit((p) => {
      p.fleet.splice(truck - 1, 1);
      p.routes = p.routes.filter((r) => r.truck !== truck);
      for (const r of p.routes) if (r.truck > truck) r.truck--;
    });
  }
  protected assign(truck: number, active: boolean): void {
    this.edit((p) => {
      p.routes = p.routes.filter((r) => r.truck !== truck);
      if (active)
        p.routes.push({
          truck,
          from: this.data().sites[0].id,
          to: this.data().sites[1].id,
          item: this.freight()[0].id,
          slots: 1,
          seconds: this.data().trade.seconds,
        });
    });
  }
  protected changeRoute(truck: number, patch: Partial<Route>): void {
    this.edit((p) => {
      const r = p.routes.find((v) => v.truck === truck);
      if (!r) return;
      if (patch.from === r.to) r.to = r.from;
      if (patch.to === r.from) r.from = r.to;
      Object.assign(r, patch);
    });
  }
  protected cancel(): void {
    this.job?.abort();
    this.job = undefined;
    this.busy.set(false);
  }
  protected async solve(autoRoutes: boolean): Promise<void> {
    this.cancel();
    const controller = new AbortController();
    this.job = controller;
    this.busy.set(true);
    this.notice.set('');
    try {
      const result = await runOptimization(
        this.data(),
        this.plan(),
        autoRoutes,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.plan) {
        assertPlan(this.data(), result.plan);
        const test = budget(this.data(), result.plan);
        if (
          test.shortfalls.length ||
          Object.values(test.sites).some(
            (s) =>
              s.disconnected ||
              s.overLimit ||
              roles.some((r) => s.shortage[r]) ||
              Object.values(s.lines).some(
                (line) => line.idle || line.staff !== line.jobs,
              ),
          )
        )
          throw new Error('Unbalanced plan');
        this.remember();
        this.plan.set(result.plan);
      }
      this.notice.set(result.status);
    } catch {
      if (!controller.signal.aborted) this.notice.set('error');
    } finally {
      if (this.job === controller) this.cancel();
    }
  }
}
