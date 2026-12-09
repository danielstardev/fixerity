import { databaseUrl, isTestEnv, loadEnv, requireEnv } from '@fixerity/db';
import { DEFAULT_MAE_WEIGHTS, validateWeights, type MaeWeights } from '@fixerity/domain';

loadEnv();

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};
const str = (name: string, fallback: string): string => process.env[name] || fallback;

function maeWeights(): MaeWeights {
  const w = {
    price: num('MAE_WEIGHT_PRICE', DEFAULT_MAE_WEIGHTS.price),
    performance: num('MAE_WEIGHT_PERFORMANCE', DEFAULT_MAE_WEIGHTS.performance),
    availability: num('MAE_WEIGHT_AVAILABILITY', DEFAULT_MAE_WEIGHTS.availability),
    distance: num('MAE_WEIGHT_DISTANCE', DEFAULT_MAE_WEIGHTS.distance),
  };
  validateWeights(w);
  return w;
}

export function loadConfig() {
  const env = str('FIXERITY_ENV', 'development') as 'development' | 'test' | 'production';
  const gateway = str('PAYMENT_GATEWAY', 'fake') as 'fake' | 'stripe';
  const stripeKey = process.env.STRIPE_SECRET_KEY ?? '';
  if (gateway === 'stripe' && !stripeKey.startsWith('sk_test_')) {
    // Live payments are out of scope until legal review and Stripe approval (brief §9).
    throw new Error('PAYMENT_GATEWAY=stripe requires a Stripe TEST key (sk_test_...). Live keys are refused.');
  }
  return {
    env,
    isTest: isTestEnv(),
    /** demo clock + fake-payment controls are only ever exposed outside production */
    demoControls: env !== 'production',
    port: num('API_PORT', 4000),
    webOrigin: str('WEB_ORIGIN', `http://localhost:${num('WEB_PORT', 3000)}`),
    /** base URL browsers use to reach this API (signed upload/download links) */
    publicUrl: str('API_PUBLIC_URL', `http://localhost:${num('API_PORT', 4000)}`),
    databaseUrl: databaseUrl('app'),
    redisUrl: str('REDIS_URL', 'redis://localhost:6379'),
    redisPrefix: isTestEnv() ? 'fxt:' : 'fx:',
    kafkaBrokers: str('KAFKA_BROKERS', 'localhost:9092').split(','),
    topicPrefix: isTestEnv() ? 'test.' : '',
    auth: {
      adapter: str('AUTH_ADAPTER', 'local') as 'local' | 'cognito',
      jwtSecret: requireEnv('JWT_SECRET'),
      jwtTtlSeconds: num('JWT_TTL_SECONDS', 900),
      serviceJwtSecret: requireEnv('SERVICE_JWT_SECRET'),
      cognito: {
        region: str('AWS_REGION', 'us-west-2'),
        userPoolId: process.env.COGNITO_USER_POOL_ID ?? '',
        clientId: process.env.COGNITO_CLIENT_ID ?? '',
      },
    },
    piiKey: requireEnv('PII_ENCRYPTION_KEY'),
    ca: {
      // Tests are deterministic: they use the local keyword classifier unless explicitly overridden.
      classifier: (isTestEnv() ? str('TEST_CA_CLASSIFIER', 'local') : str('CA_CLASSIFIER', 'auto')) as 'auto' | 'openai' | 'local',
      /** set to use a separately deployed Customer Agent process instead of in-process classification */
      serviceUrl: isTestEnv() ? '' : (process.env.CA_SERVICE_URL ?? ''),
      openaiApiKey: process.env.OPENAI_API_KEY ?? '',
      openaiModel: str('OPENAI_MODEL', 'gpt-4o-mini'),
      openaiAgentModel: str('OPENAI_AGENT_MODEL', str('OPENAI_MODEL', 'gpt-4o-mini')),
      confidenceThreshold: num('CA_CONFIDENCE_THRESHOLD', 0.75),
      maxClarifications: num('CA_MAX_CLARIFICATIONS', 2),
      maxInputChars: num('CA_MAX_INPUT_CHARS', 500),
    },
    mae: {
      weights: maeWeights(),
      tieThreshold: num('MAE_TIE_THRESHOLD', 0.02),
      cacheTtlSeconds: num('MAE_CACHE_TTL_SECONDS', 30),
      timeoutMs: num('MAE_TIMEOUT_MS', 2000),
      retryDelaySeconds: num('MAE_RETRY_DELAY_SECONDS', 30),
      maxAttempts: num('MAE_MAX_ATTEMPTS', 3),
      /** earliest allowed appointment start, measured from the matching run (decision: covers the confirmation windows) */
      minLeadMinutes: num('MAE_MIN_LEAD_MINUTES', 60),
    },
    yia: {
      minMultiplier: num('YIA_MIN_MULTIPLIER', 0.8),
      maxMultiplier: num('YIA_MAX_MULTIPLIER', 1.25),
      advisoryMode: str('YIA_ADVISORY_MODE', 'true') === 'true',
      demandWindowMinutes: num('YIA_DEMAND_WINDOW_MINUTES', 120),
      demandThresholdLow: num('YIA_DEMAND_THRESHOLD_LOW', 3),
      demandThresholdHigh: num('YIA_DEMAND_THRESHOLD_HIGH', 5),
    },
    talks: {
      /** the customer's agent talks with the agents of the top three matched shops before the proposal */
      enabled: str('AGENT_TALKS', 'true') === 'true',
      /** a short, fast model: fifteen-odd small calls per request */
      openaiModel: str('OPENAI_TALK_MODEL', str('OPENAI_MODEL', 'gpt-4o-mini')),
      /** a conversation still open after this long is closed and the request goes on */
      timeoutSeconds: num('AGENT_TALK_TIMEOUT_SECONDS', 90),
    },
    cga: {
      proposalExpirySeconds: num('CGA_PROPOSAL_EXPIRY_SECONDS', 1800),
      shopAckSeconds: num('CGA_SHOP_ACK_SECONDS', 900),
      ceilingMultiplier: str('CGA_PRICE_CEILING_MULTIPLIER', '1.15'),
      feeRate: str('CGA_PLATFORM_FEE_RATE', '0.10'),
    },
    payments: {
      gateway,
      stripeSecretKey: stripeKey,
      stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
      fakeWebhookSecret: str('FAKE_WEBHOOK_SECRET', 'fake-gateway-local-secret'),
    },
    storageDir: isTestEnv() ? '.local-storage-test' : str('LOCAL_STORAGE_DIR', '.local-storage'),
  };
}
export type Config = ReturnType<typeof loadConfig>;
