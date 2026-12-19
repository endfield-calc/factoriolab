import { TestBed } from '@angular/core/testing';

import { initialLanguage } from './preferences-state';
import { PreferencesStore } from './preferences-store';

describe('PreferencesStore', () => {
  let service: PreferencesStore;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({});
    service = TestBed.inject(PreferencesStore);
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('should create', () => {
    expect(service).toBeTruthy();
  });

  describe('constructor', () => {
    it('keeps a saved theme and its colors when loading older preferences', () => {
      const saved = {
        theme: 'light',
        hue: 30,
        chroma: 80,
        backgroundLightness: 95,
      };
      localStorage.setItem('preferences', JSON.stringify(saved));
      service = TestBed.runInInjectionContext(() => new PreferencesStore());
      expect(service.state()).toEqual(jasmine.objectContaining(saved));
      expect(service.showBackgroundArt()).toBeTrue();
    });

    it('defaults older flow settings to the original view and saves the toggle', () => {
      service.load({ flowSettings: { hideExcluded: true } });
      expect(service.flowSettings().simplify).toBeFalse();
      service.apply({
        flowSettings: { ...service.flowSettings(), simplify: true },
      });
      TestBed.tick();
      const saved = JSON.parse(localStorage.getItem('preferences')!);
      expect(saved.flowSettings.simplify).toBeTrue();
      service.load(saved);
      expect(service.flowSettings().simplify).toBeTrue();
    });

    it('should log if failed to parse stored preferences', () => {
      spyOn(console, 'warn');
      spyOn(localStorage, 'getItem').and.returnValue('abc');
      TestBed.runInInjectionContext(() => {
        service = new PreferencesStore();
      });
      expect(console.warn).toHaveBeenCalled();
    });
  });

  describe('effects', () => {
    it('defaults to Endfield and persists the background art toggle', () => {
      const root = document.documentElement;
      TestBed.tick();
      expect(root.getAttribute('data-theme')).toBe('endfield');
      expect(root.hasAttribute('data-background-art')).toBeTrue();

      service.apply({ showBackgroundArt: false });
      TestBed.tick();
      expect(root.hasAttribute('data-background-art')).toBeFalse();
      const saved = JSON.parse(localStorage.getItem('preferences')!);
      expect(saved.showBackgroundArt).toBeFalse();
    });

    it('shows enabled background art only while Endfield is selected', () => {
      const root = document.documentElement;
      TestBed.tick();
      service.apply({ theme: 'light' });
      TestBed.tick();
      expect(root.getAttribute('data-theme')).toBe('light');
      expect(root.hasAttribute('data-background-art')).toBeFalse();

      service.apply({ theme: 'endfield' });
      TestBed.tick();
      expect(root.hasAttribute('data-background-art')).toBeTrue();
    });

    it('should apply light theme', () => {
      spyOn(document.documentElement, 'setAttribute');
      service.apply({ theme: 'light' });
      TestBed.tick();
      expect(document.documentElement.setAttribute).toHaveBeenCalledWith(
        'data-theme',
        'light',
      );
    });

    it('should apply dark theme', () => {
      spyOn(document.documentElement, 'removeAttribute');
      service.apply({ theme: 'dark' });
      TestBed.tick();
      expect(document.documentElement.removeAttribute).toHaveBeenCalledWith(
        'data-theme',
      );
    });

    it('should apply system light theme', () => {
      spyOn(window, 'matchMedia').and.returnValue({ matches: true } as any);
      spyOn(document.documentElement, 'setAttribute');
      service.apply({ theme: 'system' });
      TestBed.tick();
      expect(document.documentElement.setAttribute).toHaveBeenCalledWith(
        'data-theme',
        'light',
      );
    });
  });

  describe('saveState', () => {
    it('should save the state', () => {
      service.saveState('factorio', 'id', 'value');
      expect(service.state().states['factorio']['id']).toEqual('value');
    });
  });

  describe('removeState', () => {
    it('should remove the state', () => {
      service.saveState('factorio', 'id', 'value');
      service.removeState('factorio', 'id');
      expect(service.state().states['factorio']['id']).toBeUndefined();
    });
  });

  describe('setSectionDefault', () => {
    it('should update section state', () => {
      service.setSectionDefault('inputs', false);
      expect(service.state().sections.inputs).toBeFalse();
    });
  });
});

describe('initial browser language', () => {
  it('matches a supported locale or its primary language in production', () => {
    expect(initialLanguage(true, 'PT-br')).toBe('pt-BR');
    expect(initialLanguage(true, 'zh-CN')).toBe('zh');
    expect(initialLanguage(true, 'zz')).toBe('en');
    expect(initialLanguage(false, 'zh-CN')).toBe('en');
  });
});
