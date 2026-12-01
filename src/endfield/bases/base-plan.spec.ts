import { Rational, rational } from '~/rational/rational';

import { BasePlanStore, decodeBasePlan, encodeBasePlan } from './base-plan';

describe('industrial base plans', () => {
  it('keeps drafts, bases, exact rates and manual zero independent on a round trip', () => {
    const store = new BasePlanStore();
    expect(encodeBasePlan(store.state())).toBeUndefined();
    store.apply({ mode: 'bases' });
    const exact = new Rational(9007199254740993n, 7n);
    store.edit('map01_lv001', 'targets', 'iron_nugget', exact);
    store.edit(
      'map01_lv001',
      'environmentOverrides',
      'run_forge',
      rational.zero,
    );
    store.selectBase('map02_lv002');
    store.edit('map01_lv001', 'targets', 'iron_nugget', rational.one);
    store.edit('map02_lv002', 'targets', 'iron_nugget', rational(3));
    store.apply({ mode: 'draft' });
    store.edit('map02_lv002', 'targets', 'iron_nugget');
    const restored = decodeBasePlan(encodeBasePlan(store.state()));
    expect(restored).toEqual(store.state());
    expect(restored.production.map01_lv001?.targets['iron_nugget']).toEqual(
      exact,
    );
    expect(restored.production.map02_lv002?.targets['iron_nugget']).toEqual(
      rational(3),
    );
    expect(decodeBasePlan().production).toEqual({});
  });

  it('rejects invalid sites, negative rates, zero denominators and duplicate rows', () => {
    const prefix = 'b*map01_lv001*map01_lv001~t~iron_ore~';
    for (const value of [
      'b*stm_tundra_1',
      prefix + '-1',
      prefix + '1/0',
      prefix + '1*map01_lv001~t~iron_ore~2',
    ])
      expect(() => decodeBasePlan(value)).toThrow();
  });

  it('keeps separate regional extraction rates, including a deliberate zero, when sharing a draft', () => {
    const store = new BasePlanStore();
    store.apply({ mode: 'bases' });
    store.setResource('tundra', 'iron_ore', rational.zero, rational(9));
    store.selectBase('map01_lv007');
    expect(store.resourceOverrides().tundra?.iron_ore).toEqual(rational.zero);
    store.selectBase('map02_lv002');
    store.setResource('jinlong', 'iron_ore', rational(7, 3), rational(6));
    store.apply({ mode: 'draft' });
    const restored = decodeBasePlan(encodeBasePlan(store.state()));
    expect(restored.resourceOverrides).toEqual({
      tundra: { iron_ore: rational.zero },
      jinlong: { iron_ore: rational(7, 3) },
    });
    store.resetRegionResources('jinlong');
    expect(store.resourceOverrides()).toEqual({
      tundra: { iron_ore: rational.zero },
    });
  });
});
