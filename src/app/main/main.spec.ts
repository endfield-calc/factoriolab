import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { SimplexResult } from '~/solver/simplex-result';
import { TestModule } from '~/tests/test-module';
import { Translate } from '~/translate/translate';

import { Main } from './main';

describe('Main', () => {
  let component: Main;
  let fixture: ComponentFixture<Main>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestModule, Main],
    }).compileComponents();

    fixture = TestBed.createComponent(Main);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('shows an incomplete-layout notice for draft and combined results', () => {
    const draft = signal<SimplexResult>({
      steps: [],
      resultType: 'solved' as const,
      formationPreferencesComplete: false,
    });
    const bases = signal({
      resultType: 'solved' as const,
      bases: {},
      regions: {},
      transfers: [],
      formationPreferencesComplete: false,
    });
    spyOn(component['objectivesStore'], 'matrixResult').and.callFake(draft);
    spyOn(component['baseCalculation'], 'result').and.callFake(bases);
    TestBed.inject(Translate).data.update((translations) => ({
      ...translations,
      'endfield.formation.preferenceIncomplete': 'LAYOUT SEARCH INCOMPLETE',
    }));
    const text = (): string => fixture.nativeElement.textContent as string;

    component['plan'].apply({ mode: 'bases' });
    fixture.detectChanges();
    expect(text()).toContain('LAYOUT SEARCH INCOMPLETE');

    component['plan'].apply({ mode: 'draft' });
    fixture.detectChanges();
    expect(text()).toContain('LAYOUT SEARCH INCOMPLETE');

    draft.set({ ...draft(), formationPreferencesComplete: true });
    fixture.detectChanges();
    expect(text()).not.toContain('LAYOUT SEARCH INCOMPLETE');

    draft.set({ steps: [], resultType: 'solved' });
    fixture.detectChanges();
    expect(text()).not.toContain('LAYOUT SEARCH INCOMPLETE');

    draft.set({
      steps: [],
      resultType: 'failed',
      formationPreferencesComplete: false,
    });
    fixture.detectChanges();
    expect(text()).not.toContain('LAYOUT SEARCH INCOMPLETE');
  });
});
