import { minimumFormationForges } from './formation-packing';

describe('split furnace placement', () => {
  it('shares the centre of a branching layout with each outer field', () => {
    expect(minimumFormationForges([3, 0, 1, 0])).toBe(3);
    expect(minimumFormationForges([4, 0, 0, 1])).toBe(4);
  });

  it('accounts for the ends of a row and the corners of a closed loop', () => {
    expect(minimumFormationForges([0, 0, 0, 5])).toBe(12);
    expect(minimumFormationForges([0, 0, 8, 0])).toBe(12);
    expect(minimumFormationForges([0, 0, 8, 1])).toBe(15);
    expect(minimumFormationForges([0, 0, 8, 2])).toBe(16);
  });

  it('extends long rows and repeated layouts without searching each field', () => {
    expect(minimumFormationForges([1, 0, 0, 1000])).toBe(2002);
    expect(minimumFormationForges([1e6, 2e6, 3e6, 4e6])).toBe(15e6);
  });
});
