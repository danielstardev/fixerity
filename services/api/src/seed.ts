import { pathToFileURL } from 'node:url';
import { SUB_TYPES, TAXONOMY_VERSION, type AvailabilityCalendar, type Category } from '@fixerity/domain';
import { emailHash, hashPassword } from './auth/tokens.js';
import { loadConfig } from './config.js';
import { SERVICE_CTX, closePool, initPool, one, withTx, type Tx } from './lib/db.js';

/**
 * Demo seed: taxonomy, one customer, one Operations user and five FICTIONAL shops
 * (three eligible for a Seattle plumbing job, one inactive, one outside its service radius).
 * Idempotent: running it again changes nothing. No real personal data.
 */
export const DEMO_PASSWORD = 'demo-password-1';
export const DEMO = {
  customer: { email: 'casey@example.test', name: 'Casey Customer' },
  ops: { email: 'ops@example.test', name: 'Olive Ops' },
};

const everyDay = (start: string, end: string): AvailabilityCalendar['weekly'] => ({
  mon: [{ start, end }], tue: [{ start, end }], wed: [{ start, end }], thu: [{ start, end }], fri: [{ start, end }], sat: [{ start, end }], sun: [{ start, end }],
});

export interface SeedShop {
  key: string;
  email: string;
  owner: string;
  businessName: string;
  lat: number;
  lng: number;
  categories: Category[];
  radiusKm: number;
  rateCents: number;
  performance: number;
  jobsCompleted: number;
  active: boolean;
  note: string;
}

export const DEMO_SHOPS: SeedShop[] = [
  { key: 'shop1', email: 'shop1@example.test', owner: 'Riley Rainier', businessName: 'Rainier Plumbing Co (demo)', lat: 47.6205, lng: -122.3493, categories: ['Plumbing', 'General'], radiusKm: 25, rateCents: 9000, performance: 8.2, jobsCompleted: 12, active: true, note: 'eligible' },
  { key: 'shop2', email: 'shop2@example.test', owner: 'Emery Emerald', businessName: 'Emerald City Pipeworks (demo)', lat: 47.6101, lng: -122.2015, categories: ['Plumbing'], radiusKm: 30, rateCents: 11000, performance: 7.4, jobsCompleted: 8, active: true, note: 'eligible' },
  { key: 'shop3', email: 'shop3@example.test', owner: 'Cam Cascade', businessName: 'Cascade Home Services (demo)', lat: 47.674, lng: -122.1215, categories: ['Plumbing', 'HVAC', 'Electrical', 'General'], radiusKm: 40, rateCents: 10000, performance: 6.5, jobsCompleted: 0, active: true, note: 'eligible (new shop)' },
  { key: 'shop4', email: 'shop4@example.test', owner: 'Indy Inactive', businessName: 'Not Yet Active Plumbing (demo)', lat: 47.6062, lng: -122.3321, categories: ['Plumbing'], radiusKm: 25, rateCents: 8000, performance: 6.5, jobsCompleted: 0, active: false, note: 'inactive: awaiting concierge activation' },
  { key: 'shop5', email: 'shop5@example.test', owner: 'Toby Tacoma', businessName: 'Tacoma Drain Experts (demo)', lat: 47.2529, lng: -122.4443, categories: ['Plumbing'], radiusKm: 10, rateCents: 8500, performance: 7.9, jobsCompleted: 20, active: true, note: 'outside its service radius for Seattle addresses' },
];

export async function seedTaxonomy(tx: Tx): Promise<void> {
  for (const s of SUB_TYPES) {
    await tx.query(
      `INSERT INTO job_sub_types (category, sub_type, label, complexity, p50_value_cents, taxonomy_version) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (category, sub_type) DO UPDATE SET label = EXCLUDED.label, complexity = EXCLUDED.complexity, p50_value_cents = EXCLUDED.p50_value_cents, taxonomy_version = EXCLUDED.taxonomy_version`,
      [s.category, s.subType, s.label, s.complexity, s.p50ValueCents, TAXONOMY_VERSION],
    );
  }
}

export interface SeedResult {
  customerId: string;
  opsIdentityId: string;
  shops: Record<string, string>;
}

export async function seedDemo(opts: { piiKey: string; now: Date; gateway: 'fake' | 'stripe' }): Promise<SeedResult> {
  const pw = await hashPassword(DEMO_PASSWORD);
  const { now, piiKey } = opts;
  return withTx(SERVICE_CTX, async (tx) => {
    await seedTaxonomy(tx);

    const existing = async (email: string) => one<{ identity_id: string; customer_id: string | null; shop_id: string | null }>(tx, 'SELECT identity_id, customer_id, shop_id FROM identities WHERE email_hash = $1', [emailHash(email)]);

    // Operations user
    let ops = await existing(DEMO.ops.email);
    if (!ops) ops = await one(tx, "INSERT INTO identities (email_hash, password_hash, role, display_name, created_at) VALUES ($1,$2,'ops',$3,$4) RETURNING identity_id, customer_id, shop_id", [emailHash(DEMO.ops.email), pw, DEMO.ops.name, now]);

    // Customer with a default tokenized TEST payment method (fake gateway only; never card data)
    let cust = await existing(DEMO.customer.email);
    if (!cust) {
      const c = (await one<{ customer_id: string }>(tx, 'INSERT INTO customers (email, email_hash, display_name, created_at) VALUES (pgp_sym_encrypt($1,$2), $3, $4, $5) RETURNING customer_id', [DEMO.customer.email, piiKey, emailHash(DEMO.customer.email), DEMO.customer.name, now]))!;
      cust = await one(tx, "INSERT INTO identities (email_hash, password_hash, role, customer_id, display_name, created_at) VALUES ($1,$2,'customer',$3,$4,$5) RETURNING identity_id, customer_id, shop_id", [emailHash(DEMO.customer.email), pw, c.customer_id, DEMO.customer.name, now]);
      if (opts.gateway === 'fake') {
        await tx.query("INSERT INTO payment_methods (customer_id, gateway, gateway_method_ref, brand, last4, is_default, created_at) VALUES ($1,'fake','pm_fake_ok_seed_casey','test','4242',true,$2)", [c.customer_id, now]);
      }
    }

    const insurance = new Date(now.getTime() + 365 * 86_400_000).toISOString().slice(0, 10);
    const shops: Record<string, string> = {};
    for (const s of DEMO_SHOPS) {
      const prior = await existing(s.email);
      if (prior?.shop_id) {
        shops[s.key] = prior.shop_id;
        continue;
      }
      const licensed = s.categories.filter((c) => c === 'Plumbing' || c === 'Electrical');
      const shop = (await one<{ shop_id: string }>(
        tx,
        `INSERT INTO shops (business_name, contact_email, contact_email_hash, documents_verified, payout_account_verified, licenses_verified, onboarding_notes, created_at)
         VALUES ($1, pgp_sym_encrypt($2,$3), $4, true, true, $5, $6, $7) RETURNING shop_id`,
        // staggered created_at so "older account first" tie-breaks are deterministic
        [s.businessName, s.email, piiKey, emailHash(s.email), JSON.stringify(Object.fromEntries(licensed.map((c) => [c, true]))), `Seeded demo shop: ${s.note}`, new Date(now.getTime() - (400 - DEMO_SHOPS.indexOf(s) * 30) * 86_400_000)],
      ))!;
      await tx.query("INSERT INTO identities (email_hash, password_hash, role, shop_id, display_name, created_at) VALUES ($1,$2,'shop',$3,$4,$5)", [emailHash(s.email), pw, shop.shop_id, s.owner, now]);
      const calendar: AvailabilityCalendar = { timezone: 'America/Los_Angeles', weekly: everyDay('07:00', '19:00'), overrides: [] };
      await tx.query(
        `INSERT INTO shop_agents (shop_id, service_categories, service_sub_types, service_radius_km, base_location, base_rate_cents_per_hr, minimum_job_value_cents,
           maximum_job_value_cents, availability_calendar, auto_accept_threshold, preferred_urgency_tiers, license_numbers, insurance_expiry, bank_account_ref,
           performance_score, jobs_completed, active, created_at, updated_at)
         VALUES ($1,$2,'{"accept_all": true}',$3, ST_SetSRID(ST_MakePoint($4,$5),4326)::geography, $6, 5000, 250000, $7, NULL, '{T1,T2,T3}', $8, $9, $10, $11, $12, $13, $14, $14)`,
        [shop.shop_id, s.categories, s.radiusKm, s.lng, s.lat, s.rateCents, JSON.stringify(calendar), JSON.stringify(Object.fromEntries(licensed.map((c) => [c, `DEMO-${c.slice(0, 2).toUpperCase()}-${1000 + DEMO_SHOPS.indexOf(s)}`]))), insurance, `acct_fake_seed_${s.key}`, s.performance, s.jobsCompleted, s.active, now],
      );
      shops[s.key] = shop.shop_id;
    }
    return { customerId: cust!.customer_id!, opsIdentityId: ops!.identity_id, shops };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = loadConfig();
  if (config.env === 'production') throw new Error('the demo seed must never run in production');
  initPool(config.databaseUrl);
  try {
    const r = await seedDemo({ piiKey: config.piiKey, now: new Date(), gateway: config.payments.gateway });
    console.log('Seeded demo data (fictional). Password for every account:', DEMO_PASSWORD);
    console.log(`  customer  ${DEMO.customer.email}`);
    console.log(`  ops       ${DEMO.ops.email}`);
    for (const s of DEMO_SHOPS) console.log(`  shop      ${s.email}  ${s.businessName} - ${s.note}`);
    console.log(`  taxonomy  ${SUB_TYPES.length} sub-types (${TAXONOMY_VERSION})`, Object.keys(r.shops).length, 'shops');
  } finally {
    await closePool();
  }
}
