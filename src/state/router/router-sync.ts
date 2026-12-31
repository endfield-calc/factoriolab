import { ApplicationRef, effect, inject, Service, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import {
  catchError,
  combineLatest,
  combineLatestWith,
  EMPTY,
  filter,
  from,
  map,
  Subject,
  switchMap,
  takeWhile,
  tap,
} from 'rxjs';

import { DEFAULT_MOD } from '~/data/datasets';
import { ModData } from '~/data/schema/mod-data';
import { ModHash } from '~/data/schema/mod-hash';
import {
  BasePlan,
  BasePlanStore,
  decodeBasePlan,
  encodeBasePlan,
} from '~/endfield/bases/base-plan';
import { decodeEndfield, encodeEndfield } from '~/endfield/compat/codec';
import {
  EndfieldState,
  resourceFromObjectiveId,
} from '~/endfield/domain/model';
import { EndfieldStore } from '~/endfield/state/endfield-store';
import { rational } from '~/rational/rational';
import { Step } from '~/solver/step';
import { asString } from '~/utils/coercion';
import { coalesce, notNullish } from '~/utils/nullish';
import { prune, spread } from '~/utils/object';
import { storedSignal } from '~/utils/stored-signal';

import { BeaconSettings } from '../beacon-settings';
import { ItemState } from '../items/item-state';
import { ItemsStore } from '../items/items-store';
import { MachineState } from '../machines/machine-state';
import { MachinesStore } from '../machines/machines-store';
import { ModuleSettings } from '../module-settings';
import { isRecipeObjective, ObjectiveState } from '../objectives/objective';
import { ObjectiveType } from '../objectives/objective-type';
import { ObjectiveUnit } from '../objectives/objective-unit';
import { ObjectivesStore } from '../objectives/objectives-store';
import { RecipeState } from '../recipes/recipe-state';
import { RecipesStore } from '../recipes/recipes-store';
import { CostSettings } from '../settings/cost-settings';
import { Dataset } from '../settings/dataset';
import { displayRateInfo } from '../settings/display-rate';
import {
  initialSettingsState,
  PartialSettingsState,
  SettingsState,
} from '../settings/settings-state';
import { SettingsStore } from '../settings/settings-store';
import { initialTableState, TableState } from '../table/table-state';
import { TableStore } from '../table/table-store';
import { Compression } from './compression';
import { ZFIELDSEP } from './constants';
import { LabParams } from './lab-params';
import { Migration } from './migration';
import { Params } from './params';
import { invalidWorkspace, savedWorkspace } from './saved-workspace';
import { Zip } from './zip';
import { ZipData } from './zip-data';
import { ZipVersion } from './zip-version';

export const MIN_ZIP = 200;

interface ZipRecipeSettingsInfo {
  idMap: Record<string, number>;
  list: ZipData[];
}

export interface ZipMachineSettings {
  moduleMap: Record<string, number[]>;
  beaconMap: Record<string, number[]>;
}

export interface ZipState {
  objectives: ZipData<LabParams>;
  config: ZipData<LabParams>;
  objectiveSettings: ZipMachineSettings;
  recipeSettings: ZipMachineSettings;
  machineSettings: ZipMachineSettings;
  beacons?: number[];
}

interface State {
  objectives: Record<string, ObjectiveState>;
  items: Record<string, ItemState>;
  recipes: Record<string, RecipeState>;
  machines: Record<string, MachineState>;
  settings: SettingsState;
  table: TableState;
  data: Dataset;
  hash: ModHash;
  endfield?: EndfieldState;
  basePlan?: BasePlan;
}

export interface PartialState {
  objectivesState?: Record<string, ObjectiveState>;
  itemsState?: Record<string, ItemState>;
  recipesState?: Record<string, RecipeState>;
  machinesState?: Record<string, MachineState>;
  settingsState?: PartialSettingsState;
  tableState?: Partial<TableState>;
}

@Service()
export class RouterSync {
  private readonly appRef = inject(ApplicationRef);
  private readonly router = inject(Router);
  private readonly compression = inject(Compression);
  private readonly itemsStore = inject(ItemsStore);
  private readonly machinesStore = inject(MachinesStore);
  private readonly migration = inject(Migration);
  private readonly objectivesStore = inject(ObjectivesStore);
  private readonly recipesStore = inject(RecipesStore);
  private readonly settingsStore = inject(SettingsStore);
  private readonly tableStore = inject(TableStore);
  private readonly zip = inject(Zip);
  private readonly endfieldStore = inject(EndfieldStore);
  private readonly basePlanStore = inject(BasePlanStore);

  private readonly state = new Subject<State>();
  readonly zipConfig = signal(this.empty);
  // Current hashing algorithm version
  private readonly version = ZipVersion.Version12;
  private readonly zipTail: LabParams = { v: this.version };
  readonly route$ = new Subject<ActivatedRoute>();
  private readonly ready = signal(false);
  private urlVersion = 0;
  readonly stored = storedSignal('router');

  private readonly modData = toObservable(this.settingsStore.modData);
  private readonly modHash = toObservable(this.settingsStore.modHash);

  get empty(): ZipData<LabParams> {
    return { bare: {}, hash: {} };
  }

  get emptyRecipeSettingsInfo(): ZipRecipeSettingsInfo {
    return { idMap: {}, list: [] };
  }

  get emptyMachineSettings(): ZipMachineSettings {
    return { moduleMap: {}, beaconMap: {} };
  }

  constructor() {
    this.route$
      .pipe(
        switchMap((r) =>
          combineLatest({
            params: r.params,
            queryParams: r.queryParams,
          }),
        ),
        /** Skip any navigations triggered by `RouterSync.updateUrl` */
        filter(
          () =>
            !(
              this.router.currentNavigation()?.extras.info as
                | { sync?: true }
                | undefined
            )?.sync,
        ),
        switchMap(({ params, queryParams }) => {
          this.urlVersion++;
          this.ready.set(false);
          const { gpMode, ...workspace } = queryParams as Params;
          return from(this.unzipQueryParams(workspace)).pipe(
            map((unpacked) => {
              const restored = this.migration.migrate(
                (params['id'] as string | undefined) ?? DEFAULT_MOD,
                unpacked,
              );
              // A mode chosen in Gypsosia overrides just the view of the
              // restored factory plan. The next URL sync drops the hint.
              if (gpMode === 'draft' || gpMode === 'bases') {
                const plan = decodeBasePlan(restored.params.bp);
                restored.params.bp = encodeBasePlan({ ...plan, mode: gpMode });
              }
              return restored;
            }),
            // End only this attempted restore. Subsequent links still need
            // the same route subscription, including in the current tab.
            catchError((error: unknown) => {
              this.recoverWorkspace(error);
              return EMPTY;
            }),
            takeWhile(() => !this.appRef.destroyed),
            filter(({ modId }) => {
              if (modId === DEFAULT_MOD) return true;
              void this.router.navigateByUrl(`/${DEFAULT_MOD}`, {
                replaceUrl: true,
              });
              return false;
            }),
            tap(({ modId }) => {
              if (this.settingsStore.modId() !== modId) {
                this.settingsStore.apply({ modId });
                this.appRef.tick();
              }
            }),
            // Cancel the old plan's wait for game data as soon as another
            // URL arrives, even if the new URL is still decompressing.
            combineLatestWith(this.modData, this.modHash),
          );
        }),
        filter(
          (
            x,
          ): x is [
            { modId: string; params: LabParams; isBare: boolean },
            ModData,
            ModHash,
          ] => x[1] != null && x[2] != null,
        ),
        // Detach from the route itself on teardown, including any pending
        // decompression. A later URL must not reach a destroyed workspace.
        takeUntilDestroyed(),
      )
      .subscribe(([{ modId, params, isBare }, modData, modHash]) => {
        if (this.ownsPlanUrl || this.router.url === '/error') return;
        try {
          this.updateState(modId, params, isBare, modData, modHash);
        } catch (error) {
          this.recoverWorkspace(error);
        }
      });

    effect(() => {
      const ready = this.ready();
      const hash = this.settingsStore.modHash();
      if (!ready || !hash) return;
      const objectives = this.objectivesStore.state();
      const items = this.itemsStore.state();
      const recipes = this.recipesStore.state();
      const machines = this.machinesStore.state();
      const settings = this.settingsStore.state();
      const table = this.tableStore.state();
      const data = this.settingsStore.dataset();
      const endfield = this.endfieldStore.state();

      this.state.next({
        objectives,
        items,
        recipes,
        machines,
        settings,
        table,
        data,
        hash,
        endfield,
        basePlan: this.basePlanStore.state(),
      });
    });

    this.state
      .pipe(
        map((z) => this.zipState(z)),
        tap((z) => {
          this.zipConfig.set(z.config);
        }),
        switchMap((z) => this.updateUrl(z)),
        takeUntilDestroyed(),
      )
      .subscribe();
  }

  private recoverWorkspace(error: unknown): void {
    if (this.ownsPlanUrl) return;
    const { gpMode, ...query } =
      this.router.routerState.snapshot.root.queryParams;
    if (!Object.keys(query).length) throw error;
    console.warn('Could not read the factory plan', error);
    this.urlVersion++;
    this.ready.set(false);
    // Only discard the failed automatic resume. A broken incoming link
    // must leave a different previous workspace and all named saves intact.
    const cached = savedWorkspace(this.router, this.stored());
    if (cached && JSON.stringify(cached.queryParams) === JSON.stringify(query))
      this.stored.set(undefined);
    void this.router.navigate([DEFAULT_MOD], {
      replaceUrl: true,
      info: invalidWorkspace,
    });
  }

  private get ownsPlanUrl(): boolean {
    return (
      this.router.routerState.snapshot.root.firstChild?.data['ownsPlanUrl'] ===
      true
    );
  }

  async updateUrl(zState: ZipState): Promise<void> {
    // switchMap unsubscribes from the promise, but cannot stop a pending
    // compression from navigating after another edit or a restore.
    const version = ++this.urlVersion;
    const queryParams = await this.getHash(zState);
    // Preferences may change the dataset after the main workspace has closed.
    // A standalone planner owns its fragment and its own saved state.
    if (
      this.appRef.destroyed ||
      version !== this.urlVersion ||
      this.ownsPlanUrl ||
      this.router.url === '/error'
    )
      return;
    // Consume the mode hint in place. Otherwise Back returns to the hint,
    // whose next synchronization would push the same factory URL again.
    const switching =
      this.router.routerState.snapshot.root.queryParamMap.has('gpMode');
    const target = { queryParams, preserveFragment: true };
    const expected = this.router.serializeUrl(
      this.router.createUrlTree([], target),
    );
    const navigated = await this.router.navigate([], {
      ...target,
      ...(switching && { replaceUrl: true }),
      // Use sync: true to indicate we should not re-apply this state
      info: { sync: true },
    });

    if (
      this.appRef.destroyed ||
      version !== this.urlVersion ||
      this.ownsPlanUrl
    )
      return;
    // Angular also skips a navigation when the incoming URL is already
    // canonical. It is safe to cache that URL, but not a cancelled redirect.
    if (!navigated && this.router.url !== expected) return;

    // Cache url state unless on the landing page, check via number of /
    const pathSegments = this.router.url.split('/');
    if (pathSegments.length > 2) this.stored.set(this.router.url);
  }

  zipState(state: State): ZipState {
    const {
      objectives,
      items,
      recipes,
      machines,
      settings,
      table,
      data,
      hash,
      endfield,
    } = state;
    const zState = this.zipModulesBeacons(
      objectives,
      recipes,
      machines,
      settings,
      hash,
    );

    this.zipObjectives(zState, objectives, hash);
    this.zipItems(zState, items, hash);
    this.zipRecipes(zState, recipes, hash);
    this.zipMachines(zState, machines, hash);
    this.zipSettings(zState, settings, Object.keys(objectives), data, hash);
    this.zipTable(zState, table);
    if (settings.modId === DEFAULT_MOD && state.basePlan) {
      const plan = encodeBasePlan(state.basePlan);
      if (plan != null) {
        zState.config.bare.bp = plan;
        zState.config.hash.bp = plan;
      }
    }
    if (settings.modId === DEFAULT_MOD && endfield != null) {
      const ef = encodeEndfield(endfield);
      if (ef != null) {
        zState.config.bare.ef = ef;
        zState.config.hash.ef = ef;
      }
    }
    return zState;
  }

  async stepHref(
    step: Step,
    config: ZipData<LabParams>,
  ): Promise<LabParams | null> {
    const hash = this.settingsStore.modHash();
    if (hash == null) return null;

    let objectives: Record<string, ObjectiveState> | undefined;
    const workspaceLink =
      resourceFromObjectiveId(step.recipeObjectiveId) != null ||
      (step.recipeId != null &&
        (this.recipesStore.transferRecipeIds().has(step.recipeId) ||
          (this.settingsStore
            .endfieldData()
            ?.environment?.runs.some((run) => run.id === step.recipeId) ??
            false)));
    if (workspaceLink) {
      objectives = this.objectivesStore.state();
    } else if (step.itemId != null && step.items != null) {
      objectives = {
        ['1']: {
          id: '1',
          targetId: step.itemId,
          value: step.items,
          unit: ObjectiveUnit.Items,
          type: ObjectiveType.Output,
        },
      };
    } else if (step.recipeId != null && step.machines != null) {
      objectives = {
        ['1']: {
          id: '1',
          targetId: step.recipeId,
          value: step.machines,
          unit: ObjectiveUnit.Machines,
          type: ObjectiveType.Output,
        },
      };
    }

    if (objectives == null) return null;

    const stepConfig: ZipData<LabParams> = workspaceLink
      ? config
      : { bare: { ...config.bare }, hash: { ...config.hash } };
    if (!workspaceLink) {
      delete stepConfig.bare.och;
      delete stepConfig.hash.och;
      delete stepConfig.bare.bp;
      delete stepConfig.hash.bp;
    }
    const zState: ZipState = workspaceLink
      ? this.zipModulesBeacons(
          objectives,
          this.recipesStore.state(),
          this.machinesStore.state(),
          this.settingsStore.state(),
          hash,
        )
      : {
          objectives: this.empty,
          config: stepConfig,
          objectiveSettings: this.emptyMachineSettings,
          recipeSettings: this.emptyMachineSettings,
          machineSettings: this.emptyMachineSettings,
        };
    if (workspaceLink) zState.config = stepConfig;

    this.zipObjectives(zState, objectives, hash);
    return await this.getHash(zState);
  }

  async getHashParams(hash: LabParams): Promise<LabParams> {
    const hashStr = this.toString(hash as Params);
    const zStr = await this.compression.deflate(hashStr);
    return {
      z: zStr,
      v: this.version,
    };
  }

  async getHash(zState: ZipState): Promise<LabParams> {
    const bare = spread(
      zState.objectives.bare,
      zState.config.bare,
      this.zipTail,
    );

    const hash = spread(
      zState.objectives.hash,
      zState.config.hash,
      this.zipTail,
    );
    const zip = await this.getHashParams(hash);

    const bareStr = this.toString(bare as Params);
    const bareLen = bareStr.length;
    const zipStr = this.toString(zip as Params);
    const zipLen = zipStr.length;
    return bareLen < Math.max(zipLen, MIN_ZIP) ? bare : zip;
  }

  toParams(value: string): Params {
    const sections = value.split('&');
    if (sections.some((s) => !s.includes('='))) {
      // Need to parse out < V11 hashed state without '=' delimiter
      return sections.reduce((e: Params, v) => {
        e[v[0]] = v.substring(1);
        return e;
      }, {});
    }
    return sections.reduce((e: Params, v) => {
      const [key, value] = v.split('=');
      if (e[key] == null) e[key] = value;
      else if (Array.isArray(e[key])) e[key].push(value);
      else e[key] = [e[key], value];
      return e;
    }, {});
  }

  toString(value: Params): string {
    return Object.keys(value)
      .flatMap((k) => {
        const v = value[k];
        if (Array.isArray(v)) return v.map((e) => `${k}=${e}`);
        else if (v) return `${k}=${v}`;
        return [];
      }, '')
      .join('&');
  }

  async unzipQueryParams(queryParams: Params): Promise<Params> {
    const zip = queryParams['z'];
    if (zip != null) {
      try {
        // Upgrade V0 query-unsafe zipped characters
        const zSafe = asString(zip)
          .replace(/\+/g, '-')
          .replace(/\//g, '.')
          .replace(/=/g, '_');
        const unzip = await this.compression.inflate(zSafe);
        queryParams = this.toParams(unzip);
        queryParams['z'] = zip;
      } catch (err) {
        console.error(err);
        throw new Error('RouterService failed to parse url', { cause: err });
      }
    }
    return queryParams;
  }

  updateState(
    modId: string | undefined,
    params: LabParams,
    isBare: boolean,
    modData: ModData,
    modHash: ModHash,
  ): void {
    if (modId == null && Object.keys(params).length === 0) {
      // Nothing to set up
      this.ready.set(true);
      return;
    }

    const hash = isBare ? undefined : modHash;
    const ms = this.unzipModules(params, hash);
    const bs = this.unzipBeacons(params, ms, hash);
    const state: PartialState = {};
    state.objectivesState = this.unzipObjectives(params, ms, bs, hash);
    state.itemsState = this.unzipItems(params, hash);
    state.recipesState = this.unzipRecipes(params, ms, bs, hash);
    state.machinesState = this.unzipMachines(params, ms, bs, hash);
    const objectiveIds = state.objectivesState
      ? Object.keys(state.objectivesState)
      : [];
    state.settingsState = this.unzipSettings(
      modId,
      params,
      bs,
      objectiveIds,
      modData,
      modHash,
      hash,
    );
    state.tableState = this.unzipTable(params);

    if (modId === DEFAULT_MOD) {
      const basePlan = decodeBasePlan(params.bp);
      this.endfieldStore.set(decodeEndfield(params.ef, modData));
      this.basePlanStore.set(basePlan);
    }
    this.dispatch(state);
  }

  dispatch(state: PartialState): void {
    this.objectivesStore.load(state.objectivesState);
    this.itemsStore.load(state.itemsState);
    this.recipesStore.load(state.recipesState);
    this.machinesStore.load(state.machinesState);
    this.settingsStore.load(state.settingsState);
    this.tableStore.load(state.tableState);
    this.ready.set(true);
  }

  zipModulesBeacons(
    objectives: Record<string, ObjectiveState>,
    recipes: Record<string, RecipeState>,
    machines: Record<string, MachineState>,
    settings: SettingsState,
    hash: ModHash,
  ): ZipState {
    const modulesInfo = this.emptyRecipeSettingsInfo;
    const beaconsInfo = this.emptyRecipeSettingsInfo;

    const zip = (
      record: Record<string, ObjectiveState | RecipeState | MachineState>,
    ): ZipMachineSettings => {
      return this.zipMachineSettings(record, modulesInfo, beaconsInfo, hash);
    };
    const objectiveSettings = zip(objectives);
    const recipeSettings = zip(recipes);
    const machineSettings = zip(machines);

    let beacons: number[] | undefined;
    if (settings.beacons) {
      const moduleMap = this.beaconModuleMap(
        settings.beacons,
        modulesInfo,
        hash,
      );
      beacons = this.zipBeaconArray(
        settings.beacons,
        moduleMap,
        beaconsInfo,
        hash,
      );
    }

    const config = this.empty;
    const type = ['bare', 'hash'] as const;
    const data = [
      ['e', modulesInfo.list],
      ['b', beaconsInfo.list],
    ] as const;
    data.forEach(([section, list]) => {
      list.forEach((e) => {
        type.forEach((t) => {
          if (config[t][section] == null) config[t][section] = [e[t]];
          else config[t][section].push(e[t]);
        });
      });
    });

    return {
      objectives: this.empty,
      config,
      objectiveSettings,
      recipeSettings,
      machineSettings,
      beacons,
    };
  }

  zipMachineSettings(
    state: Record<string, ObjectiveState | RecipeState | MachineState>,
    modulesInfo: ZipRecipeSettingsInfo,
    beaconsInfo: ZipRecipeSettingsInfo,
    hash: ModHash,
  ): ZipMachineSettings {
    const result = this.emptyMachineSettings;
    for (const id of Object.keys(state)) {
      const value = state[id];
      if (value.modules != null) {
        result.moduleMap[id] = this.zipModuleArray(
          value.modules,
          modulesInfo,
          hash,
        );
      }

      if (value.beacons != null) {
        const moduleMap = this.beaconModuleMap(
          value.beacons,
          modulesInfo,
          hash,
        );
        result.beaconMap[id] = this.zipBeaconArray(
          value.beacons,
          moduleMap,
          beaconsInfo,
          hash,
        );
      }
    }

    return result;
  }

  beaconModuleMap(
    beacons: BeaconSettings[],
    modulesInfo: ZipRecipeSettingsInfo,
    hash: ModHash,
  ): (number[] | undefined)[] {
    return beacons.map((beacon) => {
      if (beacon.modules == null) return;
      return this.zipModuleArray(beacon.modules, modulesInfo, hash);
    });
  }

  zipModuleArray(
    values: ModuleSettings[],
    modulesInfo: ZipRecipeSettingsInfo,
    hash: ModHash,
  ): number[] {
    return values.map((obj) => {
      const count = this.zip.zipRational(obj.count);
      const zip: ZipData = {
        bare: this.zip.zipFields([count, this.zip.zipString(obj.id)]),
        hash: this.zip.zipFields([
          count,
          this.zip.zipNString(obj.id, hash.modules),
        ]),
      };

      if (modulesInfo.idMap[zip.bare] == null) {
        modulesInfo.idMap[zip.bare] = modulesInfo.list.length;
        modulesInfo.list.push(zip);
      }

      return modulesInfo.idMap[zip.bare];
    });
  }

  unzipModules(params: LabParams, hash?: ModHash): ModuleSettings[] {
    if (params.e == null) return [];
    return params.e.map((module) => {
      const s = module.split(ZFIELDSEP);
      let i = 0;
      const obj: ModuleSettings = {
        count: this.zip.parseRational(s[i++]),
        id: this.zip.parseString(s[i], hash?.modules),
      };

      prune(obj);
      return obj;
    });
  }

  zipBeaconArray(
    beacons: BeaconSettings[],
    moduleMap: (number[] | undefined)[],
    beaconsInfo: ZipRecipeSettingsInfo,
    hash: ModHash,
  ): number[] {
    return beacons.map((obj, i) => {
      const count = this.zip.zipRational(obj.count);
      const modules = this.zip.zipArray(moduleMap[i]);
      const total = this.zip.zipRational(obj.total);
      const zip: ZipData = {
        bare: this.zip.zipFields([
          count,
          modules,
          this.zip.zipString(obj.id),
          total,
        ]),
        hash: this.zip.zipFields([
          count,
          modules,
          this.zip.zipNString(obj.id, hash.beacons),
          total,
        ]),
      };

      if (beaconsInfo.idMap[zip.bare] == null) {
        beaconsInfo.idMap[zip.bare] = beaconsInfo.list.length;
        beaconsInfo.list.push(zip);
      }

      return beaconsInfo.idMap[zip.bare];
    });
  }

  unzipBeacons(
    params: LabParams,
    moduleSettings: ModuleSettings[],
    hash?: ModHash,
  ): BeaconSettings[] {
    if (params.b == null) return [];
    return params.b.map((beacon) => {
      const s = beacon.split(ZFIELDSEP);
      let i = 0;
      const obj: BeaconSettings = {
        count: this.zip.parseRational(s[i++]),
        modules: this.zip.parseIndices(s[i++], moduleSettings),
        id: this.zip.parseString(s[i++], hash?.beacons),
        total: this.zip.parseRational(s[i]),
      };

      prune(obj);
      return obj;
    });
  }

  zipObjectives(
    data: ZipState,
    objectives: Record<string, ObjectiveState>,
    hash: ModHash,
  ): void {
    const ids = Object.keys(objectives);
    if (!ids.length) return;

    const list = ids.map((i) => objectives[i]);
    data.objectives.bare.o = [];
    data.objectives.hash.o = [];
    for (const obj of list) {
      const value = this.zip.zipDiffRational(obj.value, rational.one);
      const unit = this.zip.zipDiffNumber(obj.unit, ObjectiveUnit.Items);
      const type = this.zip.zipDiffNumber(obj.type, ObjectiveType.Output);
      const modules = this.zip.zipArray(
        data.objectiveSettings.moduleMap[obj.id],
      );
      const beacons = this.zip.zipArray(
        data.objectiveSettings.beaconMap[obj.id],
      );
      const overclock = this.zip.zipNumber(obj.overclock);

      data.objectives.bare.o.push(
        this.zip.zipFields([
          obj.targetId,
          value,
          unit,
          type,
          this.zip.zipString(obj.machineId),
          modules,
          beacons,
          overclock,
          this.zip.zipString(obj.fuelId),
        ]),
      );
      data.objectives.hash.o.push(
        this.zip.zipFields([
          this.zip.zipNString(
            obj.targetId,
            isRecipeObjective(obj) ? hash.recipes : hash.items,
          ),
          value,
          unit,
          type,
          this.zip.zipNString(obj.machineId, hash.machines),
          modules,
          beacons,
          overclock,
          this.zip.zipNString(obj.fuelId, hash.fuels),
        ]),
      );
    }
  }

  unzipObjectives(
    params: LabParams,
    moduleSettings: ModuleSettings[],
    beaconSettings: BeaconSettings[],
    hash?: ModHash,
  ): Record<string, ObjectiveState> | undefined {
    if (params.o == null) return;

    const state: Record<string, ObjectiveState> = {};
    let index = 1;
    for (const itemObjective of params.o) {
      const s = itemObjective.split(ZFIELDSEP);
      let i = 0;
      const id = index.toString();
      const obj: ObjectiveState = {
        id: index.toString(),
        targetId: s[i++], // Convert to real id after determining unit, if hashed
        value: coalesce(this.zip.parseRational(s[i++]), rational.one),
        unit: this.zip.parseNumber(s[i++]) ?? ObjectiveUnit.Items,
        type: this.zip.parseNumber(s[i++]) ?? ObjectiveType.Output,
        machineId: this.zip.parseString(s[i++], hash?.machines),
        modules: this.zip.parseIndices(s[i++], moduleSettings),
        beacons: this.zip.parseIndices(s[i++], beaconSettings),
        overclock: this.zip.parseRational(s[i++]),
        fuelId: this.zip.parseString(s[i], hash?.fuels),
      };

      if (hash) {
        obj.targetId = coalesce(
          this.zip.parseNString(
            obj.targetId,
            isRecipeObjective(obj) ? hash.recipes : hash.items,
          ),
          '',
        );
      }

      prune(obj);
      state[id] = obj;
      index++;
    }

    return state;
  }

  zipItems(
    data: ZipState,
    state: Record<string, ItemState>,
    hash: ModHash,
  ): void {
    const keys = Object.keys(state);
    if (!keys.length) return;

    data.config.bare.i = [];
    data.config.hash.i = [];
    for (const id of keys) {
      const obj = state[id];
      data.config.bare.i.push(
        this.zip.zipFields([
          id,
          this.zip.zipString(obj.beltId),
          this.zip.zipString(obj.wagonId),
          this.zip.zipRational(obj.stack),
          this.zip.zipBool(obj.excludeRockets),
        ]),
      );
      data.config.hash.i.push(
        this.zip.zipFields([
          this.zip.zipNString(id, hash.items),
          this.zip.zipNString(obj.beltId, hash.belts),
          this.zip.zipNString(obj.wagonId, hash.wagons),
          this.zip.zipRational(obj.stack),
          this.zip.zipBool(obj.excludeRockets),
        ]),
      );
    }
  }

  unzipItems(
    params: LabParams,
    hash?: ModHash,
  ): Record<string, ItemState> | undefined {
    if (params.i == null) return;

    const state: Record<string, ItemState> = {};
    for (const item of params.i) {
      const s = item.split(ZFIELDSEP);
      let i = 0;
      const id = coalesce(this.zip.parseString(s[i++], hash?.items), '');
      const obj: ItemState = {
        beltId: this.zip.parseString(s[i++], hash?.belts),
        wagonId: this.zip.parseString(s[i++], hash?.wagons),
        stack: this.zip.parseRational(s[i++]),
        excludeRockets: this.zip.parseBool(s[i]),
      };

      prune(obj);
      if (Object.keys(obj).length) state[id] = obj;
    }

    return state;
  }

  zipRecipes(
    data: ZipState,
    state: Record<string, RecipeState>,
    hash: ModHash,
  ): void {
    const keys = Object.keys(state);
    if (!keys.length) return;

    data.config.bare.r = [];
    data.config.hash.r = [];
    for (const id of keys) {
      const obj = state[id];
      const modules = this.zip.zipArray(data.recipeSettings.moduleMap[id]);
      const beacons = this.zip.zipArray(data.recipeSettings.beaconMap[id]);
      const overclock = this.zip.zipNumber(obj.overclock);
      const cost = this.zip.zipNumber(obj.cost);
      const prod = this.zip.zipNumber(obj.productivity);
      data.config.bare.r.push(
        this.zip.zipFields([
          id,
          this.zip.zipString(obj.machineId),
          modules,
          beacons,
          overclock,
          cost,
          this.zip.zipString(obj.fuelId),
          prod,
        ]),
      );
      data.config.hash.r.push(
        this.zip.zipFields([
          this.zip.zipNString(id, hash.recipes),
          this.zip.zipNString(obj.machineId, hash.machines),
          modules,
          beacons,
          overclock,
          cost,
          this.zip.zipNString(obj.fuelId, hash.fuels),
          prod,
        ]),
      );
    }
  }

  unzipRecipes(
    params: LabParams,
    moduleSettings: ModuleSettings[],
    beaconSettings: BeaconSettings[],
    hash?: ModHash,
  ): Record<string, RecipeState> | undefined {
    if (params.r == null) return;

    const state: Record<string, RecipeState> = {};
    for (const recipe of params.r) {
      const s = recipe.split(ZFIELDSEP);
      let i = 0;
      const id = coalesce(this.zip.parseString(s[i++], hash?.recipes), '');
      const obj: RecipeState = {
        machineId: this.zip.parseString(s[i++], hash?.machines),
        modules: this.zip
          .parseArray(s[i++])
          ?.map((i) => moduleSettings[Number(i)] ?? {}),
        beacons: this.zip
          .parseArray(s[i++])
          ?.map((i) => beaconSettings[Number(i)] ?? {}),
        overclock: this.zip.parseRational(s[i++]),
        cost: this.zip.parseRational(s[i++]),
        fuelId: this.zip.parseString(s[i++], hash?.fuels),
        productivity: this.zip.parseRational(s[i]),
      };

      prune(obj);
      if (Object.keys(obj).length) state[id] = obj;
    }

    return state;
  }

  zipMachines(
    data: ZipState,
    state: Record<string, MachineState>,
    hash: ModHash,
  ): void {
    const keys = Object.keys(state);
    if (!keys.length) return;

    data.config.bare.m = [];
    data.config.hash.m = [];
    for (const id of keys) {
      const obj = state[id];
      const modules = this.zip.zipArray(data.machineSettings.moduleMap[id]);
      const beacons = this.zip.zipArray(data.machineSettings.beaconMap[id]);
      const overclock = this.zip.zipNumber(obj.overclock);
      data.config.bare.m.push(
        this.zip.zipFields([
          id,
          modules,
          beacons,
          this.zip.zipString(obj.fuelId),
          overclock,
        ]),
      );
      data.config.hash.m.push(
        this.zip.zipFields([
          this.zip.zipNString(id, hash.machines),
          modules,
          beacons,
          this.zip.zipNString(obj.fuelId, hash.fuels),
          overclock,
        ]),
      );
    }
  }

  unzipMachines(
    params: LabParams,
    moduleSettings: ModuleSettings[],
    beaconSettings: BeaconSettings[],
    hash?: ModHash,
  ): Record<string, MachineState> | undefined {
    if (params.m == null) return;

    const state: Record<string, MachineState> = {};
    for (const machine of params.m) {
      const s = machine.split(ZFIELDSEP);
      let i = 0;
      const id = coalesce(this.zip.parseString(s[i++], hash?.machines), '');
      const obj: MachineState = {
        modules: this.zip
          .parseArray(s[i++])
          ?.map((i) => moduleSettings[Number(i)] ?? {}),
        beacons: this.zip
          .parseArray(s[i++])
          ?.map((i) => beaconSettings[Number(i)] ?? {}),
        fuelId: this.zip.parseString(s[i++], hash?.fuels),
        overclock: this.zip.parseRational(s[i]),
      };

      prune(obj);
      if (Object.keys(obj).length) state[id] = obj;
    }

    return state;
  }

  zipSettings(
    zState: ZipState,
    state: SettingsState,
    objectiveIds: string[],
    data: Dataset,
    hash: ModHash,
  ): void {
    const init = initialSettingsState;
    // Subset ranges are decoded against the full hash even in bare links.
    const itemIds = hash.items.filter(notNullish);
    const recipeIds = hash.recipes.filter(notNullish);

    // Set up shorthand functions to zip state
    const set = this.zip.set(zState.config, state, init);
    const sub = set(this.zip.zipDiffSubset.bind(this.zip));
    const num = set(this.zip.zipDiffNumber.bind(this.zip));
    const bln = set(this.zip.zipDiffBool.bind(this.zip));
    const str = set(this.zip.zipDiffString.bind(this.zip));
    const rat = set(this.zip.zipDiffRational.bind(this.zip));
    const rnk = set(this.zip.zipDiffArray.bind(this.zip));
    const arr = set(this.zip.zipDiffIndices.bind(this.zip));

    // Zip state
    sub('och', (s) => s.checkedObjectiveIds, objectiveIds);
    num('omt', (s) => s.maximizeType);
    bln('orm', (s) => s.requireMachinesOutput);
    num('odr', (s) => s.displayRate);
    sub('iex', (s) => s.excludedItemIds, itemIds, hash.items);
    sub('ich', (s) => s.checkedItemIds, itemIds, hash.items);
    rnk('ibe', (s) => s.beltRankIds, hash.belts);
    rnk('icw', (s) => s.wagonRankIds, hash.wagons);
    rat('ifr', (s) => s.flowRate);
    rat('ist', (s) => s.stack);
    sub('rex', (s) => s.excludedRecipeIds, recipeIds, hash.recipes);
    sub('rch', (s) => s.checkedRecipeIds, recipeIds, hash.recipes);
    rat('rcm', (s) => s.recipeCostMultiplier);
    bln('rnp', (s) => s.netProductionOnly);
    num('mpr', (s) => s.preset);
    rnk('mmr', (s) => s.machineRankIds, hash.machines);
    rnk('mfr', (s) => s.fuelRankIds, hash.fuels);
    rnk('mer', (s) => s.moduleRankIds, hash.modules);
    arr('mbe', (s) => (s === init ? undefined : zState.beacons));
    rat('moc', (s) => s.overclock);
    rat('mbr', (s) => s.beaconReceivers);
    str('mps', (s) => s.proliferatorSprayId, hash.modules);
    rat('bmi', (s) => s.miningBonus);
    rat('bre', (s) => s.researchBonus);
    rat('brp', (s) => s.researchProductivity);
    sub(
      'tre',
      (s) => s.researchedTechnologyIds,
      data.technologyIds,
      hash.technologies,
    );
    sub(
      'loc',
      (s) => s.locationIds,
      data.locationIds,
      coalesce(hash.locations, []),
    );
    rat('cfa', (s) => s.costs.factor);
    rat('cma', (s) => s.costs.machine);
    rat('cfp', (s) => s.costs.footprint);
    rat('cun', (s) => s.costs.unproduceable);
    rat('cex', (s) => s.costs.excluded);
    rat('csu', (s) => s.costs.surplus);
    rat('cmx', (s) => s.costs.maximize);
    rat('cre', (s) => s.costs.recycling);
  }

  unzipSettings(
    modId: string | undefined,
    params: LabParams,
    beaconSettings: BeaconSettings[],
    objectiveIds: string[],
    modData: ModData,
    modHash: ModHash,
    hash?: ModHash,
  ): PartialSettingsState | undefined {
    // Set up shorthand functions to parse state
    const get = this.zip.get(params);
    const sub = get(this.zip.parseSubset.bind(this.zip));
    const num = get(this.zip.parseNumber.bind(this.zip));
    const bln = get(this.zip.parseBool.bind(this.zip));
    const str = get(this.zip.parseString.bind(this.zip));
    const rat = get(this.zip.parseRational.bind(this.zip));
    const rnk = get(this.zip.parseArray.bind(this.zip));
    const arr = get(this.zip.parseIndices.bind(this.zip));

    const obj: PartialSettingsState = {
      modId,
      checkedObjectiveIds: sub('och', objectiveIds),
      maximizeType: num('omt'),
      requireMachinesOutput: bln('orm'),
      displayRate: num('odr'),
      excludedItemIds: sub('iex', modHash.items),
      checkedItemIds: sub('ich', modHash.items),
      beltRankIds: rnk('ibe', hash?.belts),
      wagonRankIds: rnk('icw', hash?.wagons),
      flowRate: rat('ifr'),
      stack: rat('ist'),
      excludedRecipeIds: sub('rex', modHash.recipes),
      checkedRecipeIds: sub('rch', modHash.recipes),
      recipeCostMultiplier: rat('rcm'),
      netProductionOnly: bln('rnp'),
      preset: num('mpr'),
      machineRankIds: rnk('mmr', hash?.machines),
      fuelRankIds: rnk('mfr', hash?.fuels),
      moduleRankIds: rnk('mer', hash?.modules),
      beacons: arr('mbe', beaconSettings),
      overclock: rat('moc'),
      beaconReceivers: rat('mbr'),
      proliferatorSprayId: str('mps', hash?.modules),
      miningBonus: rat('bmi'),
      researchBonus: rat('bre'),
      researchProductivity: rat('brp'),
      researchedTechnologyIds: sub('tre', modHash.technologies),
      locationIds: sub('loc', coalesce(modHash.locations, [])),
    };

    const costs: Partial<CostSettings> = {
      factor: rat('cfa'),
      machine: rat('cma'),
      footprint: rat('cfp'),
      unproduceable: rat('cun'),
      excluded: rat('cex'),
      surplus: rat('csu'),
      maximize: rat('cmx'),
      recycling: rat('cre'),
    };

    const mps = this.migration.parseSet.bind(this.migration);
    if (params.v10iex) obj.excludedItemIds = mps(params.v10iex, hash?.items);
    if (params.v10ich) obj.checkedItemIds = mps(params.v10ich, hash?.items);
    if (params.v10rex)
      obj.excludedRecipeIds = mps(params.v10rex, hash?.recipes);
    if (params.v10rch) obj.checkedRecipeIds = mps(params.v10rch, hash?.recipes);
    if (params.v10tre) {
      obj.researchedTechnologyIds = mps(params.v10tre, hash?.technologies);
      obj.researchedTechnologyIds =
        this.migration.restoreV10ResearchedTechnologies(
          obj.researchedTechnologyIds,
          modData,
        );
    }

    // Reject unreadable units before the solver or the view dereferences
    // their labels. Never reinterpret production quantities in a new unit.
    if (
      obj.displayRate != null &&
      !Object.hasOwn(displayRateInfo, obj.displayRate)
    )
      throw new Error('Invalid display rate');
    if (obj.machineRankIds?.some((id) => !modHash.machines.includes(id)))
      throw new Error('Invalid machine priority');

    prune(costs);
    if (Object.keys(costs).length) obj.costs = costs;

    prune(obj);
    if (!Object.keys(obj).length) return;

    return obj;
  }

  zipTable(zState: ZipState, state: TableState): void {
    const init = initialTableState;

    // Set up shorthand functions to zip state
    const set = this.zip.set(zState.config, state, init);
    const num = set(this.zip.zipDiffNumber.bind(this.zip));
    const bln = set(this.zip.zipDiffBool.bind(this.zip));
    const str = set(this.zip.zipDiffString.bind(this.zip));

    // Zip state
    str('tfi', (s) => s.filter);
    str('tso', (s) => s.sort);
    bln('tas', (s) => s.asc);
    num('tpg', (s) => s.page);
    num('tro', (s) => s.rows);
  }

  unzipTable(params: LabParams): Partial<TableState> | undefined {
    // Set up shorthand functions to parse state
    const get = this.zip.get(params);
    const num = get(this.zip.parseNumber.bind(this.zip));
    const bln = get(this.zip.parseBool.bind(this.zip));
    const str = get(this.zip.parseString.bind(this.zip));

    const obj: Partial<TableState> = {
      filter: str('tfi'),
      sort: str('tso'),
      asc: bln('tas'),
      page: num('tpg'),
      rows: num('tro'),
    };

    prune(obj);
    if (!Object.keys(obj).length) return;

    return obj;
  }
}
