import type { Category, Complexity } from './enums.js';

/**
 * Seed taxonomy. This is a REPRESENTATIVE sample, not the production vocabulary: the source
 * describes 412 controlled sub-types versioned in S3. That artifact was not supplied, so this
 * seed (version below) stands in and the gap is recorded in docs/implementation-status.md.
 */
export const TAXONOMY_VERSION = 'seed-2026.11-v1';

export interface SubTypeDef {
  category: Category;
  subType: string;
  label: string;
  complexity: Complexity;
  /** p50 job value estimate in cents (fixture values, not market data) */
  p50ValueCents: number;
  /** lowercase keywords / phrases used by the local keyword classifier */
  keywords: string[];
}

export const SUB_TYPES: SubTypeDef[] = [
  // Plumbing
  { category: 'Plumbing', subType: 'leak_repair', label: 'Leak repair', complexity: 'LOW', p50ValueCents: 18000, keywords: ['leak', 'leaking', 'leaks', 'drip', 'dripping'] },
  { category: 'Plumbing', subType: 'drain_clog', label: 'Clogged drain', complexity: 'LOW', p50ValueCents: 16000, keywords: ['clog', 'clogged', 'blocked drain', 'slow drain', 'backed up', 'wont drain'] },
  { category: 'Plumbing', subType: 'toilet_repair', label: 'Toilet repair', complexity: 'LOW', p50ValueCents: 17000, keywords: ['toilet', 'flush', 'running toilet'] },
  { category: 'Plumbing', subType: 'faucet_fixture_install', label: 'Faucet / fixture install', complexity: 'LOW', p50ValueCents: 20000, keywords: ['faucet', 'tap', 'install sink', 'new sink', 'shower head', 'garbage disposal'] },
  { category: 'Plumbing', subType: 'water_heater_repair', label: 'Water heater repair', complexity: 'MEDIUM', p50ValueCents: 45000, keywords: ['water heater', 'no hot water', 'hot water tank'] },
  { category: 'Plumbing', subType: 'pipe_burst', label: 'Burst pipe', complexity: 'MEDIUM', p50ValueCents: 60000, keywords: ['burst pipe', 'pipe burst', 'broken pipe', 'flooding', 'flooded'] },
  { category: 'Plumbing', subType: 'sewer_line', label: 'Sewer line', complexity: 'HIGH', p50ValueCents: 180000, keywords: ['sewer', 'sewage', 'main line', 'septic'] },
  { category: 'Plumbing', subType: 'repipe', label: 'Whole-home repipe', complexity: 'HIGH', p50ValueCents: 400000, keywords: ['repipe', 'replace all pipes', 'replumb'] },
  // HVAC
  { category: 'HVAC', subType: 'ac_repair', label: 'Air conditioning repair', complexity: 'MEDIUM', p50ValueCents: 40000, keywords: ['air conditioning', 'air conditioner', 'not cooling', 'warm air', 'compressor'] },
  { category: 'HVAC', subType: 'furnace_repair', label: 'Furnace / heating repair', complexity: 'MEDIUM', p50ValueCents: 42000, keywords: ['furnace', 'heater not working', 'no heat', 'heating', 'pilot light', 'heat pump'] },
  { category: 'HVAC', subType: 'thermostat', label: 'Thermostat', complexity: 'LOW', p50ValueCents: 15000, keywords: ['thermostat'] },
  { category: 'HVAC', subType: 'hvac_maintenance', label: 'Tune-up / maintenance', complexity: 'LOW', p50ValueCents: 14000, keywords: ['tune up', 'tuneup', 'hvac maintenance', 'filter change', 'air filter'] },
  { category: 'HVAC', subType: 'duct_work', label: 'Duct work', complexity: 'MEDIUM', p50ValueCents: 55000, keywords: ['duct', 'ducts', 'vent', 'vents', 'airflow'] },
  { category: 'HVAC', subType: 'system_install', label: 'System replacement', complexity: 'HIGH', p50ValueCents: 650000, keywords: ['new hvac', 'replace furnace', 'replace air conditioner', 'new air conditioner', 'install heat pump'] },
  // Electrical
  { category: 'Electrical', subType: 'outlet_switch', label: 'Outlet / switch repair', complexity: 'LOW', p50ValueCents: 15000, keywords: ['outlet', 'socket', 'light switch', 'switch', 'gfci'] },
  { category: 'Electrical', subType: 'breaker_panel', label: 'Breaker / panel', complexity: 'MEDIUM', p50ValueCents: 50000, keywords: ['breaker', 'tripping', 'fuse', 'electrical panel', 'panel'] },
  { category: 'Electrical', subType: 'lighting_install', label: 'Lighting install', complexity: 'LOW', p50ValueCents: 18000, keywords: ['light fixture', 'ceiling light', 'chandelier', 'recessed light', 'flickering', 'lights flicker'] },
  { category: 'Electrical', subType: 'ceiling_fan', label: 'Ceiling fan install', complexity: 'LOW', p50ValueCents: 17000, keywords: ['ceiling fan'] },
  { category: 'Electrical', subType: 'wiring_repair', label: 'Wiring repair', complexity: 'MEDIUM', p50ValueCents: 48000, keywords: ['wiring', 'wire', 'rewire', 'sparks', 'sparking', 'burning smell', 'no power'] },
  { category: 'Electrical', subType: 'ev_charger', label: 'EV charger install', complexity: 'MEDIUM', p50ValueCents: 90000, keywords: ['ev charger', 'car charger', 'level 2 charger'] },
  { category: 'Electrical', subType: 'panel_upgrade', label: 'Panel upgrade', complexity: 'HIGH', p50ValueCents: 280000, keywords: ['panel upgrade', 'upgrade panel', '200 amp', 'service upgrade'] },
  // General
  { category: 'General', subType: 'handyman_small', label: 'Small handyman task', complexity: 'LOW', p50ValueCents: 12000, keywords: ['handyman', 'mount tv', 'hang', 'shelf', 'shelves', 'assemble', 'furniture assembly', 'caulk'] },
  { category: 'General', subType: 'door_window', label: 'Door / window repair', complexity: 'LOW', p50ValueCents: 16000, keywords: ['door', 'window', 'hinge', 'lock', 'screen door'] },
  { category: 'General', subType: 'drywall_paint', label: 'Drywall / paint', complexity: 'MEDIUM', p50ValueCents: 35000, keywords: ['drywall', 'hole in wall', 'paint', 'painting', 'patch wall'] },
  { category: 'General', subType: 'appliance_install', label: 'Appliance install', complexity: 'LOW', p50ValueCents: 15000, keywords: ['dishwasher', 'install appliance', 'washer', 'dryer', 'microwave install'] },
  { category: 'General', subType: 'carpentry', label: 'Carpentry', complexity: 'MEDIUM', p50ValueCents: 40000, keywords: ['carpentry', 'deck', 'fence', 'trim', 'cabinet'] },
];

const INDEX = new Map(SUB_TYPES.map((s) => [`${s.category}:${s.subType}`, s]));

export function findSubType(category: Category, subType: string): SubTypeDef | undefined {
  return INDEX.get(`${category}:${subType}`);
}

export function subTypesFor(category: Category): SubTypeDef[] {
  return SUB_TYPES.filter((s) => s.category === category);
}
