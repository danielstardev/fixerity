import { pathToFileURL } from 'node:url';
import type { AvailabilityCalendar, Category, KnowledgeTopic } from '@fixerity/domain';
import { emailHash, hashPassword } from './auth/tokens.js';
import { loadConfig } from './config.js';
import { SERVICE_CTX, closePool, initPool, one, withTx } from './lib/db.js';
import { DEMO_PASSWORD } from './seed.js';

/**
 * Showcase seed (demonstrations only): seventy more FICTIONAL tradesperson shops around Seattle (twenty written
 * by hand, fifty built from lists), each with a
 * trained, verified and live agent, so lists, matching and Operations screens have something to show.
 *
 * It is separate from the core demo seed on purpose: the automated tests rely on exactly the five core demo
 * shops, and `pnpm reset-demo` (run by `pnpm e2e`) seeds only those. Run this again after a reset:
 *   pnpm seed:showcase
 * Idempotent: a shop whose email already exists is left as it is. No real people, businesses or licences.
 */
type Hours = 'weekdays' | 'six-days' | 'every-day';

interface ShowcaseShop {
  n: number;
  owner: string;
  businessName: string;
  lat: number;
  lng: number;
  categories: Category[];
  radiusKm: number;
  rateCents: number;
  minJobCents: number;
  maxJobCents: number;
  performance: number;
  jobsCompleted: number;
  hours: Hours;
  /** what the agent knows beyond its fixed rules: [topic, trade or null, statement] */
  notes: [KnowledgeTopic, Category | null, string][];
}

export const SHOWCASE_SHOPS: ShowcaseShop[] = [
  // ---- plumbing ----
  { n: 1, owner: 'Morgan Ballard', businessName: 'Ballard Pipe & Drain (demo)', lat: 47.6687, lng: -122.3847, categories: ['Plumbing'], radiusKm: 20, rateCents: 9500, minJobCents: 8000, maxJobCents: 250000, performance: 9.1, jobsCompleted: 64, hours: 'six-days', notes: [['specialty', 'Plumbing', 'Clears main-line clogs with a camera inspection included.'], ['warranty', 'Plumbing', 'One-year warranty on all drain work.']] },
  { n: 2, owner: 'Jordan Fremont', businessName: 'Fremont Flow Plumbing (demo)', lat: 47.651, lng: -122.3505, categories: ['Plumbing'], radiusKm: 15, rateCents: 10500, minJobCents: 10000, maxJobCents: 250000, performance: 8.7, jobsCompleted: 41, hours: 'weekdays', notes: [['specialty', 'Plumbing', 'Tankless water heater installs and repairs.'], ['materials', 'Plumbing', 'Supplies fixtures at cost when asked.']] },
  { n: 3, owner: 'Avery Bellevue', businessName: 'Bellevue Leak Detectives (demo)', lat: 47.6101, lng: -122.2015, categories: ['Plumbing'], radiusKm: 30, rateCents: 12000, minJobCents: 12000, maxJobCents: 250000, performance: 9.4, jobsCompleted: 88, hours: 'every-day', notes: [['specialty', 'Plumbing', 'Finds hidden leaks with acoustic and thermal equipment.'], ['experience', 'Plumbing', 'Eighteen years in residential plumbing.']] },
  { n: 4, owner: 'Quinn Renton', businessName: 'Renton Repipe Pros (demo)', lat: 47.4829, lng: -122.2171, categories: ['Plumbing'], radiusKm: 35, rateCents: 11500, minJobCents: 20000, maxJobCents: 250000, performance: 8.3, jobsCompleted: 27, hours: 'weekdays', notes: [['specialty', 'Plumbing', 'Whole-home repipes in PEX and copper.'], ['exclusion', 'Plumbing', 'Does not take septic tank work.']] },
  { n: 5, owner: 'Sage Shoreline', businessName: 'Shoreline Sewer & Water (demo)', lat: 47.7557, lng: -122.3415, categories: ['Plumbing', 'General'], radiusKm: 25, rateCents: 9900, minJobCents: 9000, maxJobCents: 250000, performance: 7.8, jobsCompleted: 19, hours: 'six-days', notes: [['specialty', 'Plumbing', 'Trenchless sewer line repair.'], ['payment', null, 'Half up front on jobs over $2,000.']] },
  // ---- heating and cooling ----
  { n: 6, owner: 'Parker Greenlake', businessName: 'Green Lake Heating & Air (demo)', lat: 47.6798, lng: -122.3258, categories: ['HVAC'], radiusKm: 25, rateCents: 11000, minJobCents: 10000, maxJobCents: 250000, performance: 9.0, jobsCompleted: 73, hours: 'every-day', notes: [['specialty', 'HVAC', 'Heat pump installs and conversions from gas.'], ['warranty', 'HVAC', 'Two-year labour warranty on new systems.']] },
  { n: 7, owner: 'Reese Kirkland', businessName: 'Kirkland Comfort Systems (demo)', lat: 47.6769, lng: -122.206, categories: ['HVAC'], radiusKm: 30, rateCents: 12500, minJobCents: 12000, maxJobCents: 250000, performance: 8.9, jobsCompleted: 52, hours: 'weekdays', notes: [['specialty', 'HVAC', 'Ductless mini-split systems.'], ['property', 'HVAC', 'Works in houses and townhomes, not high-rise buildings.']] },
  { n: 8, owner: 'Dakota Burien', businessName: 'Burien Furnace Fix (demo)', lat: 47.4704, lng: -122.3468, categories: ['HVAC'], radiusKm: 25, rateCents: 9800, minJobCents: 8000, maxJobCents: 250000, performance: 8.1, jobsCompleted: 33, hours: 'every-day', notes: [['specialty', 'HVAC', 'Same-day furnace repairs in winter.'], ['materials', 'HVAC', 'Carries common igniters and flame sensors on the van.']] },
  { n: 9, owner: 'Rowan Redmond', businessName: 'Redmond Air Quality (demo)', lat: 47.674, lng: -122.1215, categories: ['HVAC', 'Electrical'], radiusKm: 30, rateCents: 11800, minJobCents: 10000, maxJobCents: 250000, performance: 8.5, jobsCompleted: 38, hours: 'weekdays', notes: [['specialty', 'HVAC', 'Duct cleaning, sealing and air-quality upgrades.'], ['experience', 'HVAC', 'Certified for refrigerant handling.']] },
  { n: 10, owner: 'Emerson Lynnwood', businessName: 'Lynnwood Climate Care (demo)', lat: 47.8209, lng: -122.3151, categories: ['HVAC'], radiusKm: 35, rateCents: 10200, minJobCents: 9000, maxJobCents: 250000, performance: 7.6, jobsCompleted: 15, hours: 'six-days', notes: [['specialty', 'HVAC', 'Annual tune-up plans for heat pumps and furnaces.'], ['flexibility', 'HVAC', 'May go under the minimum for existing customers.']] },
  // ---- electrical ----
  { n: 11, owner: 'Finley Capitol', businessName: 'Capitol Hill Electric (demo)', lat: 47.6253, lng: -122.3222, categories: ['Electrical'], radiusKm: 15, rateCents: 11500, minJobCents: 10000, maxJobCents: 250000, performance: 9.3, jobsCompleted: 95, hours: 'weekdays', notes: [['specialty', 'Electrical', 'Rewiring older homes with knob-and-tube wiring.'], ['experience', 'Electrical', 'Licensed master electrician for twenty years.']] },
  { n: 12, owner: 'Hayden Issaquah', businessName: 'Issaquah EV & Panel (demo)', lat: 47.5301, lng: -122.0326, categories: ['Electrical'], radiusKm: 35, rateCents: 12800, minJobCents: 15000, maxJobCents: 250000, performance: 8.8, jobsCompleted: 47, hours: 'six-days', notes: [['specialty', 'Electrical', 'EV charger installs and panel upgrades.'], ['approval', 'Electrical', 'Always asks before taking a panel upgrade over $2,000.']] },
  { n: 13, owner: 'Blake Westsea', businessName: 'West Seattle Sparks (demo)', lat: 47.5667, lng: -122.3868, categories: ['Electrical', 'General'], radiusKm: 20, rateCents: 9800, minJobCents: 8000, maxJobCents: 250000, performance: 8.0, jobsCompleted: 29, hours: 'every-day', notes: [['specialty', 'Electrical', 'Lighting, ceiling fans and smart switches.'], ['property', null, 'Happy to work in condos with building rules.']] },
  { n: 14, owner: 'Skyler Bothell', businessName: 'Bothell Bright Electric (demo)', lat: 47.7601, lng: -122.2054, categories: ['Electrical'], radiusKm: 30, rateCents: 10800, minJobCents: 9000, maxJobCents: 250000, performance: 7.9, jobsCompleted: 22, hours: 'weekdays', notes: [['specialty', 'Electrical', 'Troubleshooting tripping breakers and dead circuits.'], ['warranty', 'Electrical', 'One-year warranty on parts and labour.']] },
  { n: 15, owner: 'Harper Kent', businessName: 'Kent Valley Wiring (demo)', lat: 47.3809, lng: -122.2348, categories: ['Electrical'], radiusKm: 40, rateCents: 9500, minJobCents: 8000, maxJobCents: 250000, performance: 7.3, jobsCompleted: 11, hours: 'six-days', notes: [['specialty', 'Electrical', 'Garage, workshop and outbuilding circuits.'], ['payment', 'Electrical', 'Payment on completion for jobs under $1,000.']] },
  // ---- general and multi-trade ----
  { n: 16, owner: 'Casey Queenanne', businessName: 'Queen Anne Handyman (demo)', lat: 47.6374, lng: -122.3569, categories: ['General'], radiusKm: 15, rateCents: 7500, minJobCents: 5000, maxJobCents: 200000, performance: 9.2, jobsCompleted: 120, hours: 'every-day', notes: [['specialty', 'General', 'Small repairs, shelving and furniture assembly.'], ['flexibility', 'General', 'Takes very small jobs when already nearby.']] },
  { n: 17, owner: 'Jamie Mercer', businessName: 'Mercer Island Carpentry (demo)', lat: 47.5707, lng: -122.2221, categories: ['General'], radiusKm: 25, rateCents: 9800, minJobCents: 15000, maxJobCents: 250000, performance: 8.9, jobsCompleted: 44, hours: 'weekdays', notes: [['specialty', 'General', 'Decks, fences and custom trim work.'], ['materials', 'General', 'Uses cedar and pressure-treated lumber from local yards.']] },
  { n: 18, owner: 'Taylor Northgate', businessName: 'Northgate Drywall & Paint (demo)', lat: 47.7061, lng: -122.3266, categories: ['General'], radiusKm: 25, rateCents: 8200, minJobCents: 8000, maxJobCents: 250000, performance: 8.4, jobsCompleted: 36, hours: 'six-days', notes: [['specialty', 'General', 'Drywall patching, texture matching and interior paint.'], ['exclusion', 'General', 'Does not take exterior painting above two storeys.']] },
  { n: 19, owner: 'Alex Sammamish', businessName: 'Sammamish Home Works (demo)', lat: 47.6163, lng: -122.0356, categories: ['General', 'Plumbing', 'Electrical'], radiusKm: 35, rateCents: 10500, minJobCents: 10000, maxJobCents: 250000, performance: 8.6, jobsCompleted: 58, hours: 'weekdays', notes: [['specialty', null, 'Appliance installs with the plumbing and wiring they need.'], ['approval', null, 'Always asks before taking a job on a Friday afternoon.']] },
  { n: 20, owner: 'Riley Tukwila', businessName: 'Tukwila All-Trades (demo)', lat: 47.4739, lng: -122.2609, categories: ['General', 'HVAC', 'Plumbing', 'Electrical'], radiusKm: 45, rateCents: 9000, minJobCents: 6000, maxJobCents: 250000, performance: 7.5, jobsCompleted: 17, hours: 'every-day', notes: [['specialty', null, 'One crew for mixed repair lists on rental turnovers.'], ['property', null, 'Works with landlords and property managers.']] },
];

/* ---- fifty more (owner request, 2026-12-07): built from the lists below, so every run gives the same shops.
   Ten places x five kinds of business; names, owners and notes are all made up. ---- */
const MORE_AREAS: [string, number, number][] = [
  ['Wallingford', 47.6615, -122.3341], ['Ravenna', 47.6757, -122.3016], ['Magnolia', 47.6505, -122.3996], ['Beacon Hill', 47.5679, -122.3086], ['Columbia City', 47.5599, -122.2866],
  ['Georgetown', 47.5479, -122.3215], ['Edmonds', 47.8107, -122.3774], ['Mountlake', 47.7884, -122.3087], ['Woodinville', 47.7543, -122.1635], ['Newcastle', 47.5390, -122.1557],
];
const MORE_KINDS: { categories: Category[]; names: [string, string]; rate: number; min: number; notes: [KnowledgeTopic, Category | null, string][][] }[] = [
  {
    categories: ['Plumbing'], names: ['Plumbing & Rooter', 'Water Heater Service'], rate: 9800, min: 8000,
    notes: [
      [['specialty', 'Plumbing', 'Kitchen and bathroom fixture installs.'], ['warranty', 'Plumbing', 'Ninety-day warranty on repairs.']],
      [['specialty', 'Plumbing', 'Water heater repair and replacement, tank and tankless.'], ['materials', 'Plumbing', 'Stocks common valves and supply lines on the van.']],
    ],
  },
  {
    categories: ['HVAC'], names: ['Heating & Cooling', 'Heat Pump Specialists'], rate: 11200, min: 10000,
    notes: [
      [['specialty', 'HVAC', 'Furnace and air conditioner repairs, all major brands.'], ['experience', 'HVAC', 'Twelve years servicing homes in the area.']],
      [['specialty', 'HVAC', 'Heat pump installs with rebate paperwork handled.'], ['property', 'HVAC', 'Works in houses, townhomes and small apartment blocks.']],
    ],
  },
  {
    categories: ['Electrical'], names: ['Electric Co', 'Lighting & Power'], rate: 11000, min: 9000,
    notes: [
      [['specialty', 'Electrical', 'Outlets, switches and circuit troubleshooting.'], ['warranty', 'Electrical', 'One-year warranty on all installs.']],
      [['specialty', 'Electrical', 'Indoor and outdoor lighting, including low-voltage garden lights.'], ['approval', 'Electrical', 'Always asks before taking work in a crawl space.']],
    ],
  },
  {
    categories: ['General'], names: ['Home Repair', 'Fix-It Crew'], rate: 7900, min: 5000,
    notes: [
      [['specialty', 'General', 'Doors, windows, trim and small carpentry.'], ['flexibility', 'General', 'Will combine several small tasks into one visit.']],
      [['specialty', 'General', 'Drywall repair, painting and appliance installs.'], ['payment', 'General', 'Payment on completion.']],
    ],
  },
  {
    categories: ['General', 'Plumbing', 'Electrical'], names: ['Property Services', 'Maintenance Group'], rate: 9400, min: 7000,
    notes: [
      [['specialty', null, 'Repair lists for rental turnovers and home sales.'], ['property', null, 'Works with landlords and property managers.']],
      [['specialty', null, 'Seasonal maintenance visits covering plumbing, electrical and general checks.'], ['exclusion', null, 'Does not take roofing work.']],
    ],
  },
];
const FIRST = ['Robin', 'Drew', 'Kai', 'Noel', 'Lane', 'Marlow', 'Sasha', 'Devon', 'Ellis', 'Frankie'];
const HOURS: Hours[] = ['weekdays', 'six-days', 'every-day'];
MORE_AREAS.forEach(([area, lat, lng], a) => {
  MORE_KINDS.forEach((kind, k) => {
    const i = a * MORE_KINDS.length + k; // 0..49
    const variant = (a + k) % 2;
    SHOWCASE_SHOPS.push({
      n: 21 + i,
      owner: `${FIRST[(a + k * 3) % FIRST.length]} ${area.replace(/\s+/g, '')}`,
      businessName: `${area} ${kind.names[variant]} (demo)`,
      // a little apart from the place's centre, so two shops in one place are not on the same spot
      lat: Number((lat + (k - 2) * 0.004).toFixed(4)),
      lng: Number((lng + (variant ? 0.006 : -0.006)).toFixed(4)),
      categories: kind.categories,
      radiusKm: 15 + ((i * 7) % 6) * 5,
      rateCents: kind.rate + ((i * 3) % 7) * 300 - 600,
      minJobCents: kind.min + ((i * 5) % 4) * 1000,
      maxJobCents: i % 6 === 0 ? 150000 : 250000,
      performance: Number((6.8 + ((i * 37) % 27) / 10).toFixed(1)),
      jobsCompleted: 6 + ((i * 53) % 90),
      hours: HOURS[i % HOURS.length]!,
      notes: kind.notes[variant]!,
    });
  });
});
if (new Set(SHOWCASE_SHOPS.map((x) => x.businessName)).size !== SHOWCASE_SHOPS.length) throw new Error('showcase shop names must be unique');

const week = (hours: Hours): AvailabilityCalendar['weekly'] => {
  const day = hours === 'weekdays' ? [{ start: '08:00', end: '17:00' }] : [{ start: '07:00', end: '19:00' }];
  const sat = hours === 'weekdays' ? [] : hours === 'six-days' ? [{ start: '09:00', end: '15:00' }] : day;
  const sun = hours === 'every-day' ? day : [];
  return { mon: day, tue: day, wed: day, thu: day, fri: day, sat, sun };
};
const email = (n: number): string => `showcase${String(n).padStart(2, '0')}@example.test`;

export async function seedShowcase(opts: { piiKey: string; now: Date }): Promise<{ created: string[]; kept: string[] }> {
  const pw = await hashPassword(DEMO_PASSWORD);
  const { now, piiKey } = opts;
  const created: string[] = [];
  const kept: string[] = [];
  await withTx(SERVICE_CTX, async (tx) => {
    const insurance = new Date(now.getTime() + 365 * 86_400_000).toISOString().slice(0, 10);
    for (const s of SHOWCASE_SHOPS) {
      const mail = email(s.n);
      const prior = await one<{ identity_id: string }>(tx, 'SELECT identity_id FROM identities WHERE email_hash = $1', [emailHash(mail)]);
      if (prior) {
        kept.push(mail);
        continue;
      }
      const licensed = s.categories.filter((c) => c === 'Plumbing' || c === 'Electrical');
      const shop = (await one<{ shop_id: string }>(
        tx,
        `INSERT INTO shops (business_name, contact_email, contact_email_hash, documents_verified, payout_account_verified, licenses_verified, onboarding_notes, created_at)
         VALUES ($1, pgp_sym_encrypt($2,$3), $4, true, true, $5, $6, $7) RETURNING shop_id`,
        // newer than every core demo shop, so "older account first" tie-breaks still favour the core ones
        [s.businessName, mail, piiKey, emailHash(mail), JSON.stringify(Object.fromEntries(licensed.map((c) => [c, true]))), 'Seeded showcase shop (fictional, demonstrations only)', new Date(now.getTime() - (200 - s.n * 5) * 86_400_000)],
      ))!;
      await tx.query("INSERT INTO identities (email_hash, password_hash, role, shop_id, display_name, created_at) VALUES ($1,$2,'shop',$3,$4,$5)", [emailHash(mail), pw, shop.shop_id, s.owner, now]);
      const calendar: AvailabilityCalendar = { timezone: 'America/Los_Angeles', weekly: week(s.hours), overrides: [] };
      await tx.query(
        `INSERT INTO shop_agents (shop_id, service_categories, service_sub_types, service_radius_km, base_location, base_rate_cents_per_hr, minimum_job_value_cents,
           maximum_job_value_cents, availability_calendar, auto_accept_threshold, preferred_urgency_tiers, license_numbers, insurance_expiry, bank_account_ref,
           performance_score, jobs_completed, active, created_at, updated_at)
         VALUES ($1,$2,'{"accept_all": true}',$3, ST_SetSRID(ST_MakePoint($4,$5),4326)::geography, $6, $7, $8, $9, NULL, $10, $11, $12, $13, $14, $15, true, $16, $16)`,
        [
          shop.shop_id,
          s.categories,
          s.radiusKm,
          s.lng,
          s.lat,
          s.rateCents,
          s.minJobCents,
          s.maxJobCents,
          JSON.stringify(calendar),
          s.hours === 'weekdays' ? '{T2,T3}' : '{T1,T2,T3}',
          JSON.stringify(Object.fromEntries(licensed.map((c) => [c, `DEMO-${c.slice(0, 2).toUpperCase()}-${2000 + s.n}`]))),
          insurance,
          `acct_fake_showcase_${s.n}`,
          s.performance,
          s.jobsCompleted,
          now,
        ],
      );
      for (const [topic, trade, statement] of s.notes) {
        await tx.query('INSERT INTO shop_agent_knowledge (shop_id, topic, trade, statement, created_at) VALUES ($1,$2,$3,$4,$5)', [shop.shop_id, topic, trade, statement, now]);
      }
      created.push(mail);
    }
  });
  return { created, kept };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = loadConfig();
  if (config.env === 'production') throw new Error('the showcase seed must never run in production');
  initPool(config.databaseUrl);
  try {
    const r = await seedShowcase({ piiKey: config.piiKey, now: new Date() });
    console.log(`Showcase shops (fictional): ${r.created.length} created, ${r.kept.length} already there. Password for every account: ${DEMO_PASSWORD}`);
    for (const s of SHOWCASE_SHOPS) console.log(`  ${email(s.n)}  ${s.businessName} - ${s.categories.join(', ')}`);
  } finally {
    await closePool();
  }
}
