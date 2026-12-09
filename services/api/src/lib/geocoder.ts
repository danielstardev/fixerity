/**
 * Geocoding behind an interface. The local adapter is an explicit MOCK for one fictional service
 * metro: it never calls a network service and never invents a location. Production must plug a
 * real provider into the same interface (it is not silently simulated).
 */
export interface GeocodeInput {
  address: string;
  lat?: number;
  lng?: number;
}
export interface GeocodeResult {
  lat: number;
  lng: number;
  zip: string;
  address: string;
}
export class GeocodeError extends Error {}
export interface Geocoder {
  /** `attempt` is 1-based; callers retry twice before giving up (source 2.1.3). */
  resolve(input: GeocodeInput, attempt: number): Promise<GeocodeResult>;
}

/** Bounding box of the single MVP metro (Seattle area). */
export const METRO_BOUNDS = { minLat: 47.0, maxLat: 48.1, minLng: -122.9, maxLng: -121.6 };

/** Fixture addresses (fictional street names). */
export const FIXTURE_ADDRESSES: GeocodeResult[] = [
  { address: '100 Demo Way, Seattle, WA 98101', lat: 47.6097, lng: -122.3331, zip: '98101' },
  { address: '200 Sample Ave, Bellevue, WA 98004', lat: 47.6101, lng: -122.2015, zip: '98004' },
  { address: '300 Example St, Tacoma, WA 98402', lat: 47.2529, lng: -122.4443, zip: '98402' },
  { address: '400 Fixture Rd, Redmond, WA 98052', lat: 47.674, lng: -122.1215, zip: '98052' },
];

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/flaky/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export class MockGeocoder implements Geocoder {
  async resolve(input: GeocodeInput, attempt: number): Promise<GeocodeResult> {
    const address = input.address.trim();
    // Failure fixtures: "UNRESOLVABLE" never resolves; "FLAKY" fails on the first attempt only.
    if (/unresolvable/i.test(address)) throw new GeocodeError('address could not be resolved');
    if (/flaky/i.test(address) && attempt === 1) throw new GeocodeError('geocoder temporarily unavailable');

    const fixture = FIXTURE_ADDRESSES.find((f) => norm(f.address) === norm(address));
    if (fixture) return { ...fixture };

    const zips = address.match(/\b\d{5}\b/g);
    const zip = zips?.[zips.length - 1];
    if (input.lat !== undefined && input.lng !== undefined && zip) {
      const b = METRO_BOUNDS;
      if (input.lat < b.minLat || input.lat > b.maxLat || input.lng < b.minLng || input.lng > b.maxLng) {
        throw new GeocodeError('location is outside the service area');
      }
      return { lat: input.lat, lng: input.lng, zip, address };
    }
    throw new GeocodeError('address could not be resolved');
  }
}
