import crypto from 'node:crypto';

// All server settings come from environment variables (see server/.env.example).
// mode is NOT read from the environment: only the `preview` command (main.ts) can turn preview mode on.

export type Mode = 'production' | 'preview' | 'test';

export interface Config {
  mode: Mode;
  host: string;
  port: number;
  appUrl: string; // public base URL, e.g. https://app.example.com (no trailing slash)
  redirectOtherHosts?: boolean; // REDIRECT_OTHER_HOSTS=true: page visits on any other host (the old address) are sent to appUrl
  databaseUrl: string;
  dbPoolMax: number;
  supabase: { url: string; serviceKey: string; anonKey: string };
  jwt: { mode: 'hs256' | 'jwks' | 'auto'; secret: string; jwksUrl: string; issuer: string; audience: string };
  sessionSecret: string;
  ai: {
    provider: 'anthropic' | 'gemini' | 'claude-cli' | 'mock';
    /** Google AI Studio key (provider gemini: free tier, for testing only; Google may use the data). */
    geminiApiKey?: string;
    apiKey: string;
    model: string;
    batch: boolean; // Message Batches (50% cheaper) - production default
    chunkSize: number; // jobs per AI request
    maxBatchRequests: number;
    monthlyBudgetUsd: number; // MONTHLY_AI_BUDGET_USD: AI matching pauses when this month's estimated spend reaches it (0 = no limit)
    priceInPerMTok: number; // USD per million input tokens (Claude Haiku 5.5: $0.10)
    priceOutPerMTok: number; // USD per million output tokens (Claude Haiku 5.5: $0.50); Message Batches cost half
  };
  /** "Continue with Google" on the login page: only after the Google provider is enabled in Supabase Auth. */
  googleLogin: boolean;
  /** Our own Google sign-in (OAuth client "Snidget Login"): Google then shows our domain, not supabase.co. Empty = off. */
  googleLoginClient: { id: string; secret: string };
  gmail: {
    enabled: boolean; // "Connect Gmail" button works (needs Google client)
    sendEnabled: boolean; // worker may create drafts / send (feature flag)
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    keys: Map<number, Buffer>; // key_version -> 32-byte AES key
    keyVersion: number;
  };
  paddle: {
    environment: 'sandbox' | 'production';
    apiKey: string;
    clientToken: string;
    webhookSecrets: string[]; // more than one during secret rotation
    toleranceSec: number;
    prices: Record<string, string>; // Paddle price id -> plan id
    pastDueGraceDays: number;
  };
  /** BILLING_PROVIDERS="paypal,dodo,paddle": the order is the order shown at checkout. Each one is only used when its keys are set. */
  billing: { providers: Array<'paypal' | 'dodo' | 'paddle'> };
  paypal: {
    environment: 'sandbox' | 'live';
    clientId: string;
    clientSecret: string;
    webhookId: string; // the id PayPal shows for our webhook (needed to verify each event)
    plans: Record<string, string>; // PayPal billing plan id (P-...) -> plan id
  };
  dodo: {
    environment: 'test' | 'live';
    apiKey: string;
    webhookSecrets: string[]; // whsec_... (more than one during rotation)
    toleranceSec: number;
    products: Record<string, string>; // Dodo product id (pdt_...) -> plan id
  };
  worker: {
    tickMs: number;
    claimLimit: number;
    fetchEveryHours: number;
    fetchHourUtc: number;
    fetchConcurrency: number;
    pollMs: number;
  };
  email: {
    provider: 'resend' | 'outbox' | 'none'; // none = production without RESEND_API_KEY (Supabase sends login emails, no digest)
    resendApiKey: string;
    from: string; // e.g. "Snidget <hello@example.com>" (domain verified in Resend)
    brand: string;
    postalAddress: string; // CAN-SPAM: a valid physical postal address in every commercial email
    // Resend free plan: 100 emails/day and 3,000/month. Sign-in emails may use everything up to the hard limits;
    // daily digests stop at dailyCap - loginReserve and wait (digest_status = 'deferred') until there is room.
    dailyCap: number; // EMAIL_DAILY_CAP (default 90)
    dailyHard: number; // EMAIL_DAILY_HARD (default 100 = Resend free)
    monthlyCap: number; // EMAIL_MONTHLY_CAP (default 2,900): digests stop here
    monthlyHard: number; // EMAIL_MONTHLY_HARD (default 3,000 = Resend free): sign-in emails stop here
    loginReserve: number; // EMAIL_LOGIN_RESERVE (default 15): kept free each day for sign-in emails
  };
  // Free-tier limits (Supabase Free: 500 MB database, 1 GB Storage, 50,000 monthly users, 5 GB egress;
  // Auth emails only through custom SMTP = Resend). Only the database and Storage limits are enforced here.
  db: {
    budgetMb: number; // DB_BUDGET_MB (default 400): over this, the oldest unused jobs are removed
    jobMaxAgeDays: number; // JOB_MAX_AGE_DAYS (default 60): jobs older than this (and older than every user's max job age) are removed unless a user tracks them
    jobUnseenDays: number; // JOB_UNSEEN_DAYS (default 7): jobs no fetch has seen for this long are removed unless a user tracks them
    keepMatchedDays: number; // KEEP_MATCHED_DAYS (default 180): good fits nobody applied to / marked are removed after this
  };
  backup: {
    everyDays: number; // BACKUP_EVERY_DAYS (default 7; 0 = off)
    keep: number; // BACKUP_KEEP (default 8)
    bucket: string; // private Supabase Storage bucket (default 'backups')
  };
  runNowCooldownMin: number;
  cvParsesPerDay: number;
}

const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const int = (v: string | undefined, d: number) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const num = int;

/** GMAIL_TOKEN_KEY = base64 of 32 random bytes (current key). GMAIL_TOKEN_KEYS_OLD = "1:base64,2:base64" (old versions, for rotation). */
function parseKeys(env: NodeJS.ProcessEnv): { keys: Map<number, Buffer>; version: number } {
  const keys = new Map<number, Buffer>();
  const version = int(env.GMAIL_TOKEN_KEY_VERSION, 1);
  for (const part of (env.GMAIL_TOKEN_KEYS_OLD ?? '').split(',').filter(Boolean)) {
    const [v, b64] = part.split(':');
    keys.set(Number(v), Buffer.from(b64, 'base64'));
  }
  if (env.GMAIL_TOKEN_KEY) keys.set(version, Buffer.from(env.GMAIL_TOKEN_KEY, 'base64'));
  for (const [v, k] of keys) if (k.length !== 32) throw new Error(`Gmail token key version ${v} must be 32 bytes (base64 of 32 random bytes)`);
  return { keys, version };
}

/** PREFIX_BASIC / PREFIX_PRO = comma separated provider ids -> { id: plan }. */
function parsePrices(env: NodeJS.ProcessEnv, prefix = 'PADDLE_PRICE_IDS'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [plan, v] of [['basic', env[`${prefix}_BASIC`]], ['pro', env[`${prefix}_PRO`]]] as const) {
    for (const id of (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)) out[id] = plan;
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, mode: Mode = 'production'): Config {
  const { keys, version } = parseKeys(env);
  const supabaseUrl = (env.SUPABASE_URL ?? '').replace(/\/$/, '');
  const port = int(env.PORT, mode === 'preview' ? 4318 : 8080);
  const cfg: Config = {
    mode,
    host: env.HOST ?? (mode === 'production' ? '0.0.0.0' : '127.0.0.1'),
    port,
    appUrl: (env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    redirectOtherHosts: env.REDIRECT_OTHER_HOSTS === 'true',
    databaseUrl: env.DATABASE_URL ?? '',
    dbPoolMax: int(env.DB_POOL_MAX, 5),
    supabase: { url: supabaseUrl, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY ?? '', anonKey: env.SUPABASE_ANON_KEY ?? '' },
    jwt: {
      mode: (env.SUPABASE_JWT_MODE as Config['jwt']['mode']) || 'auto',
      secret: env.SUPABASE_JWT_SECRET ?? '',
      jwksUrl: env.SUPABASE_JWKS_URL || (supabaseUrl ? `${supabaseUrl}/auth/v1/.well-known/jwks.json` : ''),
      issuer: env.SUPABASE_JWT_ISSUER || (supabaseUrl ? `${supabaseUrl}/auth/v1` : ''),
      audience: env.SUPABASE_JWT_AUDIENCE || 'authenticated',
    },
    sessionSecret: env.SESSION_SECRET ?? '',
    ai: {
      provider: (env.AI_PROVIDER as Config['ai']['provider']) || 'anthropic',
      apiKey: env.ANTHROPIC_API_KEY ?? '',
      geminiApiKey: env.GEMINI_API_KEY ?? '',
      model: env.AI_MODEL || (env.AI_PROVIDER === 'gemini' ? 'gemini-3.5-flash-lite' : 'claude-haiku-5-5'),
      // Batches exist only for Anthropic; Gemini uses normal calls.
      batch: env.AI_PROVIDER === 'gemini' ? false : bool(env.AI_USE_BATCH, true),
      chunkSize: int(env.AI_CHUNK_SIZE, 15),
      maxBatchRequests: int(env.AI_MAX_BATCH_REQUESTS, 5000),
      monthlyBudgetUsd: num(env.MONTHLY_AI_BUDGET_USD, 25),
      priceInPerMTok: num(env.AI_PRICE_IN_PER_MTOK, 0.10),
      priceOutPerMTok: num(env.AI_PRICE_OUT_PER_MTOK, 0.50),
    },
    googleLogin: bool(env.GOOGLE_LOGIN, false),
    googleLoginClient: { id: env.GOOGLE_LOGIN_CLIENT_ID ?? '', secret: env.GOOGLE_LOGIN_CLIENT_SECRET ?? '' },
    gmail: {
      enabled: bool(env.GMAIL_ENABLED, false),
      sendEnabled: bool(env.GMAIL_SEND_ENABLED, false),
      clientId: env.GOOGLE_CLIENT_ID ?? '',
      clientSecret: env.GOOGLE_CLIENT_SECRET ?? '',
      redirectUri: env.GOOGLE_REDIRECT_URI || `${(env.APP_URL ?? `http://localhost:${port}`).replace(/\/$/, '')}/gmail/callback`,
      keys,
      keyVersion: version,
    },
    paddle: {
      environment: env.PADDLE_ENV === 'production' ? 'production' : 'sandbox',
      apiKey: env.PADDLE_API_KEY ?? '',
      clientToken: env.PADDLE_CLIENT_TOKEN ?? '',
      webhookSecrets: (env.PADDLE_WEBHOOK_SECRET ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      toleranceSec: int(env.PADDLE_WEBHOOK_TOLERANCE_SEC, 5),
      prices: parsePrices(env),
      pastDueGraceDays: int(env.PAST_DUE_GRACE_DAYS, 7),
    },
    billing: {
      providers: [...new Set((env.BILLING_PROVIDERS || 'paypal,dodo,paddle').split(',').map((s) => s.trim().toLowerCase())
        .filter((s): s is 'paypal' | 'dodo' | 'paddle' => s === 'paypal' || s === 'dodo' || s === 'paddle'))],
    },
    paypal: {
      environment: env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox',
      clientId: env.PAYPAL_CLIENT_ID ?? '',
      clientSecret: env.PAYPAL_CLIENT_SECRET ?? '',
      webhookId: env.PAYPAL_WEBHOOK_ID ?? '',
      plans: parsePrices(env, 'PAYPAL_PLAN_IDS'),
    },
    dodo: {
      environment: env.DODO_ENV === 'live' ? 'live' : 'test',
      apiKey: env.DODO_API_KEY ?? '',
      webhookSecrets: (env.DODO_WEBHOOK_SECRET ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      toleranceSec: int(env.DODO_WEBHOOK_TOLERANCE_SEC, 300),
      products: parsePrices(env, 'DODO_PRODUCT_IDS'),
    },
    worker: {
      tickMs: int(env.WORKER_TICK_MS, 60_000),
      claimLimit: int(env.WORKER_CLAIM_LIMIT, 4),
      fetchEveryHours: int(env.FETCH_EVERY_HOURS, 20),
      fetchHourUtc: int(env.FETCH_HOUR_UTC, 10),
      fetchConcurrency: int(env.FETCH_CONCURRENCY, 8),
      pollMs: int(env.BATCH_POLL_MS, 60_000),
    },
    email: {
      provider: env.RESEND_API_KEY ? 'resend' : mode === 'production' ? 'none' : 'outbox',
      resendApiKey: env.RESEND_API_KEY ?? '',
      from: env.EMAIL_FROM ?? '',
      brand: env.BRAND_NAME || 'Snidget',
      postalAddress: env.MAIL_POSTAL_ADDRESS || '',
      dailyCap: int(env.EMAIL_DAILY_CAP, 90),
      dailyHard: int(env.EMAIL_DAILY_HARD, 100),
      monthlyCap: int(env.EMAIL_MONTHLY_CAP, 2900),
      monthlyHard: int(env.EMAIL_MONTHLY_HARD, 3000),
      loginReserve: int(env.EMAIL_LOGIN_RESERVE, 15),
    },
    db: {
      budgetMb: int(env.DB_BUDGET_MB, 400),
      jobMaxAgeDays: int(env.JOB_MAX_AGE_DAYS, 60),
      jobUnseenDays: int(env.JOB_UNSEEN_DAYS, 7),
      keepMatchedDays: int(env.KEEP_MATCHED_DAYS, 180),
    },
    backup: {
      everyDays: int(env.BACKUP_EVERY_DAYS, 7),
      keep: int(env.BACKUP_KEEP, 8),
      bucket: env.BACKUP_BUCKET || 'backups',
    },
    runNowCooldownMin: int(env.RUN_NOW_COOLDOWN_MIN, 10),
    cvParsesPerDay: int(env.CV_PARSES_PER_DAY, 10),
  };
  if (mode === 'production') checkProduction(cfg);
  return cfg;
}

/** Fail fast with a clear list instead of half-working in production. */
export function checkProduction(cfg: Config) {
  const missing: string[] = [];
  if (!cfg.databaseUrl) missing.push('DATABASE_URL');
  if (!cfg.supabase.url) missing.push('SUPABASE_URL');
  if (!cfg.supabase.serviceKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!cfg.supabase.anonKey) missing.push('SUPABASE_ANON_KEY');
  if (cfg.sessionSecret.length < 32) missing.push('SESSION_SECRET (32+ characters)');
  if (cfg.jwt.mode === 'hs256' && !cfg.jwt.secret) missing.push('SUPABASE_JWT_SECRET');
  // gemini = free testing stage only (switch to anthropic before real customers: Google may use free-tier data).
  if (cfg.ai.provider !== 'anthropic' && cfg.ai.provider !== 'gemini') missing.push('AI_PROVIDER must be "anthropic" (or "gemini" while testing) in production');
  if (cfg.ai.provider === 'anthropic' && !cfg.ai.apiKey) missing.push('ANTHROPIC_API_KEY');
  if (cfg.ai.provider === 'gemini' && !cfg.ai.geminiApiKey) missing.push('GEMINI_API_KEY');
  if (!/^https:\/\//.test(cfg.appUrl)) missing.push('APP_URL (https://...)');
  if (cfg.gmail.enabled && (!cfg.gmail.clientId || !cfg.gmail.clientSecret || !cfg.gmail.keys.has(cfg.gmail.keyVersion))) {
    missing.push('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GMAIL_TOKEN_KEY (needed because GMAIL_ENABLED=true)');
  }
  // Sandbox and live Paddle keys must not be mixed (a classic payments mistake).
  const p = cfg.paddle;
  if (p.apiKey.startsWith('pdl_') && p.clientToken) {
    const liveKey = /_live_/.test(p.apiKey), liveTok = /^live_/.test(p.clientToken);
    const wantLive = p.environment === 'production';
    if (liveKey !== wantLive || liveTok !== wantLive) missing.push(`PADDLE_API_KEY / PADDLE_CLIENT_TOKEN do not match PADDLE_ENV=${p.environment}`);
  }
  // Half-configured payment providers stay switched off silently otherwise (checkout works, webhooks never verify).
  const pp = cfg.paypal, pv = [pp.clientId, pp.clientSecret, pp.webhookId, Object.keys(pp.plans).length ? 'x' : ''];
  if (pv.some(Boolean) && !pv.every(Boolean)) missing.push('PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET / PAYPAL_WEBHOOK_ID / PAYPAL_PLAN_IDS_BASIC or _PRO (set all of them, or none)');
  const dd = cfg.dodo, dv = [dd.apiKey, dd.webhookSecrets.length ? 'x' : '', Object.keys(dd.products).length ? 'x' : ''];
  if (dv.some(Boolean) && !dv.every(Boolean)) missing.push('DODO_API_KEY / DODO_WEBHOOK_SECRET / DODO_PRODUCT_IDS_BASIC or _PRO (set all of them, or none)');
  if (cfg.email.provider === 'resend' && !/@/.test(cfg.email.from)) missing.push('EMAIL_FROM (needed because RESEND_API_KEY is set)');
  // Emails are service emails only (sign-in links, the user's own job matches, no ads or offers): CAN-SPAM's postal
  // address rule is for commercial emails. Before sending ANY marketing email, set MAIL_POSTAL_ADDRESS (footer shows it).
  if (missing.length) throw new Error(`Server configuration is incomplete:\n - ${missing.join('\n - ')}`);
}

export const randomSecret = () => crypto.randomBytes(32).toString('base64url');
