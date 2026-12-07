import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  InputSignal,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AccordionModule } from 'primeng/accordion';
import { ButtonModule } from 'primeng/button';
import { CardModule } from 'primeng/card';
import { CheckboxModule } from 'primeng/checkbox';
import { DropdownModule } from 'primeng/dropdown';
import { FieldsetModule } from 'primeng/fieldset';
import { MessagesModule } from 'primeng/messages';
import { OrderListModule } from 'primeng/orderlist';
import { ToggleButtonModule } from 'primeng/togglebutton';
import { TooltipModule } from 'primeng/tooltip';

import { InputNumberComponent } from '~/components/input-number/input-number.component';
import { NoDragDirective } from '~/directives/no-drag.directive';
import { getDomainTransferSources } from '~/helpers/domain-transfer';
import { ObjectiveType } from '~/models/enum/objective-type';
import { ObjectiveUnit } from '~/models/enum/objective-unit';
import { ObjectiveState } from '~/models/objective';
import { fromNumber, Rational, rational } from '~/models/rational';
import { IconSmClassPipe } from '~/pipes/icon-class.pipe';
import { TranslatePipe } from '~/pipes/translate.pipe';
import { ContentService } from '~/services/content.service';
import { RouterService } from '~/services/router.service';
import { ItemsService } from '~/store/items.service';
import { ObjectivesService } from '~/store/objectives.service';
import { RecipesService } from '~/store/recipes.service';
import { SettingsService } from '~/store/settings.service';

const rational20 = fromNumber(20);
const rational60 = fromNumber(60);
const rational1d60 = rational60.reciprocal();
const waterNodeRecipeIds = ['sewage-treat', 'sewage-treat-export'];

@Component({
  selector: 'lab-resource-input',
  standalone: true,
  imports: [
    AccordionModule,
    FormsModule,
    ButtonModule,
    CardModule,
    CheckboxModule,
    DropdownModule,
    FieldsetModule,
    MessagesModule,
    OrderListModule,
    ToggleButtonModule,
    TooltipModule,
    IconSmClassPipe,
    InputNumberComponent,
    TranslatePipe,
    NoDragDirective,
  ],
  templateUrl: './resource-input.component.html',
  styleUrl: './resource-input.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ResourceInputComponent {
  contentSvc = inject(ContentService);
  itemsSvc = inject(ItemsService);
  recipesSvc = inject(RecipesService);
  settingsSvc = inject(SettingsService);
  objectivesSvc = inject(ObjectivesService);
  routerSvc = inject(RouterService);

  settings = this.settingsSvc.settings;
  itemsState = this.itemsSvc.settings;
  data = this.recipesSvc.adjustedDataset;
  objectives = computed(() => [...this.objectivesSvc.objectives()]);

  readonly limitItems: InputSignal<{ id: string; recipe: string }[]> = input([
    { id: 'originium_ore', recipe: 'originium_ore' },
    { id: 'quartz_sand', recipe: 'quartz_sand' },
    { id: 'iron_ore', recipe: 'iron_ore' },
    { id: 'copper_ore', recipe: 'copper_ore-liquid_water' },
    { id: 'gas_xiranite', recipe: 'gas_xiranite' },
    { id: 'gas_inert', recipe: 'gas_inert' },
  ]);
  enableLimitItems = signal(false);
  limitItemsNum = signal<Record<string, Rational>>({});

  readonly limitMachines: InputSignal<string[]> = input(['xiranite_oven_1']);
  enableLimitMachines = signal(false);
  limitMachinesNum = signal<Record<string, Rational>>({});

  enableDomainTransfer = signal(false);
  disableWaterNode = signal(false);
  transferSourceOptions = computed(() => {
    return getDomainTransferSources(this.data(), this.settings().locationIds);
  });
  transferSource = signal<string>('');

  ready = signal(false);

  oneKeyConfig: {
    id: string;
    icon: string;
    name: string;
    clearLoc?: boolean;
    location?: string;
    limitItems?: { id: string; num: Rational }[];
    limitMachines?: { id: string; num: Rational }[];
    transferSource?: string;
    disableWaterNode?: boolean;
  }[] = [
    {
      id: 'tundra',
      icon: 'tundra',
      name: '四号谷地',
      location: 'tundra',
      limitItems: [
        { id: 'originium_ore', num: fromNumber(560) },
        { id: 'quartz_sand', num: fromNumber(240) },
        { id: 'iron_ore', num: fromNumber(1080) },
        { id: 'copper_ore', num: rational.zero },
        { id: 'gas_xiranite', num: rational.zero },
        { id: 'gas_inert', num: rational.zero },
      ],
    },
    {
      id: 'jinlong1.5',
      icon: 'jinlong',
      name: '武陵',
      location: 'jinlong',
      limitItems: [
        { id: 'originium_ore', num: fromNumber(600) },
        { id: 'quartz_sand', num: rational.zero },
        { id: 'iron_ore', num: fromNumber(120) },
        { id: 'copper_ore', num: fromNumber(600) },
        { id: 'gas_xiranite', num: fromNumber(340) },
        { id: 'gas_inert', num: fromNumber(540) },
      ],
      limitMachines: [{ id: 'xiranite_oven_1', num: fromNumber(16) }],
      transferSource: 'tundra',
      disableWaterNode: false,
    },
    {
      id: 'clear',
      icon: 'pipe',
      name: '清空设置',
      clearLoc: true,
      disableWaterNode: false,
    },
  ];

  constructor() {
    effect(
      () => {
        const limitItems = this.limitItems();

        const itemsNum = untracked(() => this.limitItemsNum());
        if (limitItems) {
          limitItems.forEach((it) => {
            if (!itemsNum[it.id]) {
              itemsNum[it.id] = rational.zero;
            }
          });
        }
        this.limitItemsNum.set({ ...itemsNum });

        const limitMachines = this.limitMachines();
        const machinesNum = untracked(() => this.limitMachinesNum());
        if (limitMachines) {
          limitMachines.forEach((it) => {
            if (!machinesNum[it]) {
              machinesNum[it] = rational.zero;
            }
          });
        }
        this.limitMachinesNum.set({ ...machinesNum });
      },
      { allowSignalWrites: true },
    );
    // 收到变化后300ms设为初始化完毕
    const removeLoadEffect = effect(() => {
      if (this.objectives().length > 0) {
        removeLoadEffect.destroy();
        untracked(() => {
          const objectives = this.objectives();
          const displayRate = this.settingsSvc.displayRateInfo().value;
          const rateFactor = rational60.mul(displayRate.reciprocal());
          const cfg: (typeof this.oneKeyConfig)[number] = {
            id: 'load',
            icon: 'tundra',
            name: '加载',
            disableWaterNode: waterNodeRecipeIds.every((id) =>
              this.settings().excludedRecipeIds.has(id),
            ),
          };
          const limitRecipe2ItemId = Object.fromEntries(this.limitItems().map(it => [it.recipe, it.id]));
          for (const obj of objectives) {
            if (obj.type < ObjectiveType.HideSep) {
              continue;
            }
            switch (obj.type) {
              case ObjectiveType.ItemLimitOutput: {
                const targetItemId = limitRecipe2ItemId[obj.targetId];
                if (!cfg.limitItems) cfg.limitItems = [];
                const exist = cfg.limitItems.find(
                  (it) => it.id === targetItemId,
                );
                if (exist) {
                  exist.num = obj.value.mul(rational20).div(rateFactor);
                } else {
                  cfg.limitItems.push({
                    id: targetItemId,
                    num: obj.value.mul(rational20).div(rateFactor),
                  });
                }
                break;
              }
              case ObjectiveType.MachineLimit: {
                if (!cfg.limitMachines) cfg.limitMachines = [];
                const exist = cfg.limitMachines.find(
                  (it) => it.id === obj.targetId,
                );
                if (exist) {
                  exist.num = obj.value;
                } else {
                  cfg.limitMachines.push({ id: obj.targetId, num: obj.value });
                }
                break;
              }
              case ObjectiveType.DomainTransfer: {
                cfg.transferSource = obj.targetId.replace('domain_key_', '');
                break;
              }
            }
          }
          cfg.limitItems?.forEach((it) => (it.num = it.num.mul(rateFactor)));
          this.applyOneKeyConfig(cfg);
          setTimeout(() => {
            this.ready.set(true);
          }, 300);
        });
      }
    });
    // 700ms后无条件设为初始化完毕
    const effectRef = effect(() => {
      if (this.routerSvc.ready()) {
        effectRef.destroy();
        untracked(() => {
          this.disableWaterNode.set(
            waterNodeRecipeIds.every((id) =>
              this.settings().excludedRecipeIds.has(id),
            ),
          );
        });
        setTimeout(() => {
          this.ready.set(true);
        }, 700);
      }
    });
    effect(() => {
      if (!this.ready()) return;
      const displayRate = this.settingsSvc.displayRateInfo().value;
      const rateFactor = displayRate.mul(rational1d60);
      const items = this.limitItemsNum();
      const machines = this.limitMachinesNum();
      // Resource settings are stored as hidden objectives for the solver.
      const desired: ObjectiveState[] = [];
      if (this.enableLimitItems()) {
        for (const item of untracked(() => this.limitItems())) {
          desired.push({
            id: '',
            targetId: item.recipe,
            unit: ObjectiveUnit.Machines,
            type: ObjectiveType.ItemLimit,
            value: rational.zero,
          });
          if (items[item.id]?.gt(rational.zero)) {
            desired.push({
              id: '',
              targetId: item.recipe,
              unit: ObjectiveUnit.Machines,
              type: ObjectiveType.ItemLimitOutput,
              value: items[item.id].div(rational20),
            });
          }
        }
      }
      if (this.enableLimitMachines()) {
        for (const machine of untracked(() => this.limitMachines())) {
          desired.push({
            id: '',
            targetId: machine,
            unit: ObjectiveUnit.Items,
            type: ObjectiveType.MachineLimit,
            value: machines[machine] ?? rational.zero,
          });
        }
      }
      if (this.enableDomainTransfer()) {
        const source = this.transferSource();
        if (this.transferSourceOptions().includes(source)) {
          desired.push({
            id: '',
            targetId: `domain_key_${source}`,
            unit: ObjectiveUnit.Items,
            type: ObjectiveType.DomainTransfer,
            value: rateFactor,
          });
        }
      }

      untracked(() => {
        const managed = new Set([
          ObjectiveType.ItemLimit,
          ObjectiveType.ItemLimitOutput,
          ObjectiveType.MachineLimit,
          ObjectiveType.DomainTransfer,
        ]);
        const current = this.objectivesSvc
          .baseObjectives()
          .filter((objective) => managed.has(objective.type));
        // Saved machine choices are reset when the resource panel takes control.
        const unmatched = [...current];
        for (const objective of desired) {
          const index = unmatched.findIndex(
            (entry) =>
              entry.targetId === objective.targetId &&
              entry.unit === objective.unit &&
              entry.type === objective.type &&
              entry.value.eq(objective.value) &&
              Object.entries(entry).every(
                ([key, value]) =>
                  ['id', 'targetId', 'unit', 'type', 'value'].includes(key) ||
                  value == null,
              ),
          );
          if (index < 0) break;
          unmatched.splice(index, 1);
        }
        if (unmatched.length === 0 && current.length === desired.length) return;

        const remove = new Set(current.map((objective) => objective.id));
        const retained = Object.values(this.objectivesSvc.state()).filter(
          (objective) => !remove.has(objective.id),
        );
        this.objectivesSvc.setOrder([...retained, ...desired]);
      });
    });
  }

  updateItemLimits(id: string, num: Rational): void {
    this.limitItemsNum.set({ ...this.limitItemsNum(), [id]: num });
  }

  updateMachineLimits(id: string, num: Rational): void {
    this.limitMachinesNum.set({ ...this.limitMachinesNum(), [id]: num });
  }

  applyOneKey(oneKeyId: string): void {
    const cfg = this.oneKeyConfig.find((it) => it.id === oneKeyId);
    if (!cfg) return;
    this.applyOneKeyConfig(cfg);
  }

  applyOneKeyConfig(cfg: (typeof this.oneKeyConfig)[number]): void {
    // 物品限制更新
    const limitItems = cfg.limitItems;
    this.enableLimitItems.set(!!limitItems?.length);
    this.limitItemsNum.update((old) => {
      Object.keys(old).forEach((k) => (old[k] = rational.zero));
      limitItems?.forEach((it) => (old[it.id] = it.num));
      return { ...old };
    });
    // 机器限制更新
    const limitMachines = cfg.limitMachines;
    this.enableLimitMachines.set(!!limitMachines?.length);
    this.limitMachinesNum.update((old) => {
      Object.keys(old).forEach((k) => (old[k] = rational.zero));
      limitMachines?.forEach((it) => (old[it.id] = it.num));
      return { ...old };
    });
    // 地点更新
    if (cfg.location) {
      this.settingsSvc.updateField(
        'locationIds',
        new Set([cfg.location]),
        this.settings().defaultLocationIds,
      );
    } else if (cfg.clearLoc) {
      this.settingsSvc.updateField(
        'locationIds',
        this.settings().defaultLocationIds,
        this.settings().defaultLocationIds,
      );
    }
    // 跨地区传输更新
    if (cfg.transferSource) {
      this.enableDomainTransfer.set(true);
      this.transferSource.set(cfg.transferSource);
    } else {
      this.enableDomainTransfer.set(false);
      this.transferSource.set('');
    }
    // 自动计算行为更新
    if (cfg.disableWaterNode != null) {
      if (cfg.id === 'load') {
        this.disableWaterNode.set(cfg.disableWaterNode);
      } else {
        this.updateWaterNodeSetting(cfg.disableWaterNode);
      }
    }
  }

  protected updateTransferSource($event: string): void {
    if (this.ready()) {
      this.transferSource.set($event);
    }
  }

  protected updateWaterNodeSetting(disable: boolean): void {
    this.disableWaterNode.set(disable);
    const excludedRecipeIds = new Set(this.settings().excludedRecipeIds);
    for (const id of waterNodeRecipeIds) {
      if (disable) excludedRecipeIds.add(id);
      else excludedRecipeIds.delete(id);
    }
    this.settingsSvc.updateField(
      'excludedRecipeIds',
      excludedRecipeIds,
      this.settings().defaultExcludedRecipeIds,
    );
  }
}
