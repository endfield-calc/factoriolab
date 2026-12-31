import {
  CdkDrag,
  CdkDragDrop,
  CdkDragHandle,
  CdkDropList,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  faBookOpen,
  faBoxOpen,
  faGrip,
  faPause,
  faPlay,
  faPlus,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';
import { FormField } from '~/components/form-field/form-field';
import { InputNumber } from '~/components/input-number/input-number';
import { ObjectiveForm } from '~/components/objective-form';
import { Picker } from '~/components/picker/picker';
import { Select } from '~/components/select/select';
import { Tooltip } from '~/components/tooltip/tooltip';
import { EndfieldStore } from '~/endfield/state/endfield-store';
import { EndfieldEnvironmentObjectives } from '~/endfield/ui/environment-objectives';
import { rational } from '~/rational/rational';
import { ObjectiveSettings } from '~/state/objectives/objective';
import {
  ObjectiveType,
  objectiveTypeOptions,
} from '~/state/objectives/objective-type';
import { ObjectiveUnit } from '~/state/objectives/objective-unit';
import { ObjectivesStore } from '~/state/objectives/objectives-store';
import { PreferencesStore } from '~/state/preferences/preferences-store';
import { RecipesStore } from '~/state/recipes/recipes-store';
import { displayRateOptions } from '~/state/settings/display-rate';
import { MaximizeType } from '~/state/settings/maximize-type';
import { SettingsStore } from '~/state/settings/settings-store';
import { TranslatePipe } from '~/translate/translate-pipe';

import { Conversion } from './conversion';
import { Message } from './message';
import { ObjectivePanel } from './objective-panel';

@Component({
  selector: 'lab-objectives',
  imports: [
    FormsModule,
    CdkDropList,
    CdkDrag,
    CdkDragHandle,
    Button,
    InputNumber,
    Select,
    TranslatePipe,
    Tooltip,
    Message,
    ObjectivePanel,
    FormField,
    EndfieldEnvironmentObjectives,
  ],
  templateUrl: './objectives.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
})
export class Objectives {
  protected readonly conversion = inject(Conversion);
  protected readonly objectiveForm = inject(ObjectiveForm);
  protected readonly objectivesStore = inject(ObjectivesStore);
  protected readonly picker = inject(Picker);
  protected readonly preferencesStore = inject(PreferencesStore);
  protected readonly settingsStore = inject(SettingsStore);
  protected readonly endfieldStore = inject(EndfieldStore);
  protected readonly recipesStore = inject(RecipesStore);

  protected readonly data = this.settingsStore.dataset;
  protected readonly displayRateOptions = displayRateOptions;
  protected readonly faBoxOpen = faBoxOpen;
  protected readonly faBookOpen = faBookOpen;
  protected readonly faGrip = faGrip;
  protected readonly faPause = faPause;
  protected readonly faPlay = faPlay;
  protected readonly faPlus = faPlus;
  protected readonly faXmark = faXmark;
  protected readonly MaximizeType = MaximizeType;
  protected readonly rational = rational;
  protected readonly objectives = this.objectivesStore.objectives;
  protected readonly ObjectiveType = ObjectiveType;
  protected readonly ObjectiveUnit = ObjectiveUnit;
  protected readonly result = this.objectivesStore.matrixResult;
  protected readonly typeOptions = objectiveTypeOptions;
  protected readonly unitOptions = this.settingsStore.objectiveUnitOptions;

  drop(event: CdkDragDrop<string[]>): void {
    const objectives = [...this.objectives()];
    moveItemInArray(objectives, event.previousIndex, event.currentIndex);
    this.objectivesStore.setOrder(objectives);
  }

  openPicker(): void {
    this.objectiveForm.openPicker().subscribe((value) => {
      this.objectivesStore.add(value);
    });
  }

  changeTarget(objective: ObjectiveSettings): void {
    const targetId =
      objective.unit === ObjectiveUnit.Machines
        ? this.picker.pickRecipe(objective.targetId)
        : this.picker.pickItem(objective.targetId);
    targetId.subscribe((targetId) => {
      this.objectivesStore.updateRecord(objective.id, { targetId });
      if (objective.unit !== ObjectiveUnit.Machines) return;

      // Keep the shared objective in sync when adjustment replaces a stale machine.
      const saved = this.objectivesStore.state()[objective.id]?.machineId;
      if (
        saved != null &&
        this.objectives().find((o) => o.id === objective.id)?.machineId !==
          saved
      )
        this.objectivesStore.removeRecordFields(
          objective.id,
          'machineId',
          'fuelId',
          'modules',
          'beacons',
          'overclock',
        );
    });
  }
}
