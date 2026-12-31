import { Dialog } from '@angular/cdk/dialog';
import {
  CdkDrag,
  CdkDragDrop,
  CdkDragHandle,
  CdkDropList,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import { NgTemplateOutlet } from '@angular/common';
import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  linkedSignal,
  OnInit,
  resource,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import {
  faClipboardCheck,
  faDiagramProject,
  faGrip,
  faMap,
  faPeopleGroup,
  faPlus,
  faShareNodes,
  faSliders,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';

import { FactoryPanel, FactoryView } from '~/app/main/factory-panel';
import { ObjectivePanel } from '~/app/main/objectives/objective-panel';
import { AccordionItem } from '~/components/accordion/accordion-item';
import { AccordionModule } from '~/components/accordion/accordion-module';
import { Button } from '~/components/button/button';
import { Checkbox } from '~/components/checkbox/checkbox';
import { FormField } from '~/components/form-field/form-field';
import { Icon } from '~/components/icon/icon';
import { InputNumber } from '~/components/input-number/input-number';
import { Select } from '~/components/select/select';
import { type Rational, rational } from '~/rational/rational';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { Compression } from '~/state/router/compression';
import { Translate } from '~/translate/translate';
import { TranslatePipe } from '~/translate/translate-pipe';

import { BuildList } from './build-list';
import { checkGoals } from './check-goals';
import { Editor } from './editor';
import { FlowChart } from './flow-chart';
import { FreightSummary } from './freight';
import { goalFlow } from './goal-flow';
import { GoalLabels } from './goal-labels';
import { GoalPicker, GoalPickerData } from './goal-picker';
import {
  acrossRegion,
  freeKeys,
  type Goal,
  goalLimit,
  goalRole,
  type Goals,
  homeKeys,
  initialGoals,
  isFreeGoal,
  isHomeGoal,
  isPeople,
  isSettlementGoal,
  labRate,
  limitCount,
  manualLabTarget,
  peopleKeys,
  plannedHome,
  requirements,
  validAmount,
  validGoals,
} from './goals';
import type { Plan, Region } from './model';
import { goalsPrefix, manualPrefix } from './navigation';
import { runGoals } from './optimizer-client';
import { Outcomes } from './outcomes';
import { RegionMap } from './region-map';
import { RegionWorkspace } from './region-workspace';
import { ResourceLimits } from './resource-limits';
import { settlements } from './settlements';

const storageKey = 'aef.gypsosia.goals.v1';

interface GoalField {
  key: symbol;
  amount: Rational;
}

@Component({
  selector: 'lab-gypsosia-planner',
  imports: [
    NgTemplateOutlet,
    FaIconComponent,
    AccordionModule,
    Button,
    Checkbox,
    FormField,
    Icon,
    InputNumber,
    Select,
    TranslatePipe,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    RegionWorkspace,
    FactoryPanel,
    ObjectivePanel,
    Editor,
    FlowChart,
    RegionMap,
    BuildList,
    Outcomes,
    ResourceLimits,
    FreightSummary,
  ],
  templateUrl: './planner.html',
  styleUrls: ['./planner.css', './goal-input.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block h-full',
    style: '--atlas:url("data/aef/gypsosia.webp")',
  },
})
export class Planner implements OnInit {
  readonly data = input.required<Region>();
  private readonly preferences = inject(PreferencesStore);
  private readonly translate = inject(Translate);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly compression = inject(Compression);
  private readonly destroy = inject(DestroyRef);
  protected readonly icons = {
    faClipboardCheck,
    faDiagramProject,
    faGrip,
    faMap,
    faPeopleGroup,
    faPlus,
    faShareNodes,
    faSliders,
    faXmark,
  };
  protected readonly ui = computed(
    () =>
      new GoalLabels(
        this.data(),
        this.preferences.language() === 'zh',
        this.translate,
      ),
  );
  protected readonly manual = signal(false);
  protected readonly draft = signal<Plan | undefined>(undefined);
  protected readonly transferNote = computed(() => {
    const plan = this.draft();
    const gear = this.needs()?.gear;
    if (!plan || !gear || gear % 60 === 0) return '';
    const minute = Object.values(plan.sites).reduce(
      (total, site) => total + (site.demand['component'] ?? 0),
      0,
    );
    return this.ui().t('transferNote', {
      hour: gear / 1000,
      minute,
    });
  });
  protected readonly notice = signal('');
  protected readonly link = signal('');
  protected readonly restoring = signal(true);
  protected readonly goals = linkedSignal(() => initialGoals(this.data()));
  protected readonly previous = signal<
    | {
        goals: Goals;
        income: number;
        gear: number;
        jobs: number;
      }
    | undefined
  >(undefined);
  private readonly goalsTitle = viewChild.required<
    unknown,
    ElementRef<HTMLElement>
  >('goalsTitle', {
    read: ElementRef,
  });
  protected readonly availableSites = computed(() =>
    this.data().sites.filter((s) => this.goals().sites.includes(s.id)),
  );
  private readonly resourcePanel =
    viewChild.required<AccordionItem>('resourcePanel');
  private readonly resources = viewChild(ResourceLimits);
  protected readonly limitCount = computed(() => limitCount(this.goals()));
  protected readonly limitsNote = computed(() => {
    const l = this.ui();
    if (this.goals().useResourceLimits === false) return l.t('limitsPaused');
    return this.limitCount()
      ? l.t('limitsSet', { n: this.limitCount() })
      : l.t('byOrigin');
  });
  protected readonly hasFruit = computed(() =>
    this.availableSites().some((s) => s.resources.includes('fruit')),
  );
  protected readonly exampleTarget = computed(() => {
    const g = this.goals();
    if (!this.hasFruit() && g.housing === 'lodge')
      return { item: 'attar', amount: 24, site: '' };
    const [sample] = initialGoals(this.data()).targets;
    return { ...sample, amount: Math.min(sample.amount, this.maximum()) };
  });
  protected readonly groups = computed(() => {
    const items = this.data().items.filter((i) => i.freight);
    return [
      { title: 'regional', items: acrossRegion },
      { title: 'settlement', items: [...peopleKeys, ...homeKeys] },
      { title: 'availableStaff', items: freeKeys },
      {
        title: 'consumerGoods',
        items: items.filter((i) => i.kind === 'resident').map((i) => i.id),
      },
      {
        title: 'materials',
        items: items
          .filter((i) => i.kind === 'intermediate' || i.kind === 'construction')
          .map((i) => i.id),
      },
      {
        title: 'resources',
        items: items.filter((i) => i.kind === 'raw').map((i) => i.id),
      },
    ];
  });
  protected readonly regionOnly = (item: string): boolean =>
    acrossRegion.includes(item);
  protected readonly validAmount = validAmount;
  protected readonly isResident = (item: string): boolean =>
    isPeople(item) || isFreeGoal(item);
  protected readonly isSettlementGoal = isSettlementGoal;
  protected capacityFor(item: string): number {
    const role = goalRole(item);
    if (!role) throw new Error('Missing home role');
    return plannedHome(this.data(), this.goals(), role).cap;
  }
  protected readonly wantsGoods = computed(() =>
    this.goals().targets.some(
      (t) => !isSettlementGoal(t.item) && !this.regionOnly(t.item),
    ),
  );
  protected readonly wantsResidents = computed(() =>
    this.goals().targets.some((t) => isPeople(t.item)),
  );
  protected readonly wantsHomes = computed(() =>
    this.goals().targets.some((t) => isHomeGoal(t.item)),
  );
  protected readonly wantsFree = computed(() =>
    this.goals().targets.some((t) => isFreeGoal(t.item)),
  );
  protected readonly overlapping = computed(() => {
    const { targets } = this.goals();
    return targets.some(
      ({ item, site }) =>
        !site &&
        targets.some(
          (t) =>
            t.site &&
            (t.item === item ||
              (isSettlementGoal(t.item) && isSettlementGoal(item))),
        ),
    );
  });

  protected readonly view = signal<FactoryView>('flow');
  protected readonly showMap = signal(true);
  protected readonly showDetails = signal(false);
  private readonly dialog = inject(Dialog);
  private readonly quantities = viewChildren(InputNumber);
  // Keep editor identity and in-progress text across unrelated settings,
  // duplicate items and drag/reorder, without adding UI keys to shared plans.
  private readonly fields = new WeakMap<Goal, GoalField>();
  private field(goal: Goal, previous?: Goal): GoalField {
    const current = this.fields.get(goal);
    if (current) return current;
    const old =
      previous?.item === goal.item ? this.fields.get(previous) : undefined;
    const field = {
      key: old?.key ?? Symbol(),
      amount:
        old && previous?.amount === goal.amount
          ? old.amount
          : rational(goal.amount),
    };
    this.fields.set(goal, field);
    return field;
  }

  protected readonly rows = computed(() =>
    this.goals().targets.map((goal) => ({
      goal,
      ...this.field(goal),
      min: rational(isSettlementGoal(goal.item) ? 1 : 0.001),
      max: rational(goalLimit(goal.item)),
    })),
  );
  protected readonly places = computed(() => [
    { label: this.ui().t('region'), value: '' },
    ...this.availableSites().map((s) => ({
      label: this.ui().name(s.name),
      value: s.id,
    })),
  ]);
  protected readonly choices = computed(() => {
    const l = this.ui();
    return {
      trucks: this.truckCounts().map((n) => ({
        label:
          (n ? l.t('truckLimit', { n }) : l.t('noTrucks')) +
          (n === 6 || n === 8 ? l.t('dock', { level: n / 2 }) : ''),
        value: n,
      })),
      capacities: this.data().trade.capacities.map((n) => ({
        label: l.t('slots', { n }),
        value: n,
      })),
      research: this.levels().map((v) => ({
        label: l.t('level', { n: v.level, rate: v.rate }),
        value: v.level,
      })),
      housing: [
        { label: 'autoGy.lodge', value: 'lodge' as const },
        { label: 'autoGy.starter', value: 'starter' as const },
      ],
      yields: ([2, 1] as const).map((n) => ({
        label: l.t('yield', { n }),
        value: n,
      })),
    };
  });
  protected readonly valid = computed(
    () =>
      !this.resources()?.invalid() &&
      validGoals(this.data(), this.goals()) &&
      this.quantities().every((field) => field.parsed() !== undefined),
  );
  protected readonly needs = computed(() =>
    this.valid() ? requirements(this.data(), this.goals()) : undefined,
  );
  protected readonly truckCounts = computed(() =>
    Array.from({ length: this.data().trade.truckLimit + 1 }, (_, i) => i),
  );
  protected readonly levels = computed(() =>
    this.data().research.channels.map((_, i) => ({
      level: i + 1,
      rate: labRate(this.data(), Infinity, i + 1),
    })),
  );
  protected readonly maximum = computed(
    () => this.levels()[this.goals().researchLevel - 1].rate,
  );
  protected readonly calculation = resource({
    params: () =>
      !this.restoring() &&
      this.goals().targets.length &&
      this.needs()?.researchers !== undefined
        ? { data: this.data(), goals: this.goals() }
        : null,
    loader: async ({ params, abortSignal }) => {
      // Angular skips its cancellation step for undefined params. A null
      // request aborts pending work when the user clears or invalidates a goal.
      if (params === null) return { status: 'empty' };
      const { data, goals } = params;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 80);
        abortSignal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      abortSignal.throwIfAborted();
      const result = await runGoals(data, goals, abortSignal);
      abortSignal.throwIfAborted();
      const plan = result.plan;
      if (!plan)
        return {
          status:
            result.status === 'feasible' || result.status === 'optimal'
              ? 'error'
              : result.status,
        };
      const ledger = checkGoals(data, goals, plan);
      if (!ledger) throw new Error('Invalid generated plan');
      const graph = goalFlow(data, goals, plan, ledger);
      return {
        status: result.status,
        build: {
          plan,
          ledger,
          graph,
          overview: settlements(data, goals, plan, ledger, graph),
        },
      };
    },
  });
  protected readonly build = computed(() =>
    this.calculation.hasValue() ? this.calculation.value().build : undefined,
  );
  protected readonly issue = computed(() => {
    if (this.restoring()) return 'calculating';
    if (!this.goals().targets.length) return 'empty';
    if (this.resources()?.invalid()) return 'invalidLimit';
    if (!this.valid()) return 'invalid';
    if (this.needs()?.researchers === undefined) return 'capacityExceeded';
    if (this.calculation.isLoading()) return 'calculating';
    if (this.calculation.error() || !this.calculation.hasValue())
      return 'error';
    const { status } = this.calculation.value();
    if (status !== 'infeasible') return status;
    const g = this.goals();
    if (
      g.targets.some((t) =>
        [
          'herb',
          'wine',
          'inlaid',
          'flask',
          'cube',
          'crystal',
          'gold',
          'harmonium',
          'songseeker',
          'songseekerHomes',
          'freeSongseeker',
        ].includes(t.item),
      ) &&
      !g.sites.includes('citadel')
    )
      return 'needCitadel';
    if (
      g.trucks < 2 &&
      g.targets.some(
        (t) => t.site === 'pillars' && goalRole(t.item) === 'songseeker',
      )
    )
      return 'needTwoRoutes';
    if (
      g.targets.some(
        (t) =>
          (t.item === 'fruit' ||
            t.item === 'salve' ||
            (g.housing === 'lodge' && t.item === 'echolingHomes')) &&
          (!this.hasFruit() || (t.site === 'pillars' && !g.trucks)),
      )
    )
      return 'needFruit';
    if (g.useResourceLimits !== false && this.limitCount()) return 'limited';
    return 'infeasible';
  });
  private navigation = 0;
  private sharing = 0;
  private detach = false;
  private fragment: string | null = null;
  private readonly pendingSave = signal(false);

  constructor() {
    // Wait for the inputs of the current rows. A removed invalid field must
    // stop blocking saves, but a pending keystroke must never save old data.
    afterRenderEffect(() => {
      if (!this.pendingSave() || this.manual() || !this.valid()) return;
      for (const field of this.quantities()) {
        const parsed = field.parsed();
        if (!parsed || !field.value()?.eq(parsed)) return;
      }
      this.pendingSave.set(false);
      this.save(this.goals());
    });
  }

  ngOnInit(): void {
    this.route.fragment
      .pipe(takeUntilDestroyed(this.destroy))
      .subscribe((fragment) => {
        if (fragment?.startsWith(manualPrefix)) return;
        this.fragment = fragment;
        const skip = this.detach && !fragment;
        this.detach = false;
        if (!skip) void this.restore(fragment, ++this.navigation);
      });
  }

  private async restore(
    fragment: string | null,
    version: number,
  ): Promise<void> {
    this.restoring.set(true);
    this.pendingSave.set(false);
    this.previous.set(undefined);
    this.manual.set(false);
    this.notice.set('');
    this.link.set('');
    this.sharing++;
    const current = (): boolean =>
      !this.destroy.destroyed && this.navigation === version;
    try {
      if (
        fragment &&
        (!fragment.startsWith(goalsPrefix) || fragment.length > 12000)
      )
        throw new Error('Unknown plan URL');
      const raw = fragment
        ? await this.compression.inflate(fragment.slice(goalsPrefix.length))
        : localStorage.getItem(storageKey);
      if (!current()) return;
      if (raw === null) this.goals.set(initialGoals(this.data()));
      else {
        if (raw.length > 12000) throw new Error('Oversized goal list');
        const value: unknown = JSON.parse(raw);
        if (!validGoals(this.data(), value)) throw new Error('Invalid goals');
        this.goals.set(value);
      }
    } catch {
      if (current()) {
        this.goals.set(initialGoals(this.data()));
        this.notice.set(fragment ? 'badShare' : 'badSave');
      }
    } finally {
      if (current()) this.restoring.set(false);
    }
  }

  protected change(values: Partial<Goals>): void {
    const next = { ...this.goals(), ...values };
    this.previous.set(undefined);
    this.sharing++;
    this.notice.set('');
    this.link.set('');
    this.goals.set(next);
    this.pendingSave.set(true);
  }

  private save(next: Goals): void {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      this.notice.set('saveFailed');
    }
    if (this.fragment && !this.detach) {
      this.detach = true;
      void this.router
        .navigate([], { queryParamsHandling: 'preserve', replaceUrl: true })
        .finally(() => {
          this.detach = false;
        });
    }
  }

  protected edit(index: number, patch: Partial<Goal>): void {
    const targets = [...this.goals().targets];
    const old = targets[index];
    const goal = { ...old, ...patch };
    this.field(goal, old);
    targets[index] = goal;
    this.change({ targets });
  }
  protected addGoal(goal: Goal): void {
    if (this.goals().targets.length < 64)
      this.change({ targets: [...this.goals().targets, goal] });
  }
  /** Grow the requested settlement by one whole building, including any
   * places still empty in the existing homes. Other orders remain binding. */
  protected expand(goal: Goal): void {
    const current = this.build();
    if (!current) return;
    const goals = this.goals();
    const matches = (t: Goal): boolean =>
      t.site === goal.site && t.item === goal.item;
    const index = goals.targets.findIndex(matches);
    if (index < 0) {
      if (goals.targets.length >= 64) return;
      this.addGoal(goal);
    } else {
      const sum = goals.targets
        .filter(matches)
        .reduce((n, t) => n + t.amount, 0);
      this.edit(index, {
        amount: goals.targets[index].amount + goal.amount - sum,
      });
    }
    this.previous.set({
      goals,
      income: current.ledger.income,
      gear: current.ledger.gearPerHour,
      jobs: current.overview.employed,
    });
    this.focusGoals();
  }
  protected showLimits(): void {
    const panel = this.resourcePanel();
    panel.open();
    const title = document.getElementById(panel.controlId());
    title?.focus({ preventScroll: true });
    title?.scrollIntoView({ block: 'start' });
  }

  protected focusGoals(): void {
    const title = this.goalsTitle().nativeElement;
    title.focus({ preventScroll: true });
    title.scrollIntoView({ block: 'start' });
  }
  protected remove(index: number): void {
    this.change({
      targets: this.goals().targets.filter((_, i) => i !== index),
    });
  }
  protected drop(event: CdkDragDrop<unknown>): void {
    if (event.previousIndex === event.currentIndex) return;
    const targets = [...this.goals().targets];
    moveItemInArray(targets, event.previousIndex, event.currentIndex);
    this.change({ targets });
  }
  protected example(): void {
    this.change({ targets: [this.exampleTarget()] });
  }
  protected choose(index = -1): void {
    this.dialog
      .open<string, GoalPickerData>(GoalPicker, {
        data: {
          header: index < 0 ? 'autoGy.add' : 'autoGy.changeGoal',
          ui: this.ui(),
          selected: this.goals().targets[index]?.item,
          groups: this.groups(),
          capacity: (id) => this.capacityFor(id),
        },
      })
      .closed.pipe(takeUntilDestroyed(this.destroy))
      .subscribe((item) => {
        if (item) this.select(item, index);
      });
  }
  protected select(item: string, i = -1): void {
    const old = this.goals().targets[i];
    const site = this.regionOnly(item) ? '' : (old?.site ?? '');
    const amount =
      old &&
      this.group(old.item) === this.group(item) &&
      validAmount(item, old.amount)
        ? old.amount
        : this.defaultAmount(item);
    const goal = { item, amount, site };
    if (i >= 0) this.edit(i, goal);
    else this.addGoal(goal);
  }
  private group(item: string): string {
    if (isHomeGoal(item)) return 'homes';
    if (isFreeGoal(item)) return 'free';
    if (isPeople(item)) return 'people';
    return this.regionOnly(item) ? item : 'goods';
  }
  private defaultAmount(item: string): number {
    if (item === 'component') return Math.min(45, this.maximum());
    if (item === 'dust') return 360;
    if (isHomeGoal(item)) return 1;
    if (isFreeGoal(item)) return 15;
    if (isPeople(item)) return 120;
    return 12;
  }
  protected toggleSite(id: string): void {
    const g = this.goals();
    if (
      g.sites.includes(id) &&
      (g.sites.length === 1 || g.targets.some((t) => t.site === id))
    )
      return;
    const sites = this.data()
      .sites.map((s) => s.id)
      .filter((s) => (s === id ? !g.sites.includes(s) : g.sites.includes(s)));
    this.change({ sites });
  }
  protected requiredSite(id: string): boolean {
    const g = this.goals();
    return (
      g.sites.includes(id) &&
      (g.sites.length === 1 || g.targets.some((t) => t.site === id))
    );
  }
  protected openManual(): void {
    const result = this.build();
    const copy = result && structuredClone(result.plan);
    const gear = this.needs()?.gear;
    if (copy && result && gear) {
      const perMinute = manualLabTarget(gear, result.ledger.gearPerHour);
      for (const d of Object.values(copy.sites))
        if (d.machines['component']) d.demand['component'] = perMinute;
    }
    this.sharing++;
    this.draft.set(copy);
    this.manual.set(true);
  }

  protected async share(): Promise<void> {
    if (!this.valid()) return;
    const version = ++this.sharing;
    const current = (): boolean =>
      !this.destroy.destroyed && version === this.sharing;
    this.notice.set('');
    this.link.set('');
    try {
      const url = new URL('aef/gypsosia', document.baseURI);
      url.hash =
        goalsPrefix +
        (await this.compression.deflate(JSON.stringify(this.goals())));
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
}
