import NAMES from "countries-list/minimal/countries.en.min.json";

export interface Country {
  code: string;
  name: string;
}

/** Every ISO 3166-1 alpha-2 country from the `countries-list` package, sorted by English name. */
export const COUNTRIES: readonly Country[] = Object.entries(NAMES as Record<string, string>)
  .filter(([code]) => /^[A-Z]{2}$/.test(code))
  .map(([code, name]) => ({ code, name }))
  .sort((a, b) => a.name.localeCompare(b.name, "en"));

const BY_CODE = new Map(COUNTRIES.map((c) => [c.code, c.name]));

/** English name for a market code, or the code itself when unknown. */
export const countryName = (code: string): string => BY_CODE.get(code) ?? code;
