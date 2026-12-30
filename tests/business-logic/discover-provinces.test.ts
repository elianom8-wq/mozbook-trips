import { describe, expect, it } from 'vitest';
import { MOZAMBIQUE_PROVINCES } from '../../src/pages/Discover';
import { TOURISM_AREAS } from '../../src/data/mozambiqueTourismAreas';

describe('Discover province filter', () => {
  const ids = MOZAMBIQUE_PROVINCES.map((p) => p.id);

  it('offers all 11 divisions, with Maputo City separate from Maputo Province', () => {
    expect(ids).toHaveLength(11);
    expect(ids).toContain('Maputo City');
    expect(ids).toContain('Maputo Province');
  });

  it('places every known travel area in a province the filter offers', () => {
    for (const area of TOURISM_AREAS) expect(ids).toContain(area.province);
  });
});
