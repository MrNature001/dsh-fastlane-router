import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { classifyTask, scoreDifficulty, bumpDifficulty, detectPinnedRole, ROLE_LABELS } from './classifier.js';
import { FeedbackStore, guidanceFor, parseFeedbackCommand, FEEDBACK_TAGS, DEFAULT_FEEDBACK_SETTINGS } from './feedback.js';

export const name = 'dsh-fastlane-router';
export const inject = ['llm', 'commands'];
export const VERSION = '1.0.2';
export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DIFFICULTIES = ['normal', 'hard', 'extreme'];
const TIERS = ['fast', 'backup', 'premium'];
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTROL_KEY = Symbol.for('dsh-fastlane-router.control');

export { classifyTask, scoreDifficulty, bumpDifficulty, detectPinnedRole };
export const PASSTHROUGH_FAILURE_CODES = new Set([
  'ABORTED', 'CANCELLED', 'CANCELED', 'ABORTED_BEFORE_DISPATCH',
  'IMAGE_OFFLOAD_REQUIRED', 'CONTEXT_WINDOW_EXCEEDED',
  'CONTENT_REFUSED', 'INVALID_REPLAY_STATE', 'MODEL_SWITCH_COMPACTION_FAILED',
]);
export const COOLDOWN_FAILURE_CODES = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'AUTH', 'INVALID_CREDENTIAL',
  'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_SIGN_IN_REQUIRED',
  'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'PI_AI_ERROR',
  'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL', 'UNSUPPORTED_REASONING_EFFORT', 'INVALID_MODEL_REASONING',
]);

export function clampEffort(desired, effortIds) {
  if (desired === undefined || desired === null) return { effort: undefined, adjusted: false, note: 'unset' };
  if (effortIds === undefined || effortIds === null) return { effort: desired, adjusted: false, note: 'capability-unverified' };
  const available = effortIds.map(String).filter(id => EFFORT_ORDER.includes(id));
  if (available.length === 0) return { effort: undefined, adjusted: true, note: 'model-declares-no-reasoning-effort' };
  if (available.includes(desired)) return { effort: desired, adjusted: false, note: 'exact' };
  const wanted = EFFORT_ORDER.indexOf(desired);
  const lower = available.filter(id => EFFORT_ORDER.indexOf(id) <= wanted).sort((a, b) => EFFORT_ORDER.indexOf(b) - EFFORT_ORDER.indexOf(a));
  const chosen = lower[0] ?? [...available].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[0];
  return { effort: chosen, adjusted: true, note: `requested ${desired} unsupported; clamped to ${chosen}` };
}

function requireString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`dsh-fastlane-router: ${where} must be a non-empty string`);
  return value.trim();
}
function boundedInt(value, fallback, min, max, where) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`dsh-fastlane-router: ${where} must be an integer in [${min}, ${max}]`);
  return value;
}
function targetOf(value, where, { premium = false, accountProvider, nullable = false } = {}) {
  if (value === null) {
    if (premium || nullable) return null;
    throw new Error(`dsh-fastlane-router: ${where} must be a target`);
  }
  if (!value || typeof value !== 'object') throw new Error(`dsh-fastlane-router: ${where} must be an object`);
  const provider = requireString(value.provider, `${where}.provider`);
  const model = requireString(value.model, `${where}.model`);
  if (premium && provider === accountProvider) throw new Error(`dsh-fastlane-router: ${where} must be a non-account premium target`);
  return { provider, model, label: typeof value.label === 'string' ? value.label : model };
}
function validateRole(raw, where, accountProvider, maxPremiumEffort) {
  if (!raw || typeof raw !== 'object') throw new Error(`dsh-fastlane-router: ${where} must be an object`);
  const primary = targetOf(raw.primary, `${where}.primary`, { accountProvider });
  const backup = targetOf(raw.backup ?? null, `${where}.backup`, { accountProvider, nullable: true });
  if (primary.provider !== accountProvider || (backup !== null && backup.provider !== accountProvider)) throw new Error(`dsh-fastlane-router: ${where} primary/backup must stay on the account DeepSeek provider`);
  const premium = targetOf(raw.premium ?? null, `${where}.premium`, { premium: true, accountProvider });
  const labels = raw.label ? requireString(raw.label, `${where}.label`) : where;
  const effort = {};
  for (const tier of TIERS) {
    if ((tier === 'premium' && premium === null) || (tier === 'backup' && backup === null)) { effort[tier] = null; continue; }
    const matrix = raw.effort?.[tier];
    if (!matrix || typeof matrix !== 'object') throw new Error(`dsh-fastlane-router: ${where}.effort.${tier} required`);
    effort[tier] = {};
    for (const level of DIFFICULTIES) {
      const id = matrix[level] ?? matrix.normal;
      if (!EFFORT_ORDER.includes(id)) throw new Error(`dsh-fastlane-router: ${where}.effort.${tier}.${level} invalid`);
      if (tier === 'premium' && EFFORT_ORDER.indexOf(id) > EFFORT_ORDER.indexOf(maxPremiumEffort)) throw new Error(`dsh-fastlane-router: ${where} premium effort ${id} exceeds ${maxPremiumEffort}`);
      effort[tier][level] = id;
    }
  }
  const premiumAt = Array.isArray(raw.premiumAt) ? raw.premiumAt.filter(x => DIFFICULTIES.includes(x)) : [];
  const premiumOnlyModes = Array.isArray(raw.premiumOnlyModes) ? raw.premiumOnlyModes.map(String) : null;
  return { label: labels, primary, backup, premium, effort, premiumAt, allowPremiumOnToolError: raw.allowPremiumOnToolError === true, premiumOnlyModes };
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-fastlane-router: config must be an object');
  if (raw.schemaVersion !== 2) throw new Error('dsh-fastlane-router: schemaVersion must be 2');
  if (typeof raw.enabled !== 'boolean') throw new Error('dsh-fastlane-router: enabled must be boolean');
  const r = raw.routing ?? {};
  if (typeof r !== 'object' || Array.isArray(r)) throw new Error('dsh-fastlane-router: routing must be an object');
  const accountProvider = requireString(r.accountProvider, 'routing.accountProvider');
  const maxPremiumEffort = raw.effortPolicy?.maxPremiumEffort ?? 'high';
  if (!['low', 'medium', 'high'].includes(maxPremiumEffort)) throw new Error('effortPolicy.maxPremiumEffort must be low, medium or high');
  if ((raw.effortPolicy?.forbidPremiumDefault ?? []).some(x => x !== 'xhigh' && x !== 'max') || !['xhigh', 'max'].every(x => (raw.effortPolicy?.forbidPremiumDefault ?? []).includes(x))) throw new Error('effortPolicy.forbidPremiumDefault must include xhigh and max');
  const maxFastEffort = raw.effortPolicy?.maxFastEffort ?? 'high';
  if (!['medium', 'high', 'max'].includes(maxFastEffort)) throw new Error('effortPolicy.maxFastEffort must be medium, high or max');
  if (!raw.roles || typeof raw.roles !== 'object' || Array.isArray(raw.roles) || Object.keys(raw.roles).length === 0) throw new Error('dsh-fastlane-router: roles must be non-empty');
  const roles = {};
  for (const [id, role] of Object.entries(raw.roles)) roles[id] = validateRole(role, `roles.${id}`, accountProvider, maxPremiumEffort);
  const ordinary = validateRole(raw.ordinary, 'ordinary', accountProvider, maxPremiumEffort);
  if (ordinary.premium !== null) throw new Error('ordinary must not define a premium-first target');
  const defaultRole = requireString(raw.defaultRole, 'defaultRole');
  if (defaultRole !== 'simple_default' && !roles[defaultRole]) throw new Error('defaultRole unknown');
  const policy = raw.effortPolicy;
  const routing = Object.freeze({
    accountProvider, maxPremiumEffort, maxFastEffort,
    minRoleScore: boundedInt(r.minRoleScore, 3, 1, 20, 'routing.minRoleScore'),
    autoRetry: r.autoRetry === undefined ? true : r.autoRetry,
    escalateOnToolError: r.escalateOnToolError === undefined ? true : r.escalateOnToolError,
    maxRecoveriesPerTask: boundedInt(r.maxRecoveriesPerTask, 6, 0, 20, 'routing.maxRecoveriesPerTask'),
    sameModelFailureThreshold: boundedInt(r.sameModelFailureThreshold, 2, 1, 20, 'routing.sameModelFailureThreshold'),
    failureWindowMinutes: boundedInt(r.failureWindowMinutes, 30, 1, 1440, 'routing.failureWindowMinutes'),
    cooldownMinutes: boundedInt(r.cooldownMinutes, 30, 1, 1440, 'routing.cooldownMinutes'),
    retryDelayMs: boundedInt(r.retryDelayMs, 60, 0, 5000, 'routing.retryDelayMs'),
    idlePollMs: boundedInt(r.idlePollMs, 25, 1, 1000, 'routing.idlePollMs'),
    maxIdlePolls: boundedInt(r.maxIdlePolls, 400, 1, 10000, 'routing.maxIdlePolls'),
    decisionLogMaxBytes: boundedInt(r.decisionLogMaxBytes, 2097152, 4096, 1073741824, 'routing.decisionLogMaxBytes'),
    premiumFirstProgressMs: boundedInt(r.premiumFirstProgressMs, 12000, 10, 600000, 'routing.premiumFirstProgressMs'),
    premiumIdleMs: boundedInt(r.premiumIdleMs, 15000, 10, 600000, 'routing.premiumIdleMs'),
    premiumTotalMs: boundedInt(r.premiumTotalMs, 60000, 20, 1800000, 'routing.premiumTotalMs'),
    premiumMaxToolSteps: boundedInt(r.premiumMaxToolSteps, 12, 1, 200, 'routing.premiumMaxToolSteps'),
    premiumFailStreakToCool: boundedInt(r.premiumFailStreakToCool, 2, 1, 20, 'routing.premiumFailStreakToCool'),
    gui: Object.freeze({
      baseMaxSteps: boundedInt(r.gui?.baseMaxSteps, 24, 1, 500, 'routing.gui.baseMaxSteps'),
      slowReduction: boundedInt(r.gui?.slowReduction, 8, 1, 100, 'routing.gui.slowReduction'),
      minMaxSteps: boundedInt(r.gui?.minMaxSteps, 6, 1, 100, 'routing.gui.minMaxSteps'),
      stepsFeedbackMaxSteps: boundedInt(r.gui?.stepsFeedbackMaxSteps, 12, 1, 500, 'routing.gui.stepsFeedbackMaxSteps'),
      persistentStepsMaxSteps: boundedInt(r.gui?.persistentStepsMaxSteps, 8, 1, 500, 'routing.gui.persistentStepsMaxSteps'),
    }),
  });
  if (typeof routing.autoRetry !== 'boolean' || typeof routing.escalateOnToolError !== 'boolean') throw new Error('routing flags must be boolean');
  if (routing.gui.persistentStepsMaxSteps > routing.gui.stepsFeedbackMaxSteps || routing.gui.minMaxSteps > routing.gui.baseMaxSteps) throw new Error('routing.gui limits inconsistent');
  for (const [id, role] of Object.entries(roles)) {
    for (const t of ['primary', 'backup']) if (role[t] !== null && role[t].provider !== routing.accountProvider) throw new Error(`${id}.${t} provider invalid`);
    if (role.premium && role.premium.provider === routing.accountProvider) throw new Error(`${id}.premium must be non-account`);
  }
  const feedbackRaw = raw.feedback ?? {};
  const feedback = Object.freeze({
    directory: requireString(feedbackRaw.directory ?? '../auto-router-feedback', 'feedback.directory'),
    compactEvery: boundedInt(feedbackRaw.compactEvery, DEFAULT_FEEDBACK_SETTINGS.compactEvery, 1, 10000, 'feedback.compactEvery'),
    repeatThreshold: boundedInt(feedbackRaw.repeatThreshold, 2, 1, 10, 'feedback.repeatThreshold'),
    streakMaxAgeDays: boundedInt(feedbackRaw.streakMaxAgeDays, 14, 1, 365, 'feedback.streakMaxAgeDays'),
    stepsOneShotMax: boundedInt(feedbackRaw.stepsOneShotMax, 12, 1, 500, 'feedback.stepsOneShotMax'),
    stepsPersistentMax: boundedInt(feedbackRaw.stepsPersistentMax, 8, 1, 500, 'feedback.stepsPersistentMax'),
  });
  return { schemaVersion: 2, enabled: raw.enabled, defaultRole, effortPolicy: { ...policy }, ordinary, roles: Object.freeze(roles), routing, feedback };
}

function requireRole(cfg, roleName) {
  if (roleName === 'simple_default') return cfg.ordinary;
  const role = cfg.roles[roleName];
  if (!role) throw new Error(`unknown role ${roleName}`);
  return role;
}

export async function apply(ctx, pluginConfig = {}) {
  const opts = pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {};
  const configPath = typeof opts.configPath === 'string' ? opts.configPath : path.join(PACKAGE_DIR, 'router.config.json');
  const stateDir = typeof opts.stateDir === 'string' ? opts.stateDir : path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'dsh-fastlane-router');
  const logFile = path.join(stateDir, 'decisions.jsonl');
  const llm = ctx.get('llm') ?? ctx.llm;
  let disposed = false;
  let enabledByRow = opts.enabled !== false;
  let currentConfig;
  let lastRaw;
  let feedbackStore;
  const capabilities = new Map();
  const probing = new Map();
  const states = new Map();
  const timers = new Set();
  const failures = new Map();
  const failureTimes = new Map();

  const routeKey = route => `${route.provider}/${route.model}`;
  const cooling = key => (failures.get(key)?.until ?? 0) > Date.now();
  function recordFailure(key, time) {
    const previous = failureTimes.get(key);
    const times = (Array.isArray(previous) ? previous : []).filter(t => time - t < currentConfig.routing.failureWindowMinutes * 60000);
    times.push(time);
    const threshold = currentConfig.routing.sameModelFailureThreshold;
    if (times.length >= threshold) {
      failureTimes.delete(key);
      failures.set(key, { until: time + currentConfig.routing.cooldownMinutes * 60000, strikes: times.length });
    } else failureTimes.set(key, times);
  }
  function resetHealth(key) { failureTimes.delete(key); failures.delete(key); }

  function appendLog(event, data = {}) {
    const entry = { ts: new Date().toISOString(), event, ...data };
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const max = currentConfig?.routing.decisionLogMaxBytes ?? 2097152;
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > max) {
        const old = logFile + '.1';
        try { fs.rmSync(old, { force: true }); } catch {}
        fs.renameSync(logFile, old);
      }
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch (error) { try { ctx.logger?.warn?.(`dsh-fastlane-router: log append failed ${error?.message || error}`); } catch {} }
  }

  // ---- live capability probing (never cache a missing provider as ready) ----
  async function probeCapability(target) {
    let registered = false;
    try { registered = llm.listProviders().some(entry => entry.id === target.provider); } catch {}
    if (!registered) return null;
    try {
      const info = await llm.resolveModelInfo(target.provider, target.model);
      return { registered: true, known: true, efforts: (info?.reasoning?.efforts ?? []).map(e => String(e.id ?? e)) };
    } catch (error) { return { registered: true, known: false, efforts: [], error: String(error?.message || error).slice(0, 200) }; }
  }
  function ensureCapability(target, options = {}) {
    const key = `${target.provider}\u0000${target.model}`;
    if (!options.force && capabilities.has(key)) return Promise.resolve(capabilities.get(key));
    if (probing.has(key)) return probing.get(key);
    const pending = probeCapability(target).then(cap => {
      probing.delete(key);
      if (disposed) return cap ?? { registered: false, known: true, efforts: [] };
      if (cap === null) capabilities.delete(key); else capabilities.set(key, cap);
      return cap ?? { registered: false, known: true, efforts: [] };
    }, error => { probing.delete(key); return { registered: true, known: false, efforts: [], error: String(error?.message || error) }; });
    probing.set(key, pending);
    return pending;
  }
  function uniqueTargets(config) {
    const map = new Map();
    for (const role of [config.ordinary, ...Object.values(config.roles)]) for (const t of ['primary', 'backup', 'premium']) {
      const target = t === 'fast' ? role.primary : role[t];
      if (target) map.set(`${target.provider}\u0000${target.model}`, target);
    }
    return [...map.values()];
  }
  async function refreshCapabilities(config, options = {}) {
    if (options.reset === true) capabilities.clear();
    await Promise.all(uniqueTargets(config).map(t => ensureCapability(t, options)));
  }
  async function ensureWarm(attempt = 0) {
    if (disposed) return;
    await refreshCapabilities(currentConfig, { force: true });
    if (disposed) return;
    const missing = uniqueTargets(currentConfig).some(t => { const c = capabilities.get(`${t.provider}\u0000${t.model}`); return !(c?.registered === true && c?.known === true); });
    if (!missing || attempt >= 19) return;
    const timer = setTimeout(() => { timers.delete(timer); void ensureWarm(attempt + 1); }, 150);
    timers.add(timer);
  }

  function reloadConfig(initial = false) {
    let raw;
    try { raw = fs.readFileSync(configPath, 'utf8'); } catch (error) { throw new Error(`dsh-fastlane-router: cannot read ${configPath}: ${error.message}`); }
    if (!initial && raw === lastRaw && currentConfig) return currentConfig;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`invalid JSON in ${configPath}: ${error.message}`); }
    const next = validateConfig(parsed);
    lastRaw = raw; const previous = currentConfig; currentConfig = next;
    if (previous) { appendLog('config_reloaded', { enabled: next.enabled, roles: Object.keys(next.roles) }); void refreshCapabilities(next, { force: true, reset: true }); }
    return next;
  }
  function configForTurn() {
    try { return reloadConfig(false); } catch (error) { appendLog('config_rejected', { error: String(error?.message || error).slice(0, 300) }); return currentConfig; }
  }

  // ---- capability-aware effort planning and routing ----
  function effortPlan(roleDef, tier, difficulty, effortDelta, provider) {
    const base = roleDef.effort[tier]?.[difficulty] ?? roleDef.effort[tier]?.normal;
    if (base === undefined) return null;
    const cap = capabilities.get(`${provider.provider}\u0000${provider.model}`);
    let supported;
    if (cap?.registered && cap?.known && Array.isArray(cap.efforts)) supported = [...cap.efforts];
    else if (cap?.registered && cap?.known) supported = [];
    else supported = provider.provider === currentConfig.routing.accountProvider ? ['off', 'low', 'high', 'max'] : ['low', 'medium', 'high'];
    supported = supported.filter(id => EFFORT_ORDER.includes(id)).sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    const capName = currentConfig.routing.accountProvider === provider.provider ? currentConfig.routing.maxFastEffort : currentConfig.routing.maxPremiumEffort;
    supported = supported.filter(id => EFFORT_ORDER.indexOf(id) <= EFFORT_ORDER.indexOf(capName));
    if (supported.length === 0) return { effortDesired: base, effortApplied: null, effortAdjusted: true, effortNote: 'model-declares-no-reasoning-effort' };
    let idx = supported.indexOf(base);
    if (idx < 0) {
      const lower = supported.filter(id => EFFORT_ORDER.indexOf(id) <= EFFORT_ORDER.indexOf(base));
      idx = lower.length ? supported.indexOf(lower.at(-1)) : 0;
    }
    idx = Math.max(0, Math.min(supported.length - 1, idx + (effortDelta || 0)));
    const applied = supported[idx];
    return { effortDesired: base, effortApplied: applied, effortAdjusted: applied !== base, effortNote: applied === base ? 'exact' : `capability-aware ${base}→${applied}` };
  }

  function buildRoute(roleName, tier, difficulty, guidance) {
    const roleDef = requireRole(currentConfig, roleName);
    const target = tier === 'fast' ? roleDef.primary : roleDef[tier];
    if (!target) return null;
    let registered = false;
    try { registered = llm.listProviders().some(entry => entry.id === target.provider); } catch {}
    if (!registered) return null;
    let cap = capabilities.get(`${target.provider}\u0000${target.model}`);
    if (!cap) void ensureCapability(target);
    if (cap && (cap.registered === false || cap.known === false)) return null;
    const plan = effortPlan(roleDef, tier, difficulty, guidance?.effortDelta || 0, target);
    if (!plan) return null;
    return { role: roleName, tier, provider: target.provider, model: target.model, label: target.label, ...plan, key: `${target.provider}/${target.model}` };
  }
  function routeSummary(route) {
    if (!route) return null;
    return { role: route.role, tier: route.tier, provider: route.provider, model: route.model, label: route.label, effortDesired: route.effortDesired, effortApplied: route.effortApplied, effortAdjusted: route.effortAdjusted, effortNote: route.effortNote };
  }
  function selectionOf(route) { return { provider: route.provider, model: route.model, ...(route.effortApplied === null || route.effortApplied === undefined ? {} : { reasoningEffort: route.effortApplied }) }; }
  function guidanceSummary(g) {
    return { preferFastOnce: g?.preferFastOnce === true, verifyOnce: g?.verifyOnce === true, economy: g?.economy === true, qualityBoost: g?.qualityBoost === true, planFirst: g?.planFirst === true, lowSteps: g?.lowSteps === true, effortDelta: g?.effortDelta || 0, maxStepsOneShot: g?.maxStepsOneShot ?? null, appliedFeedbackIds: g?.appliedIds || [] };
  }
  function premiumWanted(roleName, roleDef, classification, guidance) {
    if (!roleDef.premium) return false;
    if (roleName === 'gui_automation' && classification.guiMode !== 'planning_analysis') return false;
    if (roleDef.premiumOnlyModes && !roleDef.premiumOnlyModes.includes(classification.guiMode)) return false;
    if (guidance.preferFastOnce) return false;
    const finalReview = classification.finalReview === true;
    if (guidance.economy && !finalReview) return false;
    if (finalReview || guidance.verifyOnce || guidance.qualityBoost) return true;
    return roleDef.premiumAt.includes(classification.difficulty);
  }
  function premiumAllowedForRescue(roleName, roleDef, state) {
    if (!roleDef.premium) return false;
    if (roleName === 'gui_automation' && state.guiMode !== 'planning_analysis') return false;
    if (roleDef.premiumOnlyModes && !roleDef.premiumOnlyModes.includes(state.guiMode)) return false;
    return true;
  }
  function planInitial(roleName, classification, guidance) {
    const roleDef = requireRole(currentConfig, roleName);
    const wantPremium = premiumWanted(roleName, roleDef, classification, guidance);
    const order = wantPremium ? ['premium', 'fast', 'backup'] : ['fast', 'backup', ...(premiumAllowedForRescue(roleName, roleDef, { guiMode: classification.guiMode }) ? ['premium'] : [])];
    for (const tier of order) {
      if (tier === 'premium' && !wantPremium && guidance.preferFastOnce) continue;
      const route = buildRoute(roleName, tier, classification.difficulty, guidance);
      if (route && !cooling(route.key)) return { route, wantPremium, order };
    }
    return { route: null, wantPremium, order };
  }

  // ---- per-task metrics for /fb ----
  function emptyMetrics() { return { startedAt: Date.now(), lastActivityAt: Date.now(), endedAt: null, requests: 0, steps: 0, toolCalls: 0, toolResults: 0, toolErrors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, builtInRetries: 0, turns: 0, lastEnd: null, lastRequest: null }; }
  function snapshotMetrics(state) {
    const m = state.metrics;
    const end = m.endedAt ?? Date.now();
    return { metricsAvailable: m.requests > 0, estimated: false, elapsedMs: Math.max(0, end - m.startedAt), ...m, routesUsed: state.routeTrail.map(r => ({ provider: r.provider, modelId: r.model, effort: r.effortApplied, tier: r.tier, role: r.role })), recoveries: state.attempts };
  }

  // ---- premium watchdog: no infinite wait for a slow non-DeepSeek model ----
  function clearWatch(state) {
    if (state.watchTimer) { clearTimeout(state.watchTimer); timers.delete(state.watchTimer); state.watchTimer = null; }
    state.watch = null;
  }
  function armWatch(agent, state, route) {
    clearWatch(state);
    if (!route || route.tier !== 'premium' || route.provider === currentConfig.routing.accountProvider) return;
    state.watch = { key: route.key, route, startedAt: null, chunks: 0 };
  }
  function setWatchTimer(agent, state, expected, ms, kind) {
    if (state.watchTimer) { clearTimeout(state.watchTimer); timers.delete(state.watchTimer); }
    const timer = setTimeout(() => { timers.delete(timer); state.watchTimer = null; onPremiumTimeout(agent, state, expected, kind); }, Math.max(1, ms));
    state.watchTimer = timer; timers.add(timer);
  }
  function onAssistantStream(payload) {
    const agent = payload?.agent; const frame = payload?.frame;
    if (!agent || !frame || disposed) return;
    const state = states.get(agent.id);
    if (!state?.route || state.route.tier !== 'premium' || state.pinned || state.pendingRetry || (state.triedKeys.has(state.route.key) && !state.watch)) return;
    if (!state.watch) armWatch(agent, state, state.route);
    const w = state.watch;
    if (!w || w.key !== state.route.key) return;
    const r = currentConfig.routing;
    if (frame.type === 'start') { w.startedAt = Date.now(); w.chunks = 0; setWatchTimer(agent, state, state.route, r.premiumFirstProgressMs, 'first-progress'); }
    else if (frame.type === 'chunk') {
      w.chunks += 1; w.startedAt ??= Date.now();
      const elapsed = Date.now() - w.startedAt;
      const remaining = r.premiumTotalMs - elapsed;
      if (remaining <= 0) onPremiumTimeout(agent, state, state.route, 'total');
      else setWatchTimer(agent, state, state.route, Math.min(r.premiumIdleMs, remaining), remaining <= r.premiumIdleMs ? 'total' : 'idle');
    } else if (frame.type === 'end') { if (state.watchTimer) { clearTimeout(state.watchTimer); timers.delete(state.watchTimer); state.watchTimer = null; } }
  }
  function onPremiumTimeout(agent, state, expected, kind) {
    if (disposed || states.get(agent.id) !== state || state.route !== expected || state.pendingRetry) return;
    clearWatch(state);
    const code = kind === 'first-progress' ? 'ROUTER_PREMIUM_FIRST_PROGRESS_TIMEOUT' : kind === 'total' ? 'ROUTER_PREMIUM_TOTAL_TIMEOUT' : 'ROUTER_PREMIUM_STALLED';
    appendLog('premium_timeout', { agentId: agent.id, generation: state.generation, provider: expected.provider, model: expected.model, tier: expected.tier, code, kind });
    recordFailure(expected.key, Date.now());
    const outcome = recover(agent, state, { reason: 'premium_slow', code });
    if (outcome?.ok) {
      appendLog('premium_fast_fallback', { agentId: agent.id, generation: state.generation, code, from: routeSummary(outcome.previous), to: routeSummary(outcome.route) });
      scheduleAutoRetry(agent, state, outcome, { code });
    }
    // Always stop a stalled/looping premium attempt, even when no recovery route remains.
    try { agent.cancel({ kind: 'hook', reason: `自动路由：高级模型 ${expected.model} 触发${kind === 'first-progress' ? '首进度' : kind === 'idle' ? '空闲' : '总时长'}看门狗，立即回退 DeepSeek。` }); }
    catch (error) { appendLog('premium_timeout_cancel_failed', { agentId: agent.id, error: String(error?.message || error) }); }
  }

  // ---- recovery graph: premium errors always go back to DeepSeek ----
  function nextTierRoute(state, reason) {
    const roleDef = requireRole(currentConfig, state.taskType);
    let order;
    const cur = state.currentTier;
    // DeepSeek Flash is the only automatic DeepSeek destination. A slow,
    // stalled or failing expert returns to Flash, never to V4-Pro.
    if (cur === 'premium' || reason === 'premium_error' || reason === 'premium_slow' || reason === 'premium_tool_error') order = ['fast'];
    else if (reason === 'tool_error') {
      order = [];
      if (cur === 'fast' && roleDef.allowPremiumOnToolError && premiumAllowedForRescue(state.taskType, roleDef, state)) order.push('premium');
      order.push('backup');
      if (cur === 'backup' && premiumAllowedForRescue(state.taskType, roleDef, state)) order.push('premium');
    } else {
      if (cur === 'fast') order = ['backup', 'premium'];
      else if (cur === 'backup') order = ['premium'];
      else order = ['fast'];
    }
    for (const tier of order) {
      if (tier === 'premium' && !premiumAllowedForRescue(state.taskType, roleDef, state)) continue;
      const route = buildRoute(state.taskType, tier, state.difficulty, state.preference);
      if (!route) continue;
      // Returning to Flash after an expert was too slow/tool-errored is a
      // deliberate rollback; Flash may already be in triedKeys only because it
      // handed the same task to the expert. It is still blocked if Flash itself
      // had a provider/model failure or is cooling.
      const rollbackToFast = tier === 'fast' && cur === 'premium';
      if ((!rollbackToFast && state.triedKeys.has(route.key)) || cooling(route.key) || state.failedModels.has(route.key)) continue;
      return route;
    }
    return null;
  }
  function recover(agent, state, options) {
    const cfg = currentConfig;
    if (state.pinned) return null;
    if (state.attempts >= cfg.routing.maxRecoveriesPerTask) {
      appendLog('recovery_exhausted', { agentId: agent.id, attempts: state.attempts, reason: options.reason, failureCode: options.code ?? null });
      return null;
    }
    const targetDifficulty = options.reason === 'tool_error' ? bumpDifficulty(state.difficulty) : state.difficulty;
    const route = nextTierRoute(state, options.reason);
    if (!route) { appendLog('recovery_unavailable', { agentId: agent.id, fromTier: state.currentTier, fromRole: state.taskType, reason: options.reason, failureCode: options.code ?? null }); return null; }
    const previous = state.route;
    try { agent.model.select(selectionOf(route)); }
    catch (error) { appendLog('selection_failed', { agentId: agent.id, route: routeSummary(route), error: String(String(error?.message || error)).slice(0, 240) }); return { ok: false, previous, route }; }
    state.route = route; state.currentTier = route.tier; state.currentRole = route.role; state.attempts += 1; state.difficulty = targetDifficulty; state.triedKeys.add(route.key);
    if (route.tier === 'premium') state.premiumToolResults = 0;
    state.routeTrail.push({ ...routeSummary(route), at: new Date().toISOString(), reason: options.reason, code: options.code ?? null });
    const eventName = options.reason === 'tool_error' ? 'tool_error_escalated' : options.reason === 'premium_tool_error' ? 'premium_tool_error_to_fast' : options.reason === 'premium_slow' ? 'premium_slow_to_fast' : options.reason === 'premium_error' ? 'premium_error_to_fast' : 'model_failure_failover';
    const history = { at: new Date().toISOString(), event: eventName, ...routeSummary(route), from: routeSummary(previous), reason: options.reason, failureCode: options.code ?? null, difficulty: state.difficulty, attempt: state.attempts };
    state.history.push(history); if (state.history.length > 60) state.history.shift();
    appendLog('route_changed', { agentId: agent.id, generation: state.generation, ...history });
    armWatch(agent, state, route);
    return { ok: true, previous, route };
  }

  // ---- task intake: feedback read, slot/difficulty classification, pinned @ds ----
  function sessionDeclaresPin(agent) {
    try {
      const events = typeof agent.session?.ownEvents === 'function' ? agent.session.ownEvents() : [];
      for (const event of events) if (event?.type === 'user/message' && event.data?.source?.kind === 'user' && detectPinnedRole(textOfContent(event.data.content))) return true;
    } catch {}
    return false;
  }
  function textOfContent(content) { return Array.isArray(content) ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''; }
  function hasImageContent(content) { return Array.isArray(content) && content.some(b => b?.type === 'image'); }

  function resolveStepBudget(state) {
    if (state.pinned) return null;
    if (state.taskType !== 'gui_automation') return state.preference.maxStepsOneShot ?? (state.preference.planFirst && state.preference.lowSteps ? currentConfig.feedback.stepsPersistentMax : null);
    const g = currentConfig.routing.gui;
    let max = g.baseMaxSteps;
    if (state.preference.preferFastOnce || state.preference.economy || state.preference.lowSteps) max = Math.max(g.minMaxSteps, max - g.slowReduction);
    if (state.preference.maxStepsOneShot !== null) max = Math.min(max, state.preference.maxStepsOneShot);
    if (state.preference.lowSteps && state.preference.planFirst) max = Math.min(max, g.persistentStepsMaxSteps);
    return Math.min(max, g.stepsFeedbackMaxSteps < g.baseMaxSteps && state.preference.maxStepsOneShot !== null ? g.stepsFeedbackMaxSteps : max);
  }

  function selectInitial(agent, message) {
    const cfg = configForTurn();
    if (!cfg || !enabledByRow || !cfg.enabled) return;
    if (message?.source?.kind !== 'user') return;
    const content = message.content; const text = textOfContent(content); const hasImage = hasImageContent(content);
    const old = states.get(agent.id);
    if (old) { if (old.timer) { clearTimeout(old.timer); timers.delete(old.timer); } clearWatch(old); old.pendingRetry = false; }
    const pinned = old?.pinned === true || !!detectPinnedRole(text) || sessionDeclaresPin(agent);
    const classification = classifyTask(text, { hasImage, minRoleScore: cfg.routing.minRoleScore });
    let guidance = guidanceFor({ slots: {} }, classification.role);
    let appliedIds = [];
    try {
      const began = feedbackStore.beginTask({ taskType: classification.role, agentId: agent.id, generation: (old?.generation ?? 0) + 1, pinned });
      guidance = { ...began.guidance, appliedIds: began.applied };
      appliedIds = began.applied;
    } catch (error) { appendLog('feedback_read_failed', { agentId: agent.id, error: String(error?.message || error).slice(0, 240) }); }
    const state = {
      pinned, id: agent.id, generation: (old?.generation ?? 0) + 1, taskType: classification.role, taskLabel: ROLE_LABELS[classification.role] || classification.role,
      difficulty: classification.difficulty, initialDifficulty: classification.difficulty, guiMode: classification.guiMode, finalReview: classification.finalReview, classification,
      preference: guidance, appliedFeedbackIds: appliedIds, currentRole: classification.role, currentTier: 'fast', initialTier: null, route: null,
      failedModels: new Set(), triedKeys: new Set(), routeTrail: [], attempts: 0, pendingRetry: false, timer: null, lastToolEscalationKey: null, history: [],
      metrics: emptyMetrics(), watch: null, watchTimer: null, maxSteps: null,
      premiumToolResults: 0,
    };
    states.set(agent.id, state);

    if (pinned) {
      const roleDef = cfg.ordinary;
      let current; try { current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined; } catch {}
      const accountModels = [roleDef.primary];
      const already = current?.provider === cfg.routing.accountProvider && accountModels.some(t => t.model === current.model);
      const target = already ? current : roleDef.primary;
      let route = already
        ? { role: 'ordinary', tier: 'fast', provider: current.provider, model: current.model, label: target.label || current.model, effortDesired: current.reasoningEffort ?? null, effortApplied: current.reasoningEffort ?? null, effortAdjusted: false, effortNote: 'pinned-preserve-existing', key: `${current.provider}/${current.model}` }
        : buildRoute('simple_default', 'fast', 'normal', { effortDelta: 0 });
      if (!route) route = { role: 'ordinary', tier: 'fast', provider: roleDef.primary.provider, model: roleDef.primary.model, label: roleDef.primary.label, effortDesired: roleDef.effort.fast.normal, effortApplied: roleDef.effort.fast.normal, effortAdjusted: false, effortNote: 'pinned-unverified', key: `${roleDef.primary.provider}/${roleDef.primary.model}` };
      let selectionPerformed = false;
      if (!already) {
        if (roleDef.effort.fast.normal === 'medium' && route.effortApplied === 'low') { route.effortDesired = 'medium'; route.effortApplied = 'low'; route.effortNote = 'pinned-unverified'; }
        try { agent.model.select(selectionOf(route)); selectionPerformed = true; } catch (error) { appendLog('selection_failed', { agentId: agent.id, route: routeSummary(route), error: String(error?.message || error) }); return; }
      }
      state.route = route; state.currentTier = route.tier; state.currentRole = 'ordinary'; state.initialTier = 'fast'; state.triedKeys.add(route.key);
      state.routeTrail.push({ ...routeSummary(route), at: new Date().toISOString(), reason: 'explicit-account-pin', code: null });
      state.history.push({ at: new Date().toISOString(), event: 'initial_route', ...routeSummary(route), difficulty: state.difficulty, pinned: true });
      appendLog('route_selected', { agentId: agent.id, generation: state.generation, initialRole: classification.role, role: 'ordinary', taskType: classification.role, difficulty: state.difficulty, reason: 'explicit-account', pinned: true, selectionPerformed, selection: selectionOf(route), appliedFeedbackIds: [] });
      return;
    }

    const plan = planInitial(classification.role, classification, guidance);
    const route = plan.route;
    state.maxSteps = resolveStepBudget(state);
    if (!route) { state.currentRole = classification.role; appendLog('no_usable_route', { agentId: agent.id, generation: state.generation, initialRole: classification.role, order: plan.order }); return; }
    try { agent.model.select(selectionOf(route)); } catch (error) { appendLog('selection_failed', { agentId: agent.id, generation: state.generation, route: routeSummary(route), error: String(error?.message || error) }); return; }
    state.route = route; state.currentTier = route.tier; state.currentRole = route.role; state.initialTier = route.tier; state.triedKeys.add(route.key);
    state.routeTrail.push({ ...routeSummary(route), at: new Date().toISOString(), reason: route.tier === 'premium' ? 'premium-selected' : 'fast-path', code: null });
    state.history.push({ at: new Date().toISOString(), event: 'initial_route', ...routeSummary(route), difficulty: state.difficulty, pinned: false });
    appendLog('route_selected', {
      agentId: agent.id, generation: state.generation, initialRole: classification.role, taskType: classification.role, role: route.role, tier: route.tier,
      difficulty: state.difficulty, difficultyScore: classification.difficultyScore, difficultySignals: classification.difficultySignals, finalReview: classification.finalReview, guiMode: classification.guiMode,
      signals: classification.signals[classification.role], scores: classification.scores, reason: classification.reason, pinned: false, selectionPerformed: true, selection: selectionOf(route),
      ...routeSummary(route), preference: { ...guidanceSummary(guidance), appliedIds },
    });
    armWatch(agent, state, route);
    try { ctx.logger?.info?.(`dsh-fastlane-router: ${agent.id} → ${route.role}/${route.tier} ${route.provider}/${route.model}@${route.effortApplied ?? 'default'} (${classification.difficulty})`); } catch {}
  }

  // ---- auto-continue after provider/model failure or watchdog abort ----
  function scheduleAutoRetry(agent, state, outcome, failure) {
    const cfg = currentConfig; const generation = state.generation; state.pendingRetry = true; let polls = 0; clearWatch(state);
    const finish = () => { timers.delete(state.timer); state.timer = null; };
    const tick = () => {
      timers.delete(state.timer);
      if (disposed || state.generation !== generation || state.pendingRetry !== true) { finish(); return; }
      const registry = ctx.get('agents');
      if (!registry || typeof registry.get !== 'function' || registry.get(agent.id) !== agent) { state.pendingRetry = false; finish(); appendLog('auto_retry_cancelled', { agentId: agent.id, generation, reason: 'agent-not-live' }); return; }
      if (agent.status !== 'idle') { polls += 1; if (polls > cfg.routing.maxIdlePolls) { state.pendingRetry = false; finish(); appendLog('auto_retry_cancelled', { agentId: agent.id, generation, reason: 'idle-timeout' }); return; } state.timer = setTimeout(tick, cfg.routing.idlePollMs); timers.add(state.timer); return; }
      state.pendingRetry = false; finish();
      const from = outcome.previous; const to = outcome.route; const code = typeof failure?.code === 'string' ? failure.code : `HTTP_${String(failure?.status ?? 'unknown')}`;
      const text = `[自动模型路由] 模型 ${from.provider}/${from.model}（${from.tier ?? 'model'}）发生 ${code}，已快速回退到 ${to.tier} → ${to.provider}/${to.model}${to.effortApplied ? `（${to.effortApplied}）` : ''}。请基于当前对话继续完成原始任务；不要重复已经成功的操作。`;
      const summary = `auto-router: ${from.provider}/${from.model} → ${to.provider}/${to.model} after ${code}`;
      // DSH's inbox accepts raw input, but a continuation is stored as a real
      // user/message. It MUST carry id + role, otherwise the durable event
      // lacks `role` and the next provider request is rejected (HTTP 422
      // "messages[...]: missing field `role`"). Work-mode's /daily-todo uses
      // the same complete shape.
      try { agent.followup(Object.freeze({ id: randomUUID(), role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text })]), source: Object.freeze({ kind: 'auto-router', form: 'notice', summary }) })); appendLog('auto_retry_enqueued', { agentId: agent.id, generation, attempt: state.attempts, failureCode: code, from: routeSummary(from), to: routeSummary(to) }); }
      catch (error) { state.pendingRetry = false; appendLog('auto_retry_enqueue_failed', { agentId: agent.id, generation, error: String(error?.message || error) }); }
    };
    state.timer = setTimeout(tick, cfg.routing.retryDelayMs); timers.add(state.timer);
    appendLog('auto_retry_scheduled', { agentId: agent.id, generation, attempt: state.attempts, delayMs: cfg.routing.retryDelayMs, failureCode: typeof failure?.code === 'string' ? failure.code : null });
  }

  async function onRequestError(payload, next) {
    if (disposed) return next();
    const cfg = configForTurn();
    if (!cfg || !enabledByRow || !cfg.enabled) return next();
    const agent = payload?.agent; const state = agent ? states.get(agent.id) : undefined;
    if (!state || !state.route) return next();
    if (state.pendingRetry) return undefined;
    const code = String(payload?.failure?.code ?? `HTTP_${String(payload?.failure?.status ?? 'UNKNOWN')}`);
    if (PASSTHROUGH_FAILURE_CODES.has(code)) { appendLog('failure_passthrough', { agentId: agent.id, generation: state.generation, provider: payload.provider ?? state.route.provider, model: state.route.model, tier: state.route.tier, failureCode: code }); return next(); }
    if (payload.provider && payload.provider !== state.route.provider) { appendLog('foreign_failure_ignored', { agentId: agent.id, expected: state.route.provider, actual: payload.provider, failureCode: code }); return next(); }
    if (payload.signal?.aborted) return undefined;
    if (state.pinned) { appendLog('account_pin_failure', { agentId: agent.id, generation: state.generation, failureCode: code }); return undefined; }
    const tracked = COOLDOWN_FAILURE_CODES.has(code) || /^HTTP_\d+$/u.test(code);
    if (tracked) recordFailure(state.route.key, Date.now());
    appendLog('external_failure', { provider: state.route.provider, model: state.route.model, tier: state.route.tier, role: state.taskType, code, tracked, cooling: cooling(state.route.key) });
    state.failedModels.add(state.route.key);
    if (!cfg.routing.autoRetry) return next();
    const reason = state.route.tier === 'premium' ? 'premium_error' : 'model_error';
    const outcome = recover(agent, state, { reason, code });
    if (!outcome) { appendLog('model_failure_not_recovered', { agentId: agent.id, generation: state.generation, failureCode: code, attempts: state.attempts }); return undefined; }
    if (!outcome.ok) return undefined;
    appendLog('model_failure_detected', { agentId: agent.id, generation: state.generation, failureCode: code, provider: payload.provider ?? state.route.provider, tier: outcome.previous.tier, turn: payload.turn ?? null, step: payload.step ?? null, status: typeof payload.failure?.status === 'number' ? payload.failure.status : null });
    if (state.timer) { clearTimeout(state.timer); timers.delete(state.timer); state.timer = null; }
    scheduleAutoRetry(agent, state, outcome, payload.failure);
    return undefined;
  }

  // ---- durable event metrics, health reset, tool-error handling and step budget ----
  function maybeStopForBudget(agent, state, event) {
    if (state.maxSteps === null || state.maxSteps === undefined || state.pinned || event.type !== 'tool/result') return;
    if (!(state.metrics.toolResults > state.maxSteps)) return;
    if (state.budgetStopped) return;
    state.budgetStopped = true;
    appendLog('step_budget_exceeded', { agentId: agent.id, generation: state.generation, taskType: state.taskType, limit: state.maxSteps, used: state.metrics.toolResults, guiMode: state.guiMode });
    try { agent.cancel({ kind: 'hook', reason: `自动路由/偏好：本任务已超过最大工具步数 ${state.maxSteps}，停止以防死循环。` }); } catch {}
  }
  function onSessionEvent(session, event) {
    if (disposed || !event) return;
    const agents = ctx.get('agents'); const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined;
    const state = agent ? states.get(agent.id) : undefined;
    if (!agent || !state) return;
    const m = state.metrics; const now = Date.now(); m.lastActivityAt = now;
    if (event.type === 'turn/start') { m.turns += 1; m.endedAt = null; m.lastEnd = null; }
    else if (event.type === 'request/header') { m.requests += 1; const h = event.data?.header?.config; if (h) m.lastRequest = { provider: h.provider, model: h.model, effort: h.reasoningEffort ?? null }; }
    else if (event.type === 'step/start') m.steps += 1;
    else if (event.type === 'tool/call') m.toolCalls += 1;
    else if (event.type === 'tool/result') {
      m.toolResults += 1;
      if (event.data?.message?.isError === true) m.toolErrors += 1;
      maybeStopForBudget(agent, state, event);
      if (!state.pinned && state.route?.tier === 'premium' && !state.pendingRetry) {
        state.premiumToolResults = (state.premiumToolResults || 0) + 1;
        if (state.premiumToolResults > currentConfig.routing.premiumMaxToolSteps) {
          appendLog('premium_tool_loop_guard', { agentId: agent.id, generation: state.generation, taskType: state.taskType, limit: currentConfig.routing.premiumMaxToolSteps, used: state.premiumToolResults });
          const outcome = recover(agent, state, { reason: 'premium_slow', code: 'ROUTER_PREMIUM_TOOL_LOOP' });
          if (outcome?.ok) scheduleAutoRetry(agent, state, outcome, { code: 'ROUTER_PREMIUM_TOOL_LOOP' });
          try { agent.cancel({ kind: 'hook', reason: `自动路由：高级模型 ${state.taskType} 已超过最多 ${currentConfig.routing.premiumMaxToolSteps} 个工具步，疑似死循环，立即回退 DeepSeek。` }); } catch {}
          return;
        }
      }
    } else if (event.type === 'assistant/message') {
      const u = event.data?.usage || {};
      m.inputTokens += Number(u.inputTokens || 0); m.outputTokens += Number(u.outputTokens || 0); m.totalTokens += Number(u.totalTokens || ((u.inputTokens || 0) + (u.outputTokens || 0)));
    } else if (event.type === 'llm/retry') m.builtInRetries += 1;
    else if (event.type === 'turn/end') {
      m.endedAt = now; m.lastEnd = { kind: event.data?.reason?.kind ?? null, code: event.data?.reason?.error?.code ?? null };
      if (!state.pinned && !state.pendingRetry && event.data?.reason?.kind === 'completed' && state.route) resetHealth(state.route.key);
      return;
    }
    if (event.type !== 'tool/result') return;
    const message = event.data?.message; if (!message || message.isError !== true) return;
    const cfg = configForTurn();
    if (!cfg || !enabledByRow || !cfg.enabled || !cfg.routing.escalateOnToolError) return;
    if (!state.route || state.pinned || state.pendingRetry || state.budgetStopped) return;
    const key = `${String(event.data?.turn ?? '?')}:${String(event.data?.step ?? '?')}`; if (state.lastToolEscalationKey === key) return;
    state.lastToolEscalationKey = key; const before = state.route;
    const handle = setImmediate(() => {
      timers.delete(handle);
      if (disposed || states.get(agent.id) !== state || state.route !== before || state.pinned || state.pendingRetry || state.budgetStopped) return;
      const reason = before.tier === 'premium' ? 'premium_tool_error' : 'tool_error';
      const outcome = recover(agent, state, { reason, code: before.tier === 'premium' ? 'PREMIUM_TOOL_ERROR' : 'TOOL_ERROR' });
      if (outcome?.ok) appendLog('tool_error_escalated', { agentId: agent.id, generation: state.generation, reason, turn: event.data?.turn ?? null, step: event.data?.step ?? null, from: routeSummary(before), to: routeSummary(outcome.route), difficulty: state.difficulty, attempt: state.attempts });
    });
    timers.add(handle);
  }

  // ---- /fb: deterministic local feedback command, zero model calls ----
  const FB_HELP = [
    '📝 **反馈小助手**',
    '',
    '不用背标签，也不用写完整句子——把感受接在 `/fb` 后面就行。比如：`/fb 太慢了，等了好久`。',
    '',
    '**我会怎么帮你调整？**',
    '- **太慢 / 太贵** → 下次同类任务先走更快的 DeepSeek，并降低一档思考；同类问题连续出现两次，就把“省流优先”作为这类任务的长期偏好。',
    '- **质量不行 / 逻辑不行 / 跑偏** → 下次更认真复核，必要时请更强的终审模型；同类问题连续两次，我会先征求你的同意，不擅自长期提高花费。',
    '- **步骤太绕 / 死循环** → 下次先列计划，并限制来回步骤；同类问题连续两次，就成为这类任务的长期约束。',
    '- **很满意** → 保留这次的选择，清掉之前的不满意计数，不随便改动。',
    '',
    '**想少打字时**',
    '- 只补充一句，不影响路由：`/fb 备注：下次先给表格`',
    '- 想反悔上一条：`/fb 撤销上一条`（也可以写反馈编号）',
    '- 我提问是否要长期调整时：直接 `/fb 确认` 或 `/fb 拒绝`',
    '- 想重新整理偏好：`/fb 重算`',
    '',
    '🔒 反馈只记在本机的反馈文件里，**不调用模型、不花 token**。`@ds` 对话只记录偏好，不会因此切换模型。',
    '随时输入 `/fb` 或 `/fb 帮助` 都能再看这份说明。',
  ].join('\n');
  function feedbackTask(state, agent) {
    if (!state) return { agentId: agent?.id ?? null, taskType: null, taskLabel: null, metrics: { metricsAvailable: false, reason: '本会话没有路由任务快照（例如插件刚加载或反馈来自其他会话）' }, retriesOrEscalations: { recoveries: 0, routes: [] } };
    const sm = snapshotMetrics(state);
    const toolEscalations = state.history.filter(h => h.event === 'tool_error_escalated' || h.event === 'premium_tool_error_to_fast').length;
    const premiumFallbacks = state.history.filter(h => ['premium_slow_to_fast', 'premium_error_to_fast', 'premium_tool_error_to_fast'].includes(h.event)).length;
    return {
      agentId: state.id, taskType: state.taskType, taskLabel: state.taskLabel,
      provider: state.route?.provider ?? null, modelId: state.route?.model ?? null, effort: state.route?.effortApplied ?? null,
      metrics: sm, retriesOrEscalations: { recoveries: state.attempts, toolEscalations, premiumFallbacks, routes: state.routeTrail.map(r => ({ tier: r.tier, provider: r.provider, modelId: r.model, effort: r.effortApplied, reason: r.reason, at: r.at })) },
    };
  }
  function handleFb(agent, rawInput) {
    const parsed = parseFeedbackCommand(rawInput);
    if (parsed.action === 'help') return { kind: 'success', text: FB_HELP };
    if (parsed.action === 'revoke') {
      const r = feedbackStore.revoke(parsed.target);
      return r.ok ? { kind: 'success', text: `已撤销 ${r.event.target}：它不再影响以后的路由偏好。原始记录仍保留，作为撤销凭据。` } : { kind: 'error', text: r.error };
    }
    if (parsed.action === 'confirm' || parsed.action === 'reject') {
      const r = feedbackStore.decide(parsed.target, parsed.action === 'confirm' ? 'confirmed' : 'rejected');
      if (!r.ok) return { kind: 'error', text: r.error };
      return { kind: 'success', text: parsed.action === 'confirm' ? `已确认 ${r.proposal.id}：这个任务的“质量保障增强”已成为长期偏好，新任务开始生效。` : `已拒绝 ${r.proposal.id}：默认保持不变，原始反馈仍保留；以后再出现同类问题达到阈值，会生成新提案。` };
    }
    if (parsed.action === 'rebuild') {
      const st = feedbackStore.rebuild();
      return { kind: 'success', text: `已从原始日志重建偏好：有效 ${st.activeFeedback} 条，槽位 ${Object.keys(st.slots).length} 个，更新时间 ${st.updatedAt}。` };
    }
    const state = agent ? states.get(agent.id) : undefined;
    const task = feedbackTask(state, agent);
    const { event, state: prefs } = feedbackStore.recordFeedback({ tags: parsed.tags, note: parsed.note, raw: parsed.raw, task });
    const slot = task.taskType;
    const labels = parsed.tags.map(t => FEEDBACK_TAGS[t] || t).join('/');
    const where = slot ? (task.taskLabel || ROLE_LABELS[slot] || slot) : '任务类型未知';
    const usage = task.metrics.metricsAvailable === false
      ? '本次没有可用的性能指标，已据实标注'
      : `耗时约 ${(task.metrics.elapsedMs / 1000).toFixed(1)} 秒 · ${task.metrics.totalTokens} tokens（入 ${task.metrics.inputTokens}/出 ${task.metrics.outputTokens}）· 工具 ${task.metrics.toolResults} 步（错 ${task.metrics.toolErrors}）· 恢复/升级 ${task.metrics.recoveries} 次`;
    let effect = '仅保存备注，不自动调整路由。';
    const s = slot ? prefs.slots[slot] : null;
    if (parsed.tags.includes('satisfied') && s) effect = `已清掉之前的不满意计数；这次的选择（${task.modelId || '当前模型'} @ ${task.effort || '默认档'}）作为满意参考保留，不会擅自把非 DeepSeek 设为默认。`;
    else if (parsed.tags.includes('note') && parsed.tags.length === 1) effect = '仅备注，不改变偏好计数或路由。';
    else if (s) {
      const bits = [];
      const cats = new Set(parsed.tags.map(t => t === 'quality_bad' || t === 'off_track' ? 'quality' : t === 'deadloop' ? 'steps' : t));
      if (cats.has('slow') || cats.has('expensive')) bits.push(s.persistent.economy ? `同类反馈已连续 ${Math.max(s.streaks.slow, s.streaks.expensive)} 次：以后这类任务默认走省流路线——优先 DeepSeek、降低档位，不再主动请专家；直到你说“很满意”或撤销让计数清零` : '下次遇到这类任务，我会优先用更快的 DeepSeek 并降低一档思考（只影响下一次）');
      if (cats.has('quality')) bits.push(s.pendingProposal ? `这类问题已连续 ${s.streaks.quality} 次。我想建议开启长期质量保障，但需要你同意：输入 /fb 确认 ${s.pendingProposal.id} 才会生效，不想改就输入 /fb 拒绝` : s.confirmedQuality ? '你之前确认过的质量保障增强继续生效' : '下次遇到这类任务，我会更认真地复核，必要时请更强的终审模型（只影响下一次）；同类问题累计到阈值我再问你是否长期调整');
      if (cats.has('steps')) bits.push(s.persistent.planFirst ? '步骤问题已连续出现：以后这类任务会先计划再执行，并限制来回步数' : '下次遇到这类任务，我会先列计划再动手，并限制来回步数（只影响下一次）');
      effect = bits.join('；') || effect;
    }
    return { kind: 'success', text: [`✅ 记下了：${labels}（${where}）`, `这次任务：${task.provider || '未知'} / ${task.modelId || '未知'} @ ${task.effort || '未知'} · ${usage}`, `接下来：${effect}`, `反馈编号 ${event.id}；想反悔可输入 /fb 撤销上一条。`].join('\n') };
  }
  function registerFeedbackCommand() {
    if (!ctx.commands || typeof ctx.commands.register !== 'function') return;
    ctx.effect(() => ctx.commands.register({
      name: 'fb', description: '一句话反馈，只记本地、不调用模型；直接回车看说明', input: { hint: '一句话感受，回车看说明…' },
      handler: ({ agent, rawInput }) => { try { return handleFb(agent, rawInput); } catch (error) { return { kind: 'error', text: `反馈记录失败：${String(error?.message || error).slice(0, 240)}` }; } },
    }), 'auto-router: register /fb feedback command');
  }

  currentConfig = reloadConfig(true);
  fs.mkdirSync(stateDir, { recursive: true });
  const configuredFeedback = currentConfig.feedback.directory; const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'); const homeRelative = configuredFeedback === '~' ? os.homedir() : (configuredFeedback.startsWith('~/') || configuredFeedback.startsWith('~\\')) ? path.join(os.homedir(), configuredFeedback.slice(2)) : configuredFeedback; const expandedFeedback = homeRelative.replace(/^\$DSH_HOME(?=$|[\\/])/u, dshHome); const resolvedFeedback = path.resolve(PACKAGE_DIR, expandedFeedback); feedbackStore = new FeedbackStore({ directory: resolvedFeedback, settings: currentConfig.feedback });
  feedbackStore.ensure();
  registerFeedbackCommand();
  ctx.on('llm/adapters-updated', () => { if (!disposed) void refreshCapabilities(currentConfig, { force: true, reset: true }); });
  await refreshCapabilities(currentConfig);
  if (fs.existsSync(logFile)) {
    for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
      try {
        const row = JSON.parse(line);
        const eligible = row.event === 'external_failure' && row.tracked !== false && (COOLDOWN_FAILURE_CODES.has(row.code) || /^HTTP_\d+$/u.test(String(row.code ?? '')));
        if (!eligible || !row.provider || row.provider === currentConfig.routing.accountProvider) continue;
        const time = Date.parse(row.ts); if (Number.isFinite(time) && Date.now() - time < (currentConfig.routing.failureWindowMinutes + currentConfig.routing.cooldownMinutes) * 60000) recordFailure(`${row.provider}/${row.model}`, time);
      } catch {}
    }
  }
  appendLog('plugin_started', { version: VERSION, pid: process.pid, enabled: enabledByRow && currentConfig.enabled, configPath, feedbackDirectory: feedbackStore.dir, roles: Object.keys(currentConfig.roles), capabilities: Object.fromEntries(capabilities) });
  ctx.on('agent/inbox/inserted', payload => {
    if (disposed) return;
    const { agent, message } = payload || {}; if (!agent || !message || message.source?.kind !== 'user') return;
    try { selectInitial(agent, message); } catch (error) { appendLog('route_selection_failed', { agentId: agent.id, error: String(error?.message || error).slice(0, 300) }); try { ctx.logger?.error?.(`dsh-fastlane-router: routing failed: ${error?.message || error}`); } catch {} }
  }, { prepend: true });
  ctx.on('session/event', onSessionEvent);
  ctx.on('agent/assistant-stream', onAssistantStream);
  ctx.on('agent/request-error', (payload, next) => onRequestError(payload, next), { prepend: true });
  ctx.on('agent/disposed', payload => { const st = payload?.agent ? states.get(payload.agent.id) : undefined; if (st) { if (st.timer) clearTimeout(st.timer); clearWatch(st); } if (payload?.agent) states.delete(payload.agent.id); });
  void ensureWarm();
  ctx.effect(() => () => {
    disposed = true;
    for (const state of states.values()) { if (state.timer) clearTimeout(state.timer); clearWatch(state); }
    for (const timer of timers) { clearTimeout(timer); clearImmediate(timer); }
    timers.clear(); states.clear();
    try { if (globalThis[CONTROL_KEY] === control) delete globalThis[CONTROL_KEY]; } catch {}
    appendLog('plugin_stopped', { version: VERSION });
  });

  const control = {
    version: VERSION, configPath, logFile,
    classify: (text, options = {}) => ({ ...classifyTask(text, options), pinned: !!detectPinnedRole(text) }),
    feedbackDirectory: () => feedbackStore.dir,
    feedbackState: () => feedbackStore.readState(),
    feedbackRead: text => { const c = classifyTask(text); const g = guidanceFor(feedbackStore.readState(), c.role); return { classification: c, guidance: { ...guidanceSummary(g), economy: g.economy, qualityBoost: g.qualityBoost, planFirst: g.planFirst, lowSteps: g.lowSteps, reference: g.reference } }; },
    describeConfig: () => ({
      enabled: enabledByRow && currentConfig.enabled, configPath, logFile, feedbackDirectory: feedbackStore.dir, defaultRole: currentConfig.defaultRole, ordinary: currentConfig.ordinary, effortPolicy: currentConfig.effortPolicy, roles: currentConfig.roles, routing: currentConfig.routing, feedback: currentConfig.feedback,
    }),
    preview: (text, options = {}) => {
      const cfg = currentConfig; const c = classifyTask(text, options); const pinned = !!detectPinnedRole(text);
      if (pinned) { const a = cfg.ordinary; return { classification: { ...c, pinned: true, reason: 'explicit-account' }, preference: guidanceSummary(guidanceFor({ slots: {} }, c.role)), route: { role: 'ordinary', tier: 'fast', provider: a.primary.provider, model: a.primary.model, effortDesired: a.effort.fast.normal, effortApplied: a.effort.fast.normal, label: a.primary.label }, pinned: true }; }
      const g = guidanceFor(feedbackStore.readState(), c.role);
      return { classification: { ...c, pinned: false }, preference: { ...guidanceSummary(g), economy: g.economy, qualityBoost: g.qualityBoost, planFirst: g.planFirst, lowSteps: g.lowSteps, reference: g.reference }, route: planInitial(c.role, c, g).route };
    },
    capabilities: () => Object.fromEntries(capabilities),
    health: () => ({ cooling: Object.fromEntries(failures), recentFailures: Object.fromEntries(failureTimes) }),
    status: () => ({ disposed, enabled: enabledByRow && currentConfig.enabled, configFile: configPath, logFile, feedbackDirectory: feedbackStore.dir, states: [...states.values()].map(s => ({ agentId: s.id, pinned: s.pinned, taskType: s.taskType, generation: s.generation, currentRole: s.currentRole, currentTier: s.currentTier, initialTier: s.initialTier, initialDifficulty: s.initialDifficulty, difficulty: s.difficulty, finalReview: s.finalReview, guiMode: s.guiMode, attempts: s.attempts, pendingRetry: s.pendingRetry, maxSteps: s.maxSteps, preference: guidanceSummary(s.preference), route: s.route, history: s.history, metrics: snapshotMetrics(s) })) }),
  };
  globalThis[CONTROL_KEY] = control;
  return undefined;
}
