import { describe, expect, it } from 'vitest';
import { bestAddress } from './maps';

describe('bestAddress (PNG reverse-geocoding labels)', () => {
  it('prefers a readable address over a plus code', () => {
    expect(bestAddress([
      { formatted_address: 'H54J+F4F, Port Moresby, National Capital District, Papua New Guinea', types: ['plus_code'] },
      { formatted_address: 'Waigani Dr, Port Moresby, National Capital District, Papua New Guinea', types: ['route'] },
    ], 'x')).toBe('Waigani Dr, Port Moresby');
  });
  it('builds "place, suburb" from components when every address is a plus code', () => {
    expect(bestAddress([
      { formatted_address: 'H54J+F4F, Port Moresby, Papua New Guinea', types: ['street_address'],
        address_components: [{ long_name: 'H54J+F4F', types: ['plus_code'] }, { long_name: 'Waigani', types: ['sublocality', 'political'] }, { long_name: 'Port Moresby', types: ['locality'] }] },
    ], 'x')).toBe('Waigani, Port Moresby');
  });
  it('falls back to the plus code, then the coordinates', () => {
    expect(bestAddress([{ formatted_address: 'H54J+F4F, Papua New Guinea' }], 'x')).toBe('H54J+F4F');
    expect(bestAddress([], 'Pinned location')).toBe('Pinned location');
  });
});
