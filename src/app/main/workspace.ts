import { BreakpointObserver } from '@angular/cdk/layout';
import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  output,
  signal,
  TemplateRef,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { UrlTree } from '@angular/router';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import {
  faArrowRotateLeft,
  faCircleInfo,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';

import { Button } from '~/components/button/button';
import { Tooltip } from '~/components/tooltip/tooltip';
import { TranslatePipe } from '~/translate/translate-pipe';

import { Header } from './header/header';
import { Appearance } from './preferences/appearance';

// Keep the factory's saved-state and solver controls in Main. A workspace
// with its own URL projects its own settings and shares only appearance.
@Component({
  selector: 'lab-workspace',
  imports: [
    NgTemplateOutlet,
    FaIconComponent,
    Button,
    Header,
    Appearance,
    Tooltip,
    TranslatePipe,
  ],
  templateUrl: './workspace.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full' },
})
export class Workspace {
  readonly home = input<UrlTree>();
  readonly settingsContent = input<TemplateRef<unknown>>();
  readonly resetPreferences = output();

  protected readonly desktop = toSignal(
    inject(BreakpointObserver).observe('(width >= 80rem)'),
    { requireSync: true },
  );
  protected readonly settingsOpen = signal(false);
  protected readonly settingsXlHidden = signal(false);
  protected readonly preferencesOpen = signal(false);
  protected readonly faArrowRotateLeft = faArrowRotateLeft;
  protected readonly faCircleInfo = faCircleInfo;
  protected readonly faXmark = faXmark;

  showSettings(): void {
    if (this.desktop().matches) this.settingsXlHidden.set(false);
    else this.settingsOpen.set(true);
  }
}
