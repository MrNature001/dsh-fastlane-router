import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Lightweight, local-only feedback memory. No model is called here: parsing,
// aggregation and preference lookup are deterministic file operations.
export const FEEDBACK_TAGS = Object.freeze({
  slow: '慢',
  expensive: '贵',
  quality_bad: '质量差',
  off_track: '跑偏',
  deadloop: '死循环/步骤绕',
  satisfied: '满意',
  note: '仅备注',
});

export const DEFAULT_FEEDBACK_SETTINGS = Object.freeze({
  compactEvery: 20,
  repeatThreshold: 2,
  streakMaxAgeDays: 14,
  stepsOneShotMax: 12,
  stepsPersistentMax: 8,
});

const NEGATIVE = ['slow', 'expensive', 'quality', 'steps'];
const CATEGORY = { slow: 'slow', expensive: 'expensive', quality_bad: 'quality', off_track: 'quality', deadloop: 'steps' };
const STATE_RE = /<!--\s*DSH_ROUTER_STATE:\s*(\{[\s\S]*?\})\s*-->/u;

const TEXT_PATTERNS = [
  ['deadloop', /死循环|步骤太绕|太绕|绕圈|兜圈|反复(?:重试|操作|执行)|重复(?:操作|步骤)|循环(?:了|执行)|太麻烦|太繁琐|太折腾|来回折腾|一直重复|反复折腾/u],
  ['slow', /太慢|很慢|好慢|慢死|太久了|等太久|等很久|速度慢|响应慢|慢(?:了|啊|呀|$)/u],
  ['expensive', /太贵|很贵|贵了|太烧钱|成本高|花费高|省钱|便宜点|烧钱|贵(?:啊|呀|$)/u],
  ['off_track', /跑偏|偏题|答非所问|没按要求|不符合要求|没理解|理解错/u],
  ['quality_bad', /质量不行|质量差|质量不好|结果不满意|不满意|逻辑不行|逻辑差|逻辑混乱|答错|做错|不对|不严谨|不准确|胡编|胡说|乱说|错误太多|不太好|不够好|没做好|结果不行|不靠谱|太粗糙|思路不对/u],
  ['satisfied', /很满意|非常满意|满意|非常棒|太棒了|很棒|很好|挺好|不错|好评|点赞|干得漂亮|完美|赞/u],
];

export function normalizeFeedbackText(rawInput) {
  return String(rawInput ?? '').replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

export function parseFeedbackCommand(rawInput) {
  const raw = normalizeFeedbackText(rawInput);
  if (!raw || /^(?:帮助|help|用法|说明|指南|怎么用|示例|菜单|\?|？)$/iu.test(raw)) return { action: 'help' };
  let m = raw.match(/^(?:撤销|撤回|删除)(?:\s*([A-Za-z0-9._:\-\u4e00-\u9fff]+))?$/u);
  if (m) return { action: 'revoke', target: m[1] || '上一条' };
  m = raw.match(/^(?:确认|同意)(?:\s*([A-Za-z0-9._:\-\u4e00-\u9fff]+))?$/u);
  if (m) return { action: 'confirm', target: m[1] || '这个提案' };
  m = raw.match(/^(?:拒绝|不同意|驳回)(?:\s*([A-Za-z0-9._:\-\u4e00-\u9fff]+))?$/u);
  if (m) return { action: 'reject', target: m[1] || '这个提案' };
  if (/^(?:汇总|重算|刷新偏好|重建)$/u.test(raw)) return { action: 'rebuild' };
  const noteOnly = raw.match(/^备注[:：\s]*(.*)$/u);
  if (noteOnly) return { action: 'record', tags: ['note'], note: noteOnly[1] || raw, raw };
  const tags = [];
  let remaining = raw;
  for (const [tag, pattern] of TEXT_PATTERNS) {
    if (tag === 'satisfied') {
      // "不满意" is a complaint, not satisfaction.
      const scrubbed = remaining.replace(/不满意/gu, '');
      if (pattern.test(scrubbed) && !tags.some(t => ['slow', 'expensive', 'quality_bad', 'off_track', 'deadloop'].includes(t))) tags.push('satisfied');
    } else if (pattern.test(remaining)) tags.push(tag);
  }
  if (tags.length === 0) return { action: 'record', tags: ['note'], note: raw, raw };
  const remark = raw.replace(/^.*?备注[:：]?\s*/u, '').trim();
  return { action: 'record', tags, note: remark && remark !== raw ? remark.slice(0, 240) : raw.slice(0, 240), raw };
}

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function emptySlot() {
  return {
    streaks: { slow: 0, expensive: 0, quality: 0, steps: 0 },
    streakIds: { slow: [], expensive: [], quality: [], steps: [] },
    satisfiedStreak: 0,
    qualityCount: 0,
    tokens: [],
    persistent: { economy: false, qualityBoost: false, planFirst: false, lowSteps: false },
    reference: null,
    lastFeedbackAt: null,
    lastAppliedAt: null,
    lastEffect: null,
  };
}

export function initialState(now = new Date()) {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    weekKey: isoWeekKey(now),
    lastCompactedAt: now.toISOString(),
    feedbackSinceCompact: 0,
    totalFeedback: 0,
    activeFeedback: 0,
    slots: {},
    decisions: {},
  };
}

function ensureSlot(state, slot) {
  if (!state.slots[slot]) state.slots[slot] = emptySlot();
  return state.slots[slot];
}

function recompute(state, settings) {
  for (const [slot, s] of Object.entries(state.slots)) {
    const autoEconomy = s.streaks.slow >= settings.repeatThreshold || s.streaks.expensive >= settings.repeatThreshold;
    const confirmedQuality = s.confirmedQuality !== undefined;
    s.persistent = {
      economy: autoEconomy,
      qualityBoost: confirmedQuality,
      planFirst: s.streaks.steps >= settings.repeatThreshold,
      lowSteps: s.streaks.steps >= settings.repeatThreshold || s.streaks.slow >= settings.repeatThreshold || s.streaks.expensive >= settings.repeatThreshold,
    };
    s.pendingProposal = null;
    if (s.streaks.quality >= settings.repeatThreshold && !confirmedQuality) {
      const id = `p-quality-${slot}-${s.qualityCount}`;
      const status = state.decisions[id]?.decision;
      if (status !== 'rejected' && status !== 'confirmed') {
        s.pendingProposal = {
          id, kind: 'quality_boost', slot,
          reason: `该槽位连续 ${s.streaks.quality} 次反馈质量/逻辑问题`,
          recommendation: confirmedQuality ? '' : '确认后：该槽位长期提高质量保障（提示词要求更严谨检查；DeepSeek 起步 effort 升一档；普通任务也优先终审模型，但不突破禁止 xhigh/max 的上限）。',
          sources: [...s.streakIds.quality],
        };
      }
    }
  }
  state.updatedAt = state.updatedAt || new Date().toISOString();
  return state;
}

export function guidanceFor(state, slot) {
  const s = state.slots?.[slot];
  if (!s) return { pending: [], preferFastOnce: false, verifyOnce: false, effortDelta: 0, economy: false, qualityBoost: false, planFirst: false, lowSteps: false, maxStepsOneShot: null, reference: null };
  const pending = [...s.tokens];
  const sumDelta = pending.reduce((n, t) => n + (t.effortDelta || 0), 0);
  const economy = s.persistent.economy;
  const qualityBoost = s.persistent.qualityBoost;
  let effortDelta = Math.max(-2, Math.min(2, sumDelta)) - (economy ? 1 : 0) + (qualityBoost ? 1 : 0);
  effortDelta = Math.max(-2, Math.min(2, effortDelta));
  const oneShotSteps = pending.filter(t => Number.isInteger(t.maxSteps)).map(t => t.maxSteps);
  return {
    pending,
    preferFastOnce: pending.some(t => t.preferFast),
    verifyOnce: pending.some(t => t.verify),
    effortDelta,
    economy,
    qualityBoost,
    planFirst: s.persistent.planFirst || pending.some(t => t.planFirst),
    lowSteps: s.persistent.lowSteps,
    maxStepsOneShot: oneShotSteps.length ? Math.min(...oneShotSteps) : null,
    satisfiedStreak: s.satisfiedStreak,
    reference: s.reference,
  };
}

function applyFeedback(state, event, settings, activeCount) {
  state.totalFeedback = (state.totalFeedback || 0) + 1;
  state.feedbackSinceCompact = (state.feedbackSinceCompact || 0) + 1;
  // Feedback recorded without a task snapshot is still evidence, but it has
  // no capability slot to tune. Never create a phantom "null" slot.
  if (typeof event.taskType !== 'string' || event.taskType.length === 0) {
    state.activeFeedback = activeCount;
    state.updatedAt = event.ts;
    return;
  }
  const s = ensureSlot(state, event.taskType);
  const t = Date.parse(event.ts);
  const prior = Date.parse(s.lastFeedbackAt || '') || 0;
  const within = prior > 0 && t - prior <= settings.streakMaxAgeDays * 86400000;
  const cats = new Set((event.tags || []).map(tag => CATEGORY[tag]).filter(Boolean));
  if (event.tags?.includes('satisfied')) {
    for (const k of NEGATIVE) { s.streaks[k] = 0; s.streakIds[k] = []; }
    s.satisfiedStreak = within ? s.satisfiedStreak + 1 : 1;
    s.tokens = [];
    s.reference = { provider: event.provider ?? null, modelId: event.modelId ?? null, effort: event.modelEffort ?? event.effort ?? null, at: event.ts };
  } else if (cats.size > 0) {
    s.satisfiedStreak = 0;
    for (const k of NEGATIVE) {
      if (cats.has(k)) {
        s.streaks[k] = (within ? s.streaks[k] : 0) + 1;
        s.streakIds[k] = (within ? s.streakIds[k] : []).concat(event.id).slice(-10);
      } else {
        s.streaks[k] = 0;
        s.streakIds[k] = [];
      }
    }
    if (cats.has('quality')) s.qualityCount = (s.qualityCount || 0) + 1;
    const token = { id: event.id, at: event.ts, preferFast: false, verify: false, effortDelta: 0, planFirst: false, maxSteps: null };
    if (cats.has('slow') || cats.has('expensive')) { token.preferFast = true; token.effortDelta -= 1; }
    if (cats.has('quality')) { token.verify = true; token.effortDelta += 1; }
    if (cats.has('steps')) { token.planFirst = true; token.maxSteps = settings.stepsOneShotMax; }
    s.tokens.push(token);
  }
  s.lastFeedbackAt = event.ts;
  state.activeFeedback = activeCount;
  state.updatedAt = event.ts;
}

function applyApplication(state, event) {
  const s = ensureSlot(state, event.taskType);
  const consumed = new Set(event.consumed || []);
  s.tokens = s.tokens.filter(t => !consumed.has(t.id));
  s.lastAppliedAt = event.ts;
  s.lastEffect = event.effect || null;
  state.updatedAt = event.ts;
}

export class FeedbackStore {
  constructor({ directory, settings = {}, now = () => new Date(), idFactory } = {}) {
    if (!directory) throw new Error('FeedbackStore: directory is required');
    this.dir = directory;
    this.settings = { ...DEFAULT_FEEDBACK_SETTINGS, ...settings };
    this.now = now;
    this.idFactory = idFactory || (kind => `${kind === 'feedback' ? 'fb' : kind}-${this.now().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`);
    this.logFile = path.join(directory, 'FEEDBACK_LOG.jsonl');
    this.prefsFile = path.join(directory, 'USER_PREFERENCES.md');
    this.policyFile = path.join(directory, 'FEEDBACK_POLICY.md');
  }

  ensure() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(this.logFile)) fs.writeFileSync(this.logFile, '', 'utf8');
    if (!fs.existsSync(this.prefsFile)) this.writeState(initialState(this.now()));
  }

  readEvents() {
    this.ensure();
    return fs.readFileSync(this.logFile, 'utf8').split(/\r?\n/u).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  }

  append(event) {
    this.ensure();
    fs.appendFileSync(this.logFile, JSON.stringify(event) + '\n', 'utf8');
    return event;
  }

  readState() {
    this.ensure();
    try {
      const text = fs.readFileSync(this.prefsFile, 'utf8');
      const m = text.match(STATE_RE);
      if (m) {
        const parsed = JSON.parse(m[1]);
        if (parsed.version === 1) return parsed;
      }
    } catch {}
    return this.rebuildFromLog();
  }

  writeState(state) {
    fs.mkdirSync(this.dir, { recursive: true });
    const stamp = this.now().toISOString();
    state.updatedAt = stamp;
    recompute(state, this.settings);
    const json = JSON.stringify(state);
    const rows = [];
    for (const [slot, s] of Object.entries(state.slots)) {
      if (!s.lastFeedbackAt) continue;
      const p = s.persistent;
      const auto = [p.economy ? '省流优先Fast' : '', p.planFirst ? '先计划' : '', p.lowSteps ? '收紧步数' : ''].filter(Boolean).join('、') || '保持默认';
      const tokens = s.tokens.length ? s.tokens.map(t => `${t.preferFast ? '回Fast/降档' : t.verify ? '严谨复核/升档' : t.planFirst ? '计划优先/限步' : '观察'}`).join('；') : '无';
      rows.push(`| \`${slot}\` | ${s.streaks.slow}/${s.streaks.expensive}/${s.streaks.quality}/${s.streaks.steps} | ${auto} | ${p.qualityBoost ? '已确认质量保障增强' : '未确认'} | ${tokens} | ${s.reference ? `\`${s.reference.modelId ?? '未知'}@${s.reference.effort ?? '?'}\`` : '—'} |`);
    }
    const pending = Object.values(state.slots).map(s => s.pendingProposal).filter(Boolean);
    const md = [
      '# USER_PREFERENCES.md — 自动路由长期偏好',
      '',
      `<!-- DSH_ROUTER_STATE: ${json} -->`,
      '',
      `更新：${stamp}；原始反馈有效 ${state.activeFeedback ?? 0} 条；距上次全量归纳 ${state.feedbackSinceCompact ?? 0}/${this.settings.compactEvery} 条；ISO 周 ${state.weekKey}。`,
      '',
      '## 长期规则（只写结论）',
      '- 默认且唯一自动使用的 DeepSeek 模型是当前快路径映射的 Flash；不再自动切到其他 DeepSeek 账号模型。DeepSeek 不贵，任务判定为较难/复杂（hard/extreme）或明确提示可能较难时可直接用 max；非 DeepSeek 仍不先用、不默认设 xhigh/max，只在复杂、关键终审或 DeepSeek 失败时升级。',
      '- “太慢/太贵”一次：该槽位下个自动任务优先 DeepSeek 并降一档；连续 2 次：该槽位进入省流模式，暂不主动升专家，直到“很满意”或撤销原反馈。',
      '- “质量不行/逻辑不行/跑偏”：下个同类任务升一档并优先强模型严谨复核；连续 2 次只生成提案，须 `/fb 确认 <提案编号>` 才成为长期默认。',
      '- “步骤太绕/死循环”：下个任务先计划并限制步数；同类再次出现则先计划、收紧步数成为该槽位长期约束。',
      '- “很满意”：清零负向连续计数并保留当前模型/档位为参考，不擅自把非 DeepSeek 改成默认首选。',
      '- 非 DeepSeek 超时、卡住、报错：立即回退 DeepSeek；GUI 的 Gemini 只做复杂规划/异常分析，不参与多步点屏。',
      '',
      '## 槽位计数（负向连续次数：慢/贵/质量/步骤）',
      '| 槽位 | 连续计数 | 自动约束 | 长期质量保障 | 下次一次性调整 | 最近满意参考 |',
      '|---|---|---|---|---|---|',
      ...(rows.length ? rows : ['| — | — | — | — | — | — |']),
      '',
      '## 待你确认的提案',
      ...(pending.length ? pending.map(p => `- \`${p.id}\`：${p.reason}。${p.recommendation} 同意请输入 \`/fb 确认 ${p.id}\`；拒绝请输入 \`/fb 拒绝 ${p.id}\`。`) : ['- 无']),
      '',
      '> 机器读取提示：新任务只解析本文件的 `DSH_ROUTER_STATE` 结构化摘要，不读原始日志；原始日志只在收到反馈、撤销、强制重算，或满 20 条/新 ISO 周首次使用时回放。',
      '',
    ].join('\n');
    fs.writeFileSync(this.prefsFile, md, 'utf8');
    return state;
  }

  rebuildFromLog() {
    const stamp = this.now();
    const events = this.readEvents();
    const revoked = new Set(events.filter(e => e.kind === 'revocation').map(e => e.target));
    const activeIds = new Set(events.filter(e => e.kind === 'feedback' && !revoked.has(e.id)).map(e => e.id));
    const state = initialState(stamp);
    state.decisions = {};
    for (const e of events) {
      if (e.kind === 'feedback' && !revoked.has(e.id)) applyFeedback(state, e, this.settings, activeIds.size);
      else if (e.kind === 'application') applyApplication(state, e);
      else if (e.kind === 'decision') state.decisions[e.proposalId] = { decision: e.decision, slot: e.slot, sources: e.sources || [], at: e.ts };
    }
    for (const [id, d] of Object.entries(state.decisions)) {
      if (d.decision === 'confirmed' && d.slot && d.sources.some(src => activeIds.has(src))) {
        ensureSlot(state, d.slot).confirmedQuality = { proposalId: id, sources: d.sources, at: d.at };
      }
    }
    state.activeFeedback = activeIds.size;
    state.feedbackSinceCompact = 0;
    state.weekKey = isoWeekKey(stamp);
    state.lastCompactedAt = stamp.toISOString();
    return this.writeState(state);
  }

  maybeCompact(state) {
    const week = isoWeekKey(this.now());
    if ((state.feedbackSinceCompact || 0) >= this.settings.compactEvery || state.weekKey !== week) return this.rebuildFromLog();
    return state;
  }

  beginTask({ taskType, agentId, generation, pinned = false }) {
    let state = this.maybeCompact(this.readState());
    const guidance = guidanceFor(state, taskType);
    let applied = [];
    if (!pinned && guidance.pending.length > 0) {
      const effect = {
        ...(guidance.preferFastOnce ? { preferFast: true } : {}),
        ...(guidance.verifyOnce ? { verify: true } : {}),
        effortDelta: guidance.effortDelta,
        ...(guidance.planFirst ? { planFirst: true } : {}),
        ...(guidance.economy ? { economy: true } : {}),
        ...(guidance.qualityBoost ? { qualityBoost: true } : {}),
        ...(guidance.maxStepsOneShot !== null ? { maxSteps: guidance.maxStepsOneShot } : {}),
      };
      const evt = { kind: 'application', id: this.idFactory('application'), ts: this.now().toISOString(), taskKey: `${agentId}:${generation}`, agentId, taskType, consumed: guidance.pending.map(t => t.id), effect };
      this.append(evt);
      applyApplication(state, evt);
      state.weekKey = isoWeekKey(this.now());
      this.writeState(state);
      applied = [...evt.consumed];
    }
    return { guidance, applied, state };
  }

  recordFeedback({ tags, note = '', raw = '', task = {} }) {
    let state = this.maybeCompact(this.readState());
    const stamp = this.now();
    const event = {
      kind: 'feedback', id: this.idFactory('feedback'), ts: stamp.toISOString(), tags,
      tagLabels: tags.map(t => FEEDBACK_TAGS[t] || t), raw: normalizeFeedbackText(raw).slice(0, 400), note: String(note || '').slice(0, 240),
      sessionId: task.agentId ?? null, taskType: task.taskType ?? null, taskLabel: task.taskLabel ?? null,
      provider: task.provider ?? null, modelId: task.modelId ?? null, effort: task.effort ?? null,
      metrics: task.metrics ?? { metricsAvailable: false },
      retriesOrEscalations: task.retriesOrEscalations ?? { recoveries: 0, toolEscalations: 0, fallbacks: 0, routes: [] },
    };
    // Note-only feedback is raw evidence but does not create or break streaks.
    this.append(event);
    state = this.applyRecordedFeedback(state, event);
    state.weekKey = isoWeekKey(stamp);
    const saved = this.writeState(state);
    return { event, state: saved };
  }

  applyRecordedFeedback(state, event) {
    if (event.tags?.length === 1 && event.tags[0] === 'note') {
      state.totalFeedback = (state.totalFeedback || 0) + 1;
      state.feedbackSinceCompact = (state.feedbackSinceCompact || 0) + 1;
      state.activeFeedback = (state.activeFeedback || 0) + 1;
      if (event.taskType) {
        const s = ensureSlot(state, event.taskType);
        s.lastFeedbackAt = s.lastFeedbackAt || event.ts;
      }
      state.updatedAt = event.ts;
      return state;
    }
    const active = (state.activeFeedback || 0) + 1;
    applyFeedback(state, event, this.settings, active);
    return state;
  }

  revoke(target) {
    let state = this.readState();
    let events;
    if (['上一条', '刚才', '最近', '最近一条', '刚才那条', '它'].includes(target)) {
      events = this.readEvents();
      const revoked = new Set(events.filter(e => e.kind === 'revocation').map(e => e.target));
      const latest = events.filter(e => e.kind === 'feedback' && !revoked.has(e.id)).at(-1);
      if (!latest) return { ok: false, error: '现在还没有可以撤销的反馈。' };
      target = latest.id;
    }
    const active = Object.values(state.slots).some(s => s.tokens.some(t => t.id === target) || s.streakIds && Object.values(s.streakIds).some(a => a.includes(target)));
    // IDs already consumed or part of a cleared streak are still present in raw log; rebuild handles them too.
    const exists = (events || this.readEvents()).some(e => e.kind === 'feedback' && e.id === target);
    if (!exists) return { ok: false, error: `找不到这条反馈。可以直接输入 /fb 撤销上一条。` };
    const evt = { kind: 'revocation', id: this.idFactory('revocation'), ts: this.now().toISOString(), target };
    this.append(evt);
    state = this.rebuildFromLog();
    return { ok: true, state, wasActive: active, event: evt };
  }

  decide(target, decision) {
    let state = this.readState();
    const proposals = Object.values(state.slots).map(s => s.pendingProposal).filter(Boolean);
    if (['这个提案', '最近', '最近一个', '它'].includes(target)) {
      if (proposals.length === 0) return { ok: false, error: '现在没有等你确认的提案。' };
      if (proposals.length > 1) return { ok: false, error: `现在有 ${proposals.length} 个待确认提案，请写具体编号：${proposals.map(p => p.id).join('、')}` };
      target = proposals[0].id;
    }
    const p = proposals.find(x => x.id === target);
    if (!p) return { ok: false, error: '没有找到这个待确认提案（可能已处理、被拒绝或已失效）。' };
    const evt = { kind: 'decision', id: this.idFactory('decision'), ts: this.now().toISOString(), proposalId: target, decision, slot: p.slot, kindOfProposal: p.kind, sources: p.sources };
    this.append(evt);
    state.decisions[target] = { decision, slot: p.slot, sources: p.sources, at: evt.ts };
    if (decision === 'confirmed') ensureSlot(state, p.slot).confirmedQuality = { proposalId: target, sources: p.sources, at: evt.ts };
    this.writeState(state);
    return { ok: true, state, proposal: p, event: evt };
  }

  rebuild() { return this.rebuildFromLog(); }
}
