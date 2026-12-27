export interface CountryCatalog {
  countries: string[];
  names: Record<string, string>;
  mapCountries: Record<string, string>;
  mapMarkers: { id: string; name: string; x: number; y: number }[];
}
const clean = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ');
const key = (value: string) => value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');

export function countryKey(value = '', catalog?: CountryCatalog | null) {
  const name = clean(value);
  return key(catalog?.names[key(name)] || name);
}

export function countryName(value = '', catalog?: CountryCatalog | null) {
  const name = clean(value);
  return catalog?.names[key(name)] || name || 'Country not recorded';
}
