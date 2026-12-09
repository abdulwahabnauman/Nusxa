import { DRUG_MONOGRAPHS } from '../schemas/drugMonographs';
import { SOUTH_ASIAN_BRAND_TO_GENERIC } from '../../constants/medical';

function brandList(brandNames: string): string[] {
  return brandNames
    .split(',')
    .map((part) => part.replace(/\(.*\)/g, '').trim().toLowerCase())
    .filter(Boolean);
}

describe('brand map vs monographs', () => {
  it('resolves every mapped brand to a drug that actually lists it', () => {
    const owners = new Map<string, string[]>();
    for (const mono of DRUG_MONOGRAPHS) {
      for (const brand of brandList(mono.brand_names)) {
        owners.set(brand, [...(owners.get(brand) ?? []), mono.generic_name.toLowerCase()]);
      }
    }

    const mismatches: string[] = [];
    for (const [brand, generics] of Object.entries(SOUTH_ASIAN_BRAND_TO_GENERIC)) {
      const ownerGenerics = owners.get(brand);
      if (!ownerGenerics) continue;
      const target = (generics[0] ?? '').toLowerCase();
      const matchesAnOwner = ownerGenerics.some(
        (generic) => generic.includes(target) || target.includes(generic.split(' / ')[0]!)
      );
      if (!matchesAnOwner) {
        mismatches.push(`${brand} -> ${target} but listed under ${ownerGenerics.join(' | ')}`);
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('keeps the brands that were previously mis-mapped correct', () => {
    expect(SOUTH_ASIAN_BRAND_TO_GENERIC['zestril']?.[0]).toBe('lisinopril');
    expect(SOUTH_ASIAN_BRAND_TO_GENERIC['eziday']?.[0]).toBe('losartan');
  });
});
