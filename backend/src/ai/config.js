import { parseKeys, parseModels } from './util.js';

/**
 * The single place where AI settings and their defaults live. `.env.example` mirrors AI_DEFAULTS.
 *
 *   NINEROUTER_BASE_URL          9router (OpenAI-compatible router), the only provider; with NINEROUTER_API_KEY
 *   NINEROUTER_API_KEY           9router key (comma list allowed); empty = no AI
 *   NINEROUTER_MODEL_<ROLE>      models or combos of a role; NINEROUTER_MODEL_PRIMARY, then the role default.
 *                                Which models a combo holds, and their order, is set in the 9router dashboard
 *   (the old ROUTER9_* names are still read as a fallback, with a deprecation warning)
 *   AI_TIMEOUT_MS[_<ROLE>]       per-request timeout; empty = the role default
 *   AI_MAX_TOKENS                default completion ceiling when a call names none
 *   AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>  completion tokens per UTC day; empty = the role's `paidCap`, 0 = no cap
 *   AI_REASONING[_<ROLE>]        off|low|medium|high; overrides what the caller asks for; empty = the role's
 *                                `reasoning`, then the caller's choice
 *   AI_RETRIES, AI_COOLDOWN_MS   technical knobs (see AI_DEFAULTS)
 */

export const AI_DEFAULTS = Object.freeze({
  timeoutMs: 60000, // AI_TIMEOUT_MS when neither the call, AI_TIMEOUT_MS_<ROLE>, AI_TIMEOUT_MS nor the role names one
  maxTokens: 8192, // AI_MAX_TOKENS
  retries: 2, // AI_RETRIES: extra tries of the same provider+model on 429/5xx before moving on
  cooldownMs: 60 * 60 * 1000, // AI_COOLDOWN_MS: longest park (rejected key, model out of credit or gone)
  transientParkMs: 45000, // a pair that keeps failing (5xx, timeout) sits out 45s, doubling...
  transientParkMaxMs: 5 * 60 * 1000, // ...up to 5 min
  timeoutParkMaxMs: 30 * 60 * 1000 // a timeout or network error parks longer: max(2 x timeout, transientParkMs), doubling, up to 30 min
});

export class AiConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AiConfigError';
  }
}

// ---- roles -------------------------------------------------------------------------------

const roles = new Map();

/**
 * One line per role. `defaultModel`: the 9router model or combo when no env names any. Optional `timeoutMs`,
 * `maxTokens`, `reasoning` (level when AI_REASONING names none), `paidCap` (daily output tokens when
 * AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE> is empty), `ledgerScope` (quota counters; defaults to the lower-case
 * name), `modelsFrom` (another role whose NINEROUTER_MODEL_ list and default this role uses when its own env
 * names none; the paid cap and ledger scope stay this role's own).
 */
export function registerRole(name, spec = {}) {
  const key = String(name ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new TypeError('invalid AI role name: ' + name);
  const role = Object.freeze({
    name: key,
    defaultModel: String(spec.defaultModel ?? ''),
    timeoutMs: Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : null,
    maxTokens: Number(spec.maxTokens) > 0 ? Number(spec.maxTokens) : null,
    reasoning: spec.reasoning ? String(spec.reasoning) : null,
    paidCap: Number(spec.paidCap) > 0 ? Number(spec.paidCap) : null,
    ledgerScope: String(spec.ledgerScope ?? key.toLowerCase()),
    modelsFrom: spec.modelsFrom ? String(spec.modelsFrom).toUpperCase() : null
  });
  roles.set(key, role);
  return role;
}

export function getRole(name) {
  const role = roles.get(String(name ?? '').toUpperCase());
  if (!role) throw new TypeError('unknown AI role: ' + name + ' (registerRole it first)');
  return role;
}

export const roleNames = () => [...roles.keys()];

// 'ChatGPT' is a 9router combo on the owner's ChatGPT account. One quota serves every role, so each has its own cap.
registerRole('MATCH', { defaultModel: 'ChatGPT', timeoutMs: 180000, reasoning: 'medium', paidCap: 1_000_000, ledgerScope: 'tmdb-match' });
registerRole('DEDUPE', { modelsFrom: 'MATCH', timeoutMs: 180000, reasoning: 'medium', paidCap: 1_000_000, ledgerScope: 'catalog-audit' });
registerRole('DESCRIBE', { defaultModel: 'ChatGPT', timeoutMs: 120000, reasoning: 'low', paidCap: 100_000 });
// The review summary (reviewSummarySync.js): about 100 output tokens a title, 8 titles a cycle: some 80 000 a day
// while the backlog lasts.
registerRole('REVIEW', { defaultModel: 'ChatGPT', timeoutMs: 120000, reasoning: 'low', paidCap: 200_000 });

// ---- env --------------------------------------------------------------------------------

/** Old name -> new name. The old one still works for now and logs a warning at startup. */
export const RENAMED_ENV = Object.freeze({
  OPENROUTER_MATCH_PAID_DAILY_OUTPUT_TOKENS: 'AI_PAID_DAILY_OUTPUT_TOKENS_MATCH',
  TMDB_MATCH_AI_TIMEOUT_MS: 'AI_TIMEOUT_MS_MATCH',
  OPENROUTER_COOLDOWN_MS: 'AI_COOLDOWN_MS'
});

/** Settings that became constants. A value still set is used for now, with a warning. */
const FOLDED_ENV = Object.freeze({
  TMDB_MATCH_AI_TRANSIENT_PARK_MS: 'transientParkMs',
  TMDB_MATCH_AI_TRANSIENT_PARK_MAX_MS: 'transientParkMaxMs'
});

// Providers that are gone: the OpenAI-compatible primary (LLM_BASE_URL), the opencode sidecar, OpenRouter.
const UNUSED_ENV = Object.freeze([
  'TMDB_MATCH_AI_RESERVE_PCT', 'LLM_BASE_URL', 'LLM_API_KEY', 'MODEL_PRIMARY', 'MODEL_FALLBACK',
  'OPENCODE_URL', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_MODEL_PRIMARY', 'OPENCODE_CREDENTIALS_DIR',
  'OPENROUTER_API_KEY', 'OPENROUTER_API_KEYS', 'OPENROUTER_BASE_URL', 'OPENROUTER_MATCH_MODELS'
]);
// Model lists of those providers (now NINEROUTER_MODEL_<ROLE>) and the provider order they needed.
const UNUSED_ENV_PATTERN = /^(?:(?:OPENCODE_|OPENROUTER_)?MODEL_[A-Z][A-Z0-9_]*|AI_ROUTE(?:_[A-Z0-9_]+)?)$/;

const text = (value) => String(value ?? '').trim();

function positiveInt(view, name, fallback, warn, minimum = 1) {
  const raw = text(view[name]);
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= minimum) return value;
  warn('[ai] ' + name + ' is not an integer >= ' + minimum + ', using ' + fallback);
  return fallback;
}

/**
 * Read and validate the AI settings. Throws AiConfigError on a setting that cannot work
 * (base URL without key, malformed URL). Never logs a key.
 */
export function readAiConfig(env = process.env, options = {}) {
  const warn = options.warn ?? ((message) => console.warn(message));
  const view = {};
  for (const [name, value] of Object.entries(env)) if (/^(NINEROUTER_|AI_)/.test(name)) view[name] = value;
  const deprecated = [];
  for (const [oldName, newName] of Object.entries(RENAMED_ENV)) {
    if (!text(env[oldName])) continue;
    deprecated.push(oldName);
    if (text(env[newName])) warn('[ai] ' + oldName + ' is deprecated and ignored because ' + newName + ' is set; remove it');
    else {
      view[newName] = env[oldName];
      warn('[ai] ' + oldName + ' is deprecated, rename it to ' + newName);
    }
  }
  // ROUTER9_* (old) -> NINEROUTER_*: same suffix; the new name wins. The warning names the variables, never a value.
  for (const oldName of Object.keys(env)) {
    const match = /^ROUTER9_(BASE_URL|API_KEY|MODEL_[A-Z0-9_]+)$/.exec(oldName);
    if (!match || !text(env[oldName])) continue;
    const newName = 'NINEROUTER_' + match[1];
    deprecated.push(oldName);
    if (text(env[newName])) warn('[ai] ' + oldName + ' is deprecated and ignored because ' + newName + ' is set; remove it');
    else {
      view[newName] = env[oldName];
      warn('[ai] ' + oldName + ' is deprecated, rename it to ' + newName);
    }
  }
  const folded = {};
  for (const [oldName, field] of Object.entries(FOLDED_ENV)) {
    if (!text(env[oldName])) continue;
    deprecated.push(oldName);
    folded[field] = text(env[oldName]);
    warn('[ai] ' + oldName + ' is deprecated (now a built-in default); its value is still used, remove it to use the default');
  }
  const unused = [...new Set([...UNUSED_ENV, ...Object.keys(env).filter((name) => UNUSED_ENV_PATTERN.test(name))])];
  for (const name of unused) {
    if (!text(env[name])) continue;
    deprecated.push(name);
    warn('[ai] ' + name + ' is no longer read; remove it');
  }

  let nineRouter = null;
  const nineRouterKeys = parseKeys(view.NINEROUTER_API_KEY);
  const nineRouterUrl = text(view.NINEROUTER_BASE_URL).replace(/\/+$/, '');
  if (nineRouterKeys.length || nineRouterUrl) {
    if (!nineRouterUrl) throw new AiConfigError('NINEROUTER_BASE_URL is required when NINEROUTER_API_KEY is set');
    let url;
    try { url = new URL(nineRouterUrl); } catch { throw new AiConfigError('NINEROUTER_BASE_URL is not a valid URL'); }
    if (!/^https?:$/.test(url.protocol)) throw new AiConfigError('NINEROUTER_BASE_URL must be http(s)');
    nineRouter = { name: '9router', baseUrl: nineRouterUrl, keys: nineRouterKeys };
  }
  for (const name of roles.keys()) roleReasoning({ view }, name); // fail at startup on a bad AI_REASONING
  const parkMs = Number(folded.transientParkMs);
  const parkMaxMs = Number(folded.transientParkMaxMs);
  return Object.freeze({
    view: Object.freeze(view),
    nineRouter,
    timeoutMs: positiveInt(view, 'AI_TIMEOUT_MS', null, warn, 1000),
    maxTokens: positiveInt(view, 'AI_MAX_TOKENS', AI_DEFAULTS.maxTokens, warn),
    retries: positiveInt(view, 'AI_RETRIES', AI_DEFAULTS.retries, warn, 0),
    cooldownMs: positiveInt(view, 'AI_COOLDOWN_MS', AI_DEFAULTS.cooldownMs, warn, 1000),
    transientParkMs: Number.isInteger(parkMs) && parkMs >= 1000 ? parkMs : AI_DEFAULTS.transientParkMs,
    transientParkMaxMs: Number.isInteger(parkMaxMs) && parkMaxMs >= 1000 ? parkMaxMs : AI_DEFAULTS.transientParkMaxMs,
    fake: ['1', 'true', 'yes', 'on'].includes(text(view.AI_FAKE).toLowerCase()),
    deprecated
  });
}

/**
 * Where a role's calls go: `[{ provider, models }]`, empty without a key or a model. Models:
 * NINEROUTER_MODEL_<ROLE>, else NINEROUTER_MODEL_PRIMARY, else `defaultModel`. A role with `modelsFrom`
 * reads the donor role's list and default where its own are empty.
 */
export function roleRoutes(cfg, roleName) {
  const role = getRole(roleName);
  const donor = role.modelsFrom ? getRole(role.modelsFrom) : null;
  const v = cfg.view;
  const models = parseModels(text(v['NINEROUTER_MODEL_' + role.name]) || (donor ? text(v['NINEROUTER_MODEL_' + donor.name]) : '') ||
    text(v.NINEROUTER_MODEL_PRIMARY) || role.defaultModel || donor?.defaultModel);
  return cfg.nineRouter?.keys.length && models.length ? [{ provider: cfg.nineRouter, models }] : [];
}

/** Per-request timeout of a role: AI_TIMEOUT_MS_<ROLE>, AI_TIMEOUT_MS, the role default, then the global default. */
export function roleTimeoutMs(cfg, roleName) {
  const role = getRole(roleName);
  return positiveInt(cfg.view, 'AI_TIMEOUT_MS_' + role.name, null, () => {}, 1000) ?? cfg.timeoutMs ?? role.timeoutMs ?? AI_DEFAULTS.timeoutMs;
}

/** AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>, else the role's paidCap; 0 = no cap (null). */
export function rolePaidCap(cfg, roleName) {
  const role = getRole(roleName);
  const value = positiveInt(cfg.view, 'AI_PAID_DAILY_OUTPUT_TOKENS_' + role.name, role.paidCap ?? 0, () => {}, 0);
  return value > 0 ? value : null;
}

const REASONING_LEVELS = ['off', 'low', 'medium', 'high'];

/** AI_REASONING_<ROLE>, AI_REASONING, then the role's reasoning; null = leave it to the caller. Throws on an unknown level. */
export function roleReasoning(cfg, roleName) {
  const role = getRole(roleName);
  const raw = text(cfg.view['AI_REASONING_' + role.name]) || text(cfg.view.AI_REASONING) || text(role.reasoning);
  if (!raw) return null;
  const level = raw.toLowerCase();
  if (!REASONING_LEVELS.includes(level)) throw new AiConfigError('AI_REASONING must be one of ' + REASONING_LEVELS.join('|'));
  return level;
}
