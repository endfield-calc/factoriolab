import { DOCUMENT, effect, inject, Service } from '@angular/core';

import { Store } from '~/state/store';
import { applyBackgroundLightness, applyHue } from '~/utils/color';
import { log } from '~/utils/log';
import { spread } from '~/utils/object';
import { getStoredValue, storeValue } from '~/utils/stored-signal';

import { StepDetailSection } from '../objectives/step-detail-section';
import { ColumnKey, initialColumnsState } from './columns-state';
import {
  initialLanguage,
  initialPreferencesState,
  PreferencesState,
} from './preferences-state';

function readPreferences(stored: string): Partial<PreferencesState> {
  const value = JSON.parse(stored) as Partial<PreferencesState>;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid preferences');
  if (typeof value.language === 'string')
    value.language = initialLanguage(true, value.language);
  else delete value.language;

  // An invalid slider value should affect only that slider, never the
  // language, named saves or other settings in the same entry.
  const limits = { hue: 360, chroma: 200, backgroundLightness: 100 };
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const n = value[key];
    if (n === undefined || !Number.isFinite(n) || n < 0 || n > limits[key])
      delete value[key];
  }

  if (value.columns && typeof value.columns === 'object') {
    for (const key of Object.keys(initialColumnsState) as ColumnKey[]) {
      const column = value.columns[key];
      if (!column || typeof column !== 'object') {
        value.columns[key] = initialColumnsState[key];
        continue;
      }
      const defaults = initialColumnsState[key];
      if (typeof column.show !== 'boolean') column.show = defaults.show;
      const p = column.precision;
      if (p !== null && (!Number.isInteger(p) || p < 0 || p > 100))
        column.precision = defaults.precision;
    }
  } else delete value.columns;
  return value;
}

@Service()
export class PreferencesStore extends Store<PreferencesState> {
  private readonly document = inject(DOCUMENT);

  readonly bypassLanding = this.select('bypassLanding');
  readonly columns = this.select('columns');
  readonly convertObjectiveValues = this.select('convertObjectiveValues');
  readonly flowSettings = this.select('flowSettings');
  readonly language = this.select('language');
  readonly paused = this.select('paused');
  readonly powerUnit = this.select('powerUnit');
  readonly showTechLabels = this.select('showTechLabels');
  readonly states = this.select('states');
  readonly theme = this.select('theme');
  readonly showBackgroundArt = this.select('showBackgroundArt');
  readonly hue = this.select('hue');
  readonly chroma = this.select('chroma');
  readonly backgroundLightness = this.select('backgroundLightness');
  readonly pinObjectives = this.select('pinObjectives');
  readonly glpkAlgorithm = this.select('glpkAlgorithm');

  constructor() {
    super(initialPreferencesState, [
      'states',
      'flowSettings',
      'columns',
      'sections',
    ]);
    const stored = getStoredValue('preferences');
    if (stored) {
      try {
        this.load(readPreferences(stored));
      } catch (ex) {
        console.warn('Failed to parse stored preferences', ex);
      }
    }

    // Opening a plan must not rewrite a saved profile, especially if reading
    // it failed. Only persist changes to the preferences themselves.
    if (stored !== undefined) {
      let previous = this.state();
      effect(() => {
        const state = this.state();
        if (state === previous) return;
        previous = state;
        storeValue('preferences', JSON.stringify(state));
      });
    }

    effect(() => {
      const theme = this.theme();
      const root = this.document.documentElement;
      if (theme === 'endfield') {
        root.setAttribute('data-theme', theme);
      } else if (
        theme === 'light' ||
        (theme === 'system' &&
          window.matchMedia('(prefers-color-scheme: light)').matches)
      ) {
        root.setAttribute('data-theme', 'light');
      } else {
        root.removeAttribute('data-theme');
      }
      root.toggleAttribute(
        'data-background-art',
        theme === 'endfield' && this.showBackgroundArt(),
      );
    });

    effect(() => {
      const hue = this.hue();
      const chroma = this.chroma();
      applyHue(hue, chroma, 'brand', this.document.documentElement);
      applyHue(hue + 180, chroma, 'complement', this.document.documentElement);
    });

    effect(() => {
      applyBackgroundLightness(
        this.backgroundLightness(),
        this.document.documentElement,
      );
    });

    effect(() => {
      log('set_lang', this.language());
    });
  }

  saveState(modId: string, id: string, value: string): void {
    this.update((state) => {
      const gameStates = spread(state.states[modId], { [id]: value });
      const states = spread(state.states, { [modId]: gameStates });
      return { states };
    });
  }

  removeState(modId: string, id: string): void {
    this.update((state) => {
      const gameStates = this._removeEntry(state.states[modId], id);
      const states = spread(state.states, { [modId]: gameStates });
      return { states };
    });
  }

  setSectionDefault(section: StepDetailSection, value: boolean): void {
    this.update((state) => {
      return spread(state, {
        sections: spread(state.sections, { [section]: value }),
      });
    });
  }
}
