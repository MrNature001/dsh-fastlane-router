import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, validateConfig, clampEffort, classifyTask, bumpDifficulty, detectPinnedRole, VERSION } from '../index.js';
import { FeedbackStore, parseFeedbackCommand, guidanceFor } from '../feedback.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
const CONFIG = path.join(PKG, 'router.config.json');
const actualRaw = fs.readFileSync(CONFIG, 'utf8');
const actual = validateConfig(JSON.parse(actualRaw));
const EFFORTS_BY_MODEL = {
  'deepseek-flash': ['off', 'low', 'high', 'max'], 'deepseek-v4-pro': ['off', 'low', 'high', 'max'],
  'example-backend-pro': ['low', 'medium', 'high', 'xhigh', 'max'], 'example-fast-expert': ['low', 'medium', 'high', 'xhigh', 'max'],
  'example-creative-pro': ['low', 'medium', 'high', 'xhigh', 'max'], 'example-reasoning-pro': ['low', 'medium', 'high', 'xhigh'],
};
const PROVIDERS = ['deepseek-account', 'example-backend', 'example-frontend', 'example-creative', 'example-math', 'example-knowledge', 'example-gui', 'example-docs', 'example-vision'];

class FakeCtx {
  constructor() {
    this.handlers = new Map(); this.cleanups = []; this.agents = new Map(); this.logs = []; this.commands = new Map();
    this.logger = { info: (...a) => this.logs.push(a.join(' ')), warn: (...a) => this.logs.push(a.join(' ')), error: (...a) => this.logs.push(a.join(' ')) };
    this.providers = new Set(PROVIDERS);
    this.llm = {
      listProviders: () => [...this.providers].map(id => ({ id, name: id })),
      resolveModelInfo: async (provider, model) => { if (!this.providers.has(provider) || !EFFORTS_BY_MODEL[model]) throw new Error(`UNKNOWN_MODEL ${provider}/${model}`); return { reasoning: { efforts: EFFORTS_BY_MODEL[model].map(id => ({ id })) }, inputModalities: ['text', 'image'] }; },
    };
    this.commands = { register: def => { this.commandsMap.set(def.name, def); return () => this.commandsMap.delete(def.name); } };
    this.commandsMap = this.commandsMap || new Map();
  }
  get(name) { if (name === 'llm') return this.llm; if (name === 'agents') return { get: id => this.agents.get(id) }; if (name === 'commands') return this.commands; return undefined; }
  on(name, fn, options = {}) { if (!this.handlers.has(name)) this.handlers.set(name, []); if (options.prepend) this.handlers.get(name).unshift(fn); else this.handlers.get(name).push(fn); return () => {}; }
  effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') this.cleanups.push(cleanup); }
  emit(name, ...args) { for (const fn of [...(this.handlers.get(name) ?? [])]) { const result = fn(...args); if (result && typeof result.catch === 'function') result.catch(() => {}); } }
  async waterfall(name, payload, downstream = async () => undefined) { const list = [...(this.handlers.get(name) ?? [])]; let i = 0; const next = async () => { const fn = list[i++]; return fn ? fn(payload, next) : downstream(); }; return next(); }
  dispose() { for (const c of this.cleanups.reverse()) c(); }
}
class FakeAgent {
  constructor(id, ctx, current) { this.id = id; this.ctx = ctx; this._status = 'idle'; this.selections = []; this.followups = []; this.cancels = []; this.currentSelection = current; this.history = []; this.session = { id, ownEvents: () => this.history }; this.model = { current: () => this.currentSelection, select: s => { this.currentSelection = { ...s }; this.selections.push({ ...s }); } }; ctx.agents.set(id, this); }
  get status() { return this._status; } setStatus(s) { this._status = s; } followup(input) { this.followups.push(input); } cancel(cause) { this.cancels.push(cause); }
}
const user = (text, extra = {}) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }], ...extra });
const wait = ms => new Promise(r => setTimeout(r, ms));
const last = a => a.selections.at(-1);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function assertCompleteContinuation(agent) {
  const f = agent.followups[0];
  assert.equal(f.role, 'user', 'auto continuation is a real user message with role');
  assert.match(f.id, UUID_RE, 'auto continuation needs a UUID id for the durable inbox event');
  assert.equal(f.source.kind, 'auto-router'); assert.equal(f.source.form, 'notice'); assert.equal(f.content[0].type, 'text');
  assert.equal(Object.isFrozen(f), true);
}

async function setup(mutator = null, idFactory = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-v2-'));
  const parsed = JSON.parse(actualRaw); parsed.routing.retryDelayMs = 5; parsed.routing.idlePollMs = 2; parsed.routing.maxIdlePolls = 100; parsed.feedback.directory = path.join(dir, 'feedback');
  if (mutator) mutator(parsed);
  const configPath = path.join(dir, 'router.config.json'); fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2));
  const ctx = new FakeCtx(); await apply(ctx, { configPath, stateDir: path.join(dir, 'state') }); await wait(5);
  const control = globalThis[Symbol.for('dsh-fastlane-router.control')];
  return { ctx, dir, configPath, control, feedbackDir: path.join(dir, 'feedback') };
}

test('central v2 mapping has ordinary fast path + nine decoupled slots; runtime code carries no concrete model IDs', () => {
  assert.equal(VERSION, '1.0.2');
  assert.deepEqual(Object.keys(actual.roles), ['code_backend_strong', 'frontend_ui', 'creative_chinese', 'math_reasoning', 'knowledge_pro', 'gui_automation', 'terminal_devops', 'docs_long_context', 'multimodal_screen']);
  assert.equal(actual.ordinary.primary.provider, 'deepseek-account'); assert.equal(actual.ordinary.primary.model, 'deepseek-flash'); assert.equal(actual.ordinary.primary.label, 'DeepSeek-V4.1-Flash 1214'); assert.equal(actual.ordinary.backup, null); assert.equal(actual.ordinary.effort.backup, null);
  for (const [name, role] of Object.entries(actual.roles)) {
    assert.equal(role.primary.provider, 'deepseek-account', name); assert.equal(role.primary.model, 'deepseek-flash', name); assert.equal(role.backup, null, name); assert.equal(role.effort.backup, null, name); assert.notEqual(role.premium.provider, 'deepseek-account', name);
    for (const e of Object.values(role.effort.premium)) assert.ok(['low', 'medium', 'high'].includes(e), `${name} premium ${e}`);
  }
  assert.equal(actual.roles.code_backend_strong.premium.model, 'example-backend-pro'); assert.equal(actual.roles.frontend_ui.premium.model, 'example-fast-expert'); assert.equal(actual.roles.creative_chinese.premium.model, 'example-creative-pro'); assert.equal(actual.roles.terminal_devops.premium.model, 'example-fast-expert');
  for (const slot of ['math_reasoning', 'knowledge_pro', 'gui_automation', 'docs_long_context', 'multimodal_screen']) assert.equal(actual.roles[slot].premium.model, 'example-reasoning-pro');
  const runtime = ['index.js', 'classifier.js', 'feedback.js'].map(f => fs.readFileSync(path.join(PKG, f), 'utf8')).join('\n');
  for (const id of ['deepseek-flash', 'deepseek-v4-pro', 'example-backend-pro', 'example-fast-expert', 'example-creative-pro', 'example-math']) assert.equal(runtime.includes(id), false, `runtime must not hardcode ${id}`);
  assert.equal(actualRaw.includes('deepseek-v4-pro'), false, 'V4-Pro must not be an automatic fallback target');
});

test('local classifier covers nine slots, ordinary default, final review and GUI execution/analysis modes', () => {
  const cases = [
    ['你好，今天有什么新闻？', 'simple_default', 'normal'],
    ['请设计一个高并发分布式后端系统架构，并分析缓存一致性。', 'code_backend_strong', 'hard'],
    ['请对这份核心交易系统做关键终审，复核并发安全和架构风险。', 'code_backend_strong', 'hard'],
    ['请用 React 和 Tailwind 做一个响应式落地页，包含导航栏和动画效果。', 'frontend_ui', 'normal'],
    ['请把这段文案改写得更口语化、去掉 AI 味。', 'creative_chinese', 'normal'],
    ['请严格证明这道奥数竞赛题中的不等式，给出多步骤推导。', 'math_reasoning', 'hard'],
    ['请详细分析这份金融财报的估值、法律合规和税务风险。', 'knowledge_pro', 'normal'],
    ['帮我打开桌面上的微信，用鼠标点击登录，并截图确认。', 'gui_automation', 'normal'],
    ['请分析桌面自动化连续失败的根因，只做高层规划和异常分析，不执行点击。', 'gui_automation', 'hard'],
    ['请排查线上 Docker 容器不断重启的日志，定位根因并修复部署脚本。', 'terminal_devops', 'hard'],
    ['请把这份50页的PDF文档和Excel表格批量摘要，提取关键信息整理成长文报告。', 'docs_long_context', 'normal'],
    ['请对这份长文档做复杂长文推理，全面比较各方案论证并做最终审查。', 'docs_long_context', 'hard'],
    ['请OCR识别这张截图里的文字并提取表格数据。', 'multimodal_screen', 'normal'],
    ['请对这张复杂架构图截图做终审分析，找出隐藏的逻辑错误和风险。', 'multimodal_screen', 'hard'],
  ];
  for (const [text, role, difficulty] of cases) { const c = classifyTask(text); assert.equal(c.role, role, text); assert.equal(c.difficulty, difficulty, text); }
  assert.equal(classifyTask(cases[2][0]).finalReview, true); assert.equal(classifyTask(cases[7][0]).guiMode, 'execution'); assert.equal(classifyTask(cases[8][0]).guiMode, 'planning_analysis');
  assert.equal(bumpDifficulty('normal'), 'hard'); assert.equal(bumpDifficulty('hard'), 'extreme'); assert.equal(detectPinnedRole('@ds 本次对话不切换模型'), 'pinned'); assert.equal(detectPinnedRole('不要使用DeepSeek账号模型'), null);
});

test('capability-aware planning keeps DeepSeek fast default, upgrades only complex/final, and never gives non-DeepSeek xhigh/max', async () => {
  const { ctx, control } = await setup(); try {
    const ordinary = control.preview('你好，今天有什么新闻？'); assert.equal(ordinary.route.provider, 'deepseek-account'); assert.equal(ordinary.route.model, 'deepseek-flash'); assert.equal(ordinary.route.effortApplied, 'off');
    const fe = control.preview('请用 React 和 Tailwind 做一个响应式落地页。'); assert.equal(fe.route.provider, 'deepseek-account'); assert.equal(fe.route.tier, 'fast'); assert.equal(fe.route.effortDesired, 'medium'); assert.equal(fe.route.effortApplied, 'low');
    const backend = control.preview('请设计一个高并发分布式后端系统架构，并分析缓存一致性。'); assert.equal(backend.route.tier, 'premium'); assert.equal(backend.route.model, 'example-backend-pro'); assert.equal(backend.route.effortApplied, 'medium');
    const final = control.preview('请用 React 和 gpt 前端技术对组件库做最终复核。'); assert.equal(final.classification.finalReview, true); assert.equal(final.route.model, 'example-fast-expert'); assert.equal(final.route.effortApplied, 'medium');
    const gui = control.preview('帮我打开桌面上的微信，用鼠标点击登录，并截图确认。'); assert.equal(gui.route.provider, 'deepseek-account'); assert.equal(gui.route.tier, 'fast'); assert.equal(gui.route.effortApplied, 'low');
    const plan = control.preview('请分析桌面自动化连续失败的根因，只做高层规划和异常分析，不执行点击。'); assert.equal(plan.classification.guiMode, 'planning_analysis'); assert.equal(plan.route.provider, 'example-gui'); assert.equal(plan.route.model, 'example-reasoning-pro'); assert.equal(plan.route.effortApplied, 'high');
    const bulk = control.preview('请把这份50页的PDF文档和Excel表格批量摘要，提取关键信息整理成长文报告。'); assert.equal(bulk.route.provider, 'deepseek-account');
    for (const text of ['请设计一个高并发分布式后端系统架构，并分析缓存一致性。','请严格证明这道奥赛化学？不等式。']) { const r = control.preview(text).route; if (r.tier === 'premium') assert.ok(['low','medium','high'].includes(r.effortApplied)); }
    assert.deepEqual(clampEffort('high', []), { effort: undefined, adjusted: true, note: 'model-declares-no-reasoning-effort' });
  } finally { ctx.dispose(); }
});

test('real mapping routes nine slots to DS fast or the designated premium only when warranted', async () => {
  const { ctx, control } = await setup(); try {
    const a = new FakeAgent('a', ctx);
    ctx.emit('agent/inbox/inserted', { agent: a, message: user('请设计一个高并发分布式后端系统架构，并分析缓存一致性。') });
    assert.deepEqual(last(a), { provider: 'example-backend', model: 'example-backend-pro', reasoningEffort: 'medium' });
    const b = new FakeAgent('b', ctx);
    ctx.emit('agent/inbox/inserted', { agent: b, message: user('帮我打开桌面上的微信，用鼠标点击登录，并截图确认。') });
    assert.deepEqual(last(b), { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });
    const st = control.status().states.find(s => s.agentId === 'b'); assert.equal(st.maxSteps, 24); assert.equal(st.guiMode, 'execution');
    const c = new FakeAgent('c', ctx);
    ctx.emit('agent/inbox/inserted', { agent: c, message: user('请排查线上 Docker 容器不断重启的日志，定位根因并修复部署脚本。') });
    assert.deepEqual(last(c), { provider: 'example-frontend', model: 'example-fast-expert', reasoningEffort: 'high' });
    // 2026-12-17 user preference: DeepSeek is cheap; a possibly-hard task staying on DS may use max directly.
    assert.equal(actual.effortPolicy.maxFastEffort, 'max');
    for (const role of [actual.ordinary, ...Object.values(actual.roles)]) { assert.equal(role.effort.fast.hard, 'max'); assert.equal(role.effort.fast.extreme, 'max'); assert.equal(role.effort.backup, null); }
    const d = new FakeAgent('d', ctx);
    ctx.emit('agent/inbox/inserted', { agent: d, message: user('请操作桌面上的浏览器完成一个可能较难的复杂自动化流程：用鼠标点击多个设置并截图确认。') });
    const sd = control.status().states.find(s => s.agentId === d.id); assert.equal(sd.taskType, 'gui_automation'); assert.equal(sd.guiMode, 'execution'); assert.equal(sd.difficulty, 'hard'); assert.deepEqual(last(d), { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' });
    // Non-DeepSeek premium ceilings are unchanged.
    assert.equal(actual.effortPolicy.maxPremiumEffort, 'high');
    assert.equal(control.preview('请设计一个高并发分布式后端系统架构，并分析缓存一致性。').route.effortApplied, 'medium');
  } finally { ctx.dispose(); }
});

test('DeepSeek Flash failure never switches to V4-Pro: escalate directly to allowed expert, or stop; premium error returns to Flash and auto-continues', async () => {
  const { ctx, control } = await setup(); try {
    const a = new FakeAgent('agent-fallback', ctx);
    ctx.emit('agent/inbox/inserted', { agent: a, message: user('请用 React 和 Tailwind 做一个响应式落地页。') });
    assert.deepEqual(last(a), { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' });
    a.setStatus('running');
    let downstream = 0; const noBuiltin = async () => { downstream += 1; return undefined; };
    await ctx.waterfall('agent/request-error', { agent: a, provider: 'deepseek-account', failure: { code: 'TRANSPORT' } }, noBuiltin);
    assert.deepEqual(last(a), { provider: 'example-frontend', model: 'example-fast-expert', reasoningEffort: 'medium' });
    assert.equal(a.selections.some(s => s.model === 'deepseek-v4-pro'), false);
    a.setStatus('idle'); await wait(30); assert.equal(a.followups.length, 1); assert.equal(downstream, 0);
    assertCompleteContinuation(a);
    // Flash already failed at provider level in this task, so a later expert
    // error must not bounce back to the failed Flash or sideways to V4-Pro.
    a.setStatus('running');
    const r = await ctx.waterfall('agent/request-error', { agent: a, provider: 'example-frontend', failure: { code: 'QUOTA' } }, noBuiltin);
    assert.equal(r, undefined); assert.equal(a.followups.length, 1, 'no available recovery route: bounded stop');
    let state = control.status().states.find(s => s.agentId === a.id); assert.equal(state.currentTier, 'premium'); assert.ok(state.attempts <= actual.routing.maxRecoveriesPerTask);
    // Fresh premium-first backend task: provider error returns immediately to Flash max, not V4-Pro or another premium.
    const b = new FakeAgent('agent-premium-error', ctx); ctx.emit('agent/inbox/inserted', { agent: b, message: user('请设计一个高并发分布式后端系统架构，并分析缓存一致性。') });
    assert.equal(last(b).provider, 'example-backend'); b.setStatus('running');
    await ctx.waterfall('agent/request-error', { agent: b, provider: 'example-backend', failure: { code: 'QUOTA' } }, noBuiltin);
    assert.deepEqual(last(b), { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' });
    b.setStatus('idle'); await wait(30); state = control.status().states.find(s => s.agentId === b.id); assert.equal(state.currentTier, 'fast'); assert.equal(b.followups.length, 1); assert.match(b.followups[0].content[0].text, /QUOTA/); assert.equal(b.followups[0].source.kind, 'auto-router');
    assertCompleteContinuation(b);
    // Ordinary/default slot has no expert and no V4-Pro backup: after another
    // real Flash failure the error surfaces rather than selecting V4-Pro.
    const simple = new FakeAgent('agent-simple-fail', ctx); simple.setStatus('running'); ctx.emit('agent/inbox/inserted', { agent: simple, message: user('你好。') });
    const ordinarySelections = simple.selections.length; await ctx.waterfall('agent/request-error', { agent: simple, provider: 'deepseek-account', failure: { code: 'TIMEOUT' } }, noBuiltin);
    assert.equal(simple.selections.length, ordinarySelections); assert.equal(simple.selections.some(s => s.model === 'deepseek-v4-pro'), false); assert.equal(simple.followups.length, 0);
  } finally { ctx.dispose(); }
});

test('non-DeepSeek slow/stalled watchdog aborts and immediately falls back to DeepSeek; GUI execution never upgrades to Gemini', async () => {
  const { ctx, control } = await setup(p => { p.routing.premiumFirstProgressMs = 35; p.routing.premiumIdleMs = 35; p.routing.premiumTotalMs = 160; p.routing.retryDelayMs = 4; }); try {
    const a = new FakeAgent('agent-slow', ctx); ctx.emit('agent/inbox/inserted', { agent: a, message: user('请设计一个高并发分布式后端系统架构，并分析缓存一致性。') });
    assert.equal(last(a).provider, 'example-backend'); a.setStatus('running'); ctx.emit('agent/assistant-stream', { agent: a, frame: { type: 'start' } });
    await wait(60);
    assert.equal(a.cancels.length, 1); assert.equal(a.cancels[0].kind, 'hook'); assert.match(a.cancels[0].reason, /回退 DeepSeek/);
    assert.equal(last(a).provider, 'deepseek-account'); assert.equal(last(a).model, 'deepseek-flash');
    let state = control.status().states.find(s => s.agentId === a.id); assert.equal(state.pendingRetry, true); assert.equal(state.attempts, 1); assert.deepEqual(state.history.map(h => h.event), ['initial_route', 'premium_slow_to_fast']);
    a.setStatus('idle'); await wait(30); assert.equal(a.followups.length, 1); assert.match(a.followups[0].content[0].text, /ROUTER_PREMIUM_FIRST_PROGRESS_TIMEOUT/);
    assertCompleteContinuation(a);

    const b = new FakeAgent('agent-gui-safe', ctx); ctx.emit('agent/inbox/inserted', { agent: b, message: user('帮我打开桌面上的微信，用鼠标点击登录，并截图确认。') });
    assert.equal(last(b).provider, 'deepseek-account'); b.setStatus('running');
    ctx.emit('session/event', { id: b.id }, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: true } } });
    await wait(20);
    assert.equal(last(b).provider, 'deepseek-account'); assert.equal(last(b).model, 'deepseek-flash'); assert.equal(last(b).reasoningEffort, 'low'); assert.notEqual(last(b).provider, 'example-gui'); assert.equal(last(b).model === 'deepseek-v4-pro', false);
    const c = new FakeAgent('agent-premium-tool', ctx); ctx.emit('agent/inbox/inserted', { agent: c, message: user('请设计一个高并发分布式后端系统架构，并分析缓存一致性。') }); assert.equal(last(c).provider, 'example-backend');
    ctx.emit('session/event', { id: c.id }, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: true } } }); await wait(20);
    assert.equal(last(c).provider, 'deepseek-account'); assert.equal(control.status().states.find(s => s.agentId === c.id).currentTier, 'fast');
  } finally { ctx.dispose(); }
});

test('local recovery failures pass through without model switch or cooldown contamination', async () => {
  const { ctx, control } = await setup(); try {
    const a = new FakeAgent('agent-local', ctx); ctx.emit('agent/inbox/inserted', { agent: a, message: user('你好。') }); const before = a.selections.length; a.setStatus('running');
    let down = 0; for (const code of ['IMAGE_OFFLOAD_REQUIRED', 'CONTEXT_WINDOW_EXCEEDED', 'ABORTED', 'CONTENT_REFUSED']) { const r = await ctx.waterfall('agent/request-error', { agent: a, provider: 'deepseek-account', failure: { code } }, async () => { down += 1; return { kind: 'retry' }; }); assert.deepEqual(r, { kind: 'retry' }); }
    assert.equal(down, 4); assert.equal(a.selections.length, before); assert.deepEqual(control.health(), { cooling: {}, recentFailures: {} });
  } finally { ctx.dispose(); }
});

test('@ds pin is sticky, preserves account model and existing effort, never switches on failures or consumes feedback tokens', async () => {
  const { ctx, control, feedbackDir } = await setup(); try {
    // Prepare one pending slow adjustment, then verify a pinned turn leaves it unconsumed.
    const store = new FeedbackStore({ directory: feedbackDir }); store.recordFeedback({ tags: ['slow'], raw: '太慢', task: { taskType: 'code_backend_strong', modelId: 'example-backend-pro', effort: 'medium', provider: 'example-backend' } });
    const a = new FakeAgent('agent-ds', ctx, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' });
    ctx.emit('agent/inbox/inserted', { agent: a, message: user('@ds 本次对话不切换模型。请设计一个高并发分布式后端系统架构并分析。') });
    assert.equal(a.selections.length, 0); let st = control.status().states.find(s => s.agentId === a.id); assert.equal(st.pinned, true); assert.equal(st.route.effortApplied, 'max'); assert.equal(st.taskType, 'code_backend_strong');
    assert.equal(store.readState().slots.code_backend_strong.tokens.length, 1, 'pinned task must not consume one-shot tuning meant for future auto tasks');
    ctx.emit('session/event', { id: a.id }, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: true } } }); await wait(20); await ctx.waterfall('agent/request-error', { agent: a, provider: 'deepseek-account', failure: { code: 'QUOTA' } });
    assert.equal(a.selections.length, 0); assert.equal(a.followups.length, 0); assert.equal(a.currentSelection.reasoningEffort, 'max');
    ctx.emit('agent/inbox/inserted', { agent: a, message: user('继续，请证明不等式。') }); assert.equal(a.selections.length, 0, 'pin stays for the whole conversation even without repeating @ds');
  } finally { ctx.dispose(); }
});

test('GUI execution has a hard tool-step fuse; preferences can tighten it and request plan-first', async () => {
  const { ctx, control, feedbackDir } = await setup(); try {
    const a = new FakeAgent('agent-budget', ctx); ctx.emit('agent/inbox/inserted', { agent: a, message: user('帮我操作桌面浏览器，用鼠标点击保存按钮并截图验证。') });
    let st = control.status().states.find(s => s.agentId === a.id); assert.equal(st.taskType, 'gui_automation'); assert.equal(st.maxSteps, 24); assert.equal(st.route.provider, 'deepseek-account');
    for (let i = 1; i <= 25; i++) ctx.emit('session/event', { id: a.id }, { type: 'tool/result', data: { turn: 1, step: i, message: { isError: false } } });
    assert.equal(a.cancels.length, 1); assert.equal(a.cancels[0].kind, 'hook'); assert.match(a.cancels[0].reason, /最大工具步数 24/); st = control.status().states.find(s => s.agentId === a.id); assert.equal(st.metrics.toolResults, 25);
    const store = new FeedbackStore({ directory: feedbackDir }); store.recordFeedback({ tags: ['deadloop'], raw: '/fb 步骤太绕、死循环', task: { taskType: 'gui_automation', provider: 'deepseek-account', modelId: 'deepseek-flash', effort: 'low' } });
    const b = new FakeAgent('agent-budget-2', ctx); ctx.emit('agent/inbox/inserted', { agent: b, message: user('帮我操作桌面浏览器，用鼠标点击保存按钮并截图验证。') });
    const st2 = control.status().states.find(s => s.agentId === b.id); assert.equal(st2.preference.planFirst, true); assert.ok(st2.maxSteps <= 12, `maxSteps ${st2.maxSteps}`); assert.equal(st2.route.provider, 'deepseek-account');
  } finally { ctx.dispose(); }
});

test('premium route suspected tool loop is cut early and falls back to DeepSeek Fast', async () => {
  const { ctx, control } = await setup(p => { p.routing.premiumMaxToolSteps = 2; p.routing.retryDelayMs = 4; }); try {
    const a = new FakeAgent('agent-premium-loop', ctx); a.setStatus('running');
    ctx.emit('agent/inbox/inserted', { agent: a, message: user('请设计一个高并发分布式后端系统架构，并分析缓存一致性。') });
    assert.equal(last(a).provider, 'example-backend'); assert.equal(control.status().states.find(s => s.agentId === a.id).currentTier, 'premium');
    for (let i = 0; i < 3; i++) ctx.emit('session/event', { id: a.id }, { type: 'tool/result', data: { turn: 1, step: i + 1, message: { isError: false } } });
    assert.equal(a.cancels.length, 1); assert.match(a.cancels[0].reason, /疑似死循环.*回退 DeepSeek/); assert.equal(last(a).provider, 'deepseek-account'); assert.equal(last(a).model, 'deepseek-flash');
    const st = control.status().states.find(s => s.agentId === a.id); assert.equal(st.currentTier, 'fast'); assert.equal(st.pendingRetry, true); assert.equal(st.history.at(-1).event, 'premium_slow_to_fast'); assert.equal(st.history.at(-1).failureCode, 'ROUTER_PREMIUM_TOOL_LOOP');
    a.setStatus('idle'); await wait(30); assert.equal(a.followups.length, 1); assert.match(a.followups[0].content[0].text, /ROUTER_PREMIUM_TOOL_LOOP/);
    assertCompleteContinuation(a);
  } finally { ctx.dispose(); }
});

test('feedback parser maps one-line tags, notes and undo/confirm/reject commands', () => {
  assert.deepEqual(parseFeedbackCommand('太慢').tags, ['slow']); assert.deepEqual(parseFeedbackCommand('太贵').tags, ['expensive']); assert.deepEqual(parseFeedbackCommand('质量不行').tags, ['quality_bad']); assert.deepEqual(parseFeedbackCommand('逻辑不行').tags, ['quality_bad']); assert.deepEqual(parseFeedbackCommand('跑偏了').tags, ['off_track']); assert.deepEqual(parseFeedbackCommand('步骤太绕').tags, ['deadloop']); assert.deepEqual(parseFeedbackCommand('死循环').tags, ['deadloop']); assert.deepEqual(parseFeedbackCommand('很满意').tags, ['satisfied']); assert.deepEqual(parseFeedbackCommand('不满意').tags, ['quality_bad']); assert.deepEqual(parseFeedbackCommand('备注：下次先给表格').tags, ['note']); assert.equal(parseFeedbackCommand('撤销 fb-123').action, 'revoke'); assert.equal(parseFeedbackCommand('确认 p-quality-backend-1').action, 'confirm'); assert.equal(parseFeedbackCommand('拒绝 p-quality-backend-1').action, 'reject'); assert.equal(parseFeedbackCommand('重算').action, 'rebuild');
  // Plain-language feedback and beginner-friendly shortcuts: no jargon or IDs required.
  for (const raw of ['', '帮助', '说明', '怎么用', '？']) assert.equal(parseFeedbackCommand(raw).action, 'help');
  assert.deepEqual(parseFeedbackCommand('这次回答得不太好').tags, ['quality_bad']); assert.deepEqual(parseFeedbackCommand('步骤太折腾了').tags, ['deadloop']); assert.deepEqual(parseFeedbackCommand('干得漂亮').tags, ['satisfied']);
  assert.deepEqual(parseFeedbackCommand('撤销上一条'), { action: 'revoke', target: '上一条' }); assert.deepEqual(parseFeedbackCommand('撤销'), { action: 'revoke', target: '上一条' }); assert.deepEqual(parseFeedbackCommand('确认'), { action: 'confirm', target: '这个提案' }); assert.deepEqual(parseFeedbackCommand('拒绝'), { action: 'reject', target: '这个提案' });
});

test('feedback store: slow once dings next task only, consecutive slow enters economy until satisfied; raw metrics logged; undo works', () => {
  let clock = Date.parse('2026-12-16T21:00:00+08:00'); let seq = 0; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fb-'));
  const store = new FeedbackStore({ directory: dir, now: () => new Date(clock), idFactory: kind => `${kind === 'feedback' ? 'fb' : kind}-${String(++seq).padStart(3, '0')}` });
  const task = { agentType: 'x', taskType: 'frontend_ui', taskLabel: '前端/UI/Web', provider: 'example-frontend', modelId: 'example-fast-expert', effort: 'medium', metrics: { metricsAvailable: true, elapsedMs: 32000, totalTokens: 12345, inputTokens: 12000, outputTokens: 345, toolResults: 4, toolErrors: 1 }, retriesOrEscalations: { recoveries: 1, routes: [] } };
  const first = store.recordFeedback({ tags: ['slow'], raw: '太慢', note: '等太久', task }); const line = JSON.parse(fs.readFileSync(store.logFile, 'utf8').trim()); assert.equal(line.modelId, 'example-fast-expert'); assert.equal(line.effort, 'medium'); assert.equal(line.taskType, 'frontend_ui'); assert.deepEqual(line.tags, ['slow']); assert.equal(line.metrics.elapsedMs, 32000); assert.equal(line.metrics.totalTokens, 12345); assert.equal(first.state.slots.frontend_ui.persistent.economy, false);
  let g = guidanceFor(store.readState(), 'frontend_ui'); assert.equal(g.preferFastOnce, true); assert.equal(g.effortDelta, -1); assert.equal(g.economy, false);
  store.beginTask({ taskType: 'frontend_ui', agentId: 'a1', generation: 1 }); g = guidanceFor(store.readState(), 'frontend_ui'); assert.equal(g.pending.length, 0, 'one-shot consumed by exactly next task'); assert.equal(g.economy, false);
  clock += 3600000; const second = store.recordFeedback({ tags: ['slow'], raw: '还是太慢', task }); assert.equal(second.state.slots.frontend_ui.streaks.slow, 2); assert.equal(second.state.slots.frontend_ui.persistent.economy, true); g = guidanceFor(store.readState(), 'frontend_ui'); assert.equal(g.economy, true); assert.equal(g.preferFastOnce, true);
  store.beginTask({ taskType: 'frontend_ui', agentId: 'a2', generation: 1 }); g = guidanceFor(store.readState(), 'frontend_ui'); assert.equal(g.preferFastOnce, false); assert.equal(g.economy, true, 'economy persists until satisfaction/undo'); assert.ok(g.effortDelta <= -1);
  clock += 3600000; const sat = store.recordFeedback({ tags: ['satisfied'], raw: '很满意', task }); assert.equal(sat.state.slots.frontend_ui.persistent.economy, false); assert.equal(sat.state.slots.frontend_ui.reference.modelId, 'example-fast-expert'); assert.equal(sat.state.slots.frontend_ui.streaks.slow, 0);
  assert.equal(store.revoke(first.event.id).ok, true); assert.equal(guidanceFor(store.readState(), 'frontend_ui').pending.length, 0); assert.equal(store.revoke('fb-999').ok, false);
  const latest = store.revoke('上一条'); assert.equal(latest.ok, true); assert.equal(latest.event.target, sat.event.id); assert.equal(store.revoke('上一条').ok, true, 'the next latest active feedback becomes the target');
});

test('feedback store: quality once raises next task; consecutive quality proposes, explicit confirm makes safeguard persistent; notes do not break streaks', () => {
  let clock = Date.parse('2026-12-16T21:00:00+08:00'); let seq = 0; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fb2-')); const store = new FeedbackStore({ directory: dir, now: () => new Date(clock), idFactory: kind => `${kind === 'feedback' ? 'fb' : kind}-${++seq}` });
  const task = { taskType: 'math_reasoning', provider: 'example-math', modelId: 'example-reasoning-pro', effort: 'high', metrics: { metricsAvailable: true } };
  store.recordFeedback({ tags: ['quality_bad'], raw: '质量不行', task }); let g = guidanceFor(store.readState(), 'math_reasoning'); assert.equal(g.verifyOnce, true); assert.equal(g.effortDelta, 1);
  store.beginTask({ taskType: 'math_reasoning', agentId: 'a', generation: 1 }); g = guidanceFor(store.readState(), 'math_reasoning'); assert.equal(g.verifyOnce, false, 'one-shot consumed');
  store.recordFeedback({ tags: ['note'], raw: '备注：下次继续严格', task }); let state = store.readState(); assert.equal(state.slots.math_reasoning.streaks.quality, 1, 'note-only must not break consecutive streak'); assert.equal(state.slots.math_reasoning.pendingProposal, null);
  clock += 1000; store.recordFeedback({ tags: ['quality_bad'], raw: '逻辑不行', task }); state = store.readState(); const p = state.slots.math_reasoning.pendingProposal; assert.ok(p); assert.match(p.id, /^p-quality-math_reasoning-/); assert.equal(state.slots.math_reasoning.persistent.qualityBoost, false, 'must not auto-raise default before confirmation');
  let r = store.decide('这个提案', 'confirmed'); assert.equal(r.ok, true); assert.equal(r.proposal.id, p.id); state = store.readState(); assert.equal(state.slots.math_reasoning.persistent.qualityBoost, true); g = guidanceFor(state, 'math_reasoning'); assert.equal(g.qualityBoost, true); assert.ok(g.effortDelta >= 1);
  const firstSource = p.sources[0]; store.revoke(firstSource); state = store.readState(); assert.equal(state.slots.math_reasoning.confirmedQuality !== undefined, true, 'one active source still supports confirmed rule'); store.revoke(p.sources[1]); state = store.readState(); assert.equal(state.slots.math_reasoning.confirmedQuality, undefined, 'undoing all source feedback removes confirmed safeguard');
});

test('/fb command records real task metrics without model call, returns effect, undo works; summary auto-compacts every N and weekly', async () => {
  let clock = Date.parse('2026-12-16T21:00:00+08:00');
  const { ctx, control, feedbackDir } = await setup(p => { p.feedback.compactEvery = 2; }); try {
    const handler = ctx.commandsMap.get('fb').handler; assert.ok(handler);
    const descriptor = ctx.commandsMap.get('fb'); assert.ok(descriptor.input.hint.length <= 20, 'composer hint stays short'); assert.doesNotMatch(descriptor.input.hint, /撤销|确认|提案|id/i);
    const guide = handler({ agent: null, rawInput: '' }); assert.equal(guide.kind, 'success'); for (const expected of ['反馈小助手', '太慢 / 太贵', '质量不行 / 逻辑不行 / 跑偏', '步骤太绕 / 死循环', '很满意', '撤销上一条', '不调用模型', '/fb 拒绝']) assert.ok(guide.text.includes(expected), expected); assert.ok(!guide.text.includes('太慢|太贵'));
    const a = new FakeAgent('agent-fb', ctx); ctx.emit('agent/inbox/inserted', { agent: a, message: user('请用 React 和 Tailwind 做一个响应式落地页。') }); a.setStatus('running');
    ctx.emit('session/event', { id: a.id }, { type: 'turn/start', data: {} }); ctx.emit('session/event', { id: a.id }, { type: 'request/header', data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' } } } }); ctx.emit('session/event', { id: a.id }, { type: 'assistant/message', data: { usage: { inputTokens: 1000, outputTokens: 80, totalTokens: 1080 } } }); ctx.emit('session/event', { id: a.id }, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: false } } }); ctx.emit('session/event', { id: a.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    const before = a.selections.length; const reply = handler({ agent: a, rawInput: '太慢了，等了好久，备注：简单页面也等了很久' }); assert.equal(reply.kind, 'success'); assert.match(reply.text, /记下了：慢（前端\/UI\/Web）/); assert.match(reply.text, /deepseek-account \/ deepseek-flash @ low/); assert.match(reply.text, /1080 tokens/); assert.match(reply.text, /\/fb 撤销上一条/); assert.equal(a.selections.length, before, '/fb must not call model or select route'); assert.equal(a.followups.length, 0);
    const records = fs.readFileSync(path.join(feedbackDir, 'FEEDBACK_LOG.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse); assert.equal(records[0].metrics.totalTokens, 1080); assert.equal(records[0].metrics.metricsAvailable, true); assert.equal(records[0].metrics.toolResults, 1); assert.equal(records[0].taskType, 'frontend_ui'); assert.equal(records[0].modelId, 'deepseek-flash'); assert.equal(records[0].effort, 'low'); assert.ok(records[0].metrics.elapsedMs >= 0);
    // next auto task consumes one-shot and must choose DeepSeek (already default) with lowered actual effort off for medium→low→off.
    const b = new FakeAgent('agent-fb2', ctx); ctx.emit('agent/inbox/inserted', { agent: b, message: user('请用 React 和 Tailwind 做一个响应式落地页。') }); assert.equal(last(b).provider, 'deepseek-account'); assert.equal(last(b).effort ?? last(b).reasoningEffort, 'off'); const stateB = control.status().states.find(s => s.agentId === b.id); assert.deepEqual(stateB.preference.appliedFeedbackIds, [records[0].id]);
    const undo = handler({ agent: a, rawInput: '撤销上一条' }); assert.equal(undo.kind, 'success'); assert.ok(undo.text.includes(records[0].id)); assert.match(undo.text, /已撤销/);
    const pref = fs.readFileSync(path.join(feedbackDir, 'USER_PREFERENCES.md'), 'utf8'); assert.match(pref, /DSH_ROUTER_STATE/); assert.match(pref, /长期规则/);
    // second feedback reaches compactEvery=2; beginTask replays raw log and resets compaction debt.
    handler({ agent: a, rawInput: '很满意' }); let st = control.feedbackState(); assert.ok(st.feedbackSinceCompact >= 1); const c = new FakeAgent('agent-fb3', ctx); ctx.emit('agent/inbox/inserted', { agent: c, message: user('你好。') }); st = control.feedbackState(); assert.ok(st.feedbackSinceCompact < 2, 'automatic full re-summary at threshold');
  } finally { ctx.dispose(); }
});

test('changing only mapping effort hot-reloads next turn; invalid edits keep last valid map; pinned config remains ordinary account', async () => {
  const { ctx, configPath } = await setup(); try {
    const a = new FakeAgent('hot', ctx); ctx.emit('agent/inbox/inserted', { agent: a, message: user('请设计一个高并发分布式后端系统架构并分析。') }); assert.equal(last(a).reasoningEffort, 'medium');
    const edited = JSON.parse(fs.readFileSync(configPath, 'utf8')); edited.roles.code_backend_strong.effort.premium.hard = 'high'; fs.writeFileSync(configPath, JSON.stringify(edited, null, 2));
    const b = new FakeAgent('hot2', ctx); ctx.emit('agent/inbox/inserted', { agent: b, message: user('请设计一个高并发分布式后端系统架构并分析。') }); assert.equal(last(b).reasoningEffort, 'high');
    fs.writeFileSync(configPath, '{broken json'); const c = new FakeAgent('hot3', ctx); ctx.emit('agent/inbox/inserted', { agent: c, message: user('请设计一个高并发分布式后端系统架构并分析。') }); assert.equal(last(c).reasoningEffort, 'high');
  } finally { ctx.dispose(); }
});
