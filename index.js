/**
 * turn-budget —— 单轮预算：在预算内把结果产出来。
 *
 * 设计要点（这一版与“到点直接 reject”的做法相反）：
 *
 *   { kind: 'reject' } 在 DSH 里的语义是把该轮判定为 blocked —— 会话直接中断，
 *   用户什么也拿不到。把它当预算工具就是在制造静默失败。所以本插件分两档：
 *
 *   1) 预警收尾（soft* 到达时）：
 *      通过 `agent/pre-step` 往本步注入一条“立即收尾”的开发者消息，
 *      让模型在剩余步数内把已有发现写成结论，而不是继续探索。
 *      这是主手段——正常情况下用户拿到的是完整的收尾产出。
 *
 *   2) 硬兜底（hard* 到达时）：
 *      仅在模型无视收尾指令时才会命中，保证不会无限跑。
 *      命中后同样先注入“无可再调用，立刻输出最终答复”，
 *      对工具调用返回 deny（拒绝这一次调用，不中断整轮）。
 *
 * 所有上限都声明为 volatile：在「插件 → 已安装 → 本插件 → 配置」里改完即时生效，
 * 不需要重启，也不需要重挂载插件。
 */

import { randomUUID } from 'node:crypto';

import Schema from '@deepseek-ai/schemastery';

const name = 'turn-budget';

/**
 * 构造一条注入用的消息。
 *
 * 两件事都必须对，否则整轮会以 error 结束：
 *
 * 1) **role 必须是 `user`。** agent-loop 把 `decision.messages` 里的每条消息
 *    一律按 `user/message` 事件写进会话日志，不看消息自己的 role。而会话校验
 *    （dsh-session 的 validateSessionEventData）要求
 *    `developer/message` 与 `role === 'developer'` 同时成立，
 *    于是 developer 消息一进日志就抛
 *    "developer/message and developer role must occur together"。
 *    官方 agent-instructions 插件同样走 createUserMessage，原因就在这里。
 *
 * 2) **不 import @deepseek-ai/dsh-llm。** 本插件以 `link:` 安装时包目录在
 *    Harness 的 node_modules 之外，那些内部包解析不到，插件会在 import
 *    阶段就激活失败。createMessage 的实现只是「补一个随机 id 再深冻结」，
 *    这里等价复刻。
 */
function createBudgetMessage(input) {
  const message = { ...input, role: 'user', id: randomUUID() };
  const seen = new WeakSet();
  const stack = [message];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    Object.freeze(node);
    for (const key of Object.keys(node)) stack.push(node[key]);
  }
  return message;
}

/** 可调字段的规范顺序；配置页与读取逻辑共用。 */
const FIELDS = [
  'softSteps',
  'hardSteps',
  'softTokens',
  'hardTokens',
  'softToolCalls',
  'maxToolCallsPerTurn',
];

const DEFAULTS = {
  softSteps: 15,
  hardSteps: 25,
  softToolCalls: 20,
  maxToolCallsPerTurn: 30,
  softTokens: 500_000,
  hardTokens: 1_000_000,
};

const Config = Schema.object({
  softSteps: Schema.number()
    .default(DEFAULTS.softSteps)
    .min(1)
    .step(1)
    .description('到达该步数时注入“开始收尾”提醒。')
    .volatile(),
  hardSteps: Schema.number()
    .default(DEFAULTS.hardSteps)
    .min(1)
    .step(1)
    .description('该轮步数硬上限，仅在模型无视收尾提醒时命中。')
    .volatile(),
  softTokens: Schema.number()
    .default(DEFAULTS.softTokens)
    .min(1)
    .step(1)
    .description('本轮累计 token 达到该值时注入收尾提醒。')
    .volatile(),
  hardTokens: Schema.number()
    .default(DEFAULTS.hardTokens)
    .min(1)
    .step(1)
    .description('本轮累计 token 硬上限。')
    .volatile(),
  softToolCalls: Schema.number()
    .default(DEFAULTS.softToolCalls)
    .min(1)
    .step(1)
    .description('工具调用到达该值时提醒收尾。')
    .volatile(),
  maxToolCallsPerTurn: Schema.number()
    .default(DEFAULTS.maxToolCallsPerTurn)
    .min(1)
    .step(1)
    .description('单轮工具调用硬上限，超出只拒绝这一次调用。')
    .volatile(),
});

/** volatile 字段是带 `get()` 的引用对象；普通调用方给的是数字。两种都读。 */
function readNumber(source, key) {
  const raw = source?.[key];
  const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) return Math.floor(value);
  return DEFAULTS[key];
}

function assertLimit(field, value) {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name}: ${field} 必须是正整数，收到 ${String(value)}`);
  }
}

/**
 * 校验一份**纯数字**配置（配置页保存前的兜底，以及单元测试用）。
 * 软硬阈值填反不再抛错——运行时会夹紧，界面会拦下；这里只查类型。
 */
function validateConfig(config) {
  for (const field of FIELDS) {
    const raw = config?.[field];
    if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') continue;
    assertLimit(field, raw);
  }
}

/**
 * 取当前生效的上限。软阈值一律夹到硬上限之下，
 * 这样即使有人在配置里填反了，收尾提醒也一定早于刹车出现。
 *
 * 硬上限为 1 时没有「提醒窗口」可用（`hard - 1` 会落成 0，夹紧后反而等于
 * 硬上限本身，提醒和刹车撞在同一步）。这种退化配置下把软阈值置 0 表示
 * **关闭该档**，由调用方用 `> 0` 判断，而不是制造一个永远无法先于刹车
 * 出现的伪提醒。
 */
function clampSoft(soft, hard) {
  const room = hard - 1;
  if (room < 1) return 0;
  return Math.min(Math.max(1, Math.floor(soft)), room);
}

function limitsFrom(source) {
  const hardSteps = readNumber(source, 'hardSteps');
  const hardTokens = readNumber(source, 'hardTokens');
  const maxToolCallsPerTurn = readNumber(source, 'maxToolCallsPerTurn');
  return {
    softSteps: clampSoft(readNumber(source, 'softSteps'), hardSteps),
    hardSteps,
    softTokens: clampSoft(readNumber(source, 'softTokens'), hardTokens),
    hardTokens,
    softToolCalls: clampSoft(readNumber(source, 'softToolCalls'), maxToolCallsPerTurn),
    maxToolCallsPerTurn,
  };
}

/**
 * 单次 usage 折算成 token 数，口径统一为「输入 + 输出」。
 *
 * 这里必须和 `usage.totalTokens` 的口径对齐：多数网关的 totalTokens 就是
 * input + output，而 inputTokens 已经包含缓存命中的部分（OpenAI 系的
 * `prompt_tokens` 含 `cached_tokens`）。之前 fallback 分支额外叠加了
 * cacheRead/cacheWrite，等于把缓存算了两遍——同一个插件换个 provider，
 * 同样的阈值就会在不同时刻触发，预算完全不可预测。
 *
 * 只有在 inputTokens 缺失（为 0）时才退而用缓存字段充当输入，避免
 * 「只报了缓存、没报输入」的 provider 被算成 0。
 */
function usageTotal(usage) {
  if (usage === undefined || usage === null) return 0;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) return usage.totalTokens;
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0;
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0;
  const inputTotal = input > 0 ? input : cacheRead + cacheWrite;
  return inputTotal + output;
}

/** 只统计当前轮的 token；同一 step 的 usage 只取一次，防止重复累加。 */
function providerTokensForTurn(events, turn) {
  const usageByStep = new Map();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === 'turn/start' && event.data?.turn === turn) break;
    if (event.type === 'assistant/message' && event.data?.turn === turn && event.data.usage !== undefined) {
      const step = event.data.step;
      if (!usageByStep.has(step)) usageByStep.set(step, event.data.usage);
    }
  }
  let total = 0;
  for (const usage of usageByStep.values()) total += usageTotal(usage);
  return total;
}

function openTurn(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'turn/start') return event.data?.turn;
    if (event?.type === 'turn/end') return undefined;
  }
  return undefined;
}

/** 收尾提醒文案：要求写成结论，而不是继续找证据。 */
function softNotice(remainingSteps, reasons) {
  return [
    `[预算提醒] 本轮的预算即将用尽，剩余可用步数约 ${remainingSteps} 步。`,
    ...reasons.map((line) => `- ${line}`),
    '',
    '请在剩余步数内完成收尾，不要再开始新的调查或读取新文件：',
    '1. 先用已有证据给出结论——已确认什么、还差什么、建议怎么处理；',
    '2. 明确标出哪些判断有实证支持，哪些是未经验证的推测；',
    '3. 若确有未完成项，把它们写成“下一步建议”交给用户，而不是继续执行。',
    '',
    '直接输出最终答复。',
  ].join('\n');
}

function hardNotice(reasons) {
  return [
    '[预算上限] 本轮预算已到上限，不能再继续执行。',
    ...reasons.map((line) => `- ${line}`),
    '',
    '请立刻基于现有信息输出最终答复：结论、依据、未完成项与建议。',
    '不要再调用任何工具，也不要再请求读取。',
  ].join('\n');
}

/** 构造一条注入用的消息（role 必须是 user，见文件顶部说明）。 */
function budgetMessage(text) {
  return createBudgetMessage({
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'notice' },
  });
}

/**
 * 硬上限判定：步数与 token 两条线，任一触发即到顶。
 *
 * `agent/pre-step` 与 `tools/pre-execute` 共用这一份，
 * 否则就会出现「pre-step 说已到顶、工具却照常放行」的自相矛盾。
 *
 * 边界统一用 `>=`：`hardSteps: 25` 表示「本轮最多用 25 步」，
 * 第 25 步即进入收尾。早先用 `>` 会多放一步，和软档的 `>=` 也不对称。
 */
function hardReasons(budget, step, usedTokens) {
  const reasons = [];
  if (step >= budget.hardSteps) reasons.push(`本轮已到 ${budget.hardSteps} 步硬上限（当前第 ${step} 步）`);
  if (usedTokens >= budget.hardTokens) {
    reasons.push(`本轮已用 ${usedTokens} tokens，达到 ${budget.hardTokens} 硬上限`);
  }
  return reasons;
}

/**
 * 取该轮当前步数。工具钩子拿不到 step，只能从事件里推：
 * 本轮 `assistant/message` 里出现过的最大 step 即当前步。
 */
function currentStepForTurn(events, turn) {
  let step = 0;
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue;
    if (event.data?.turn !== turn) continue;
    if (typeof event.data.step === 'number' && event.data.step > step) step = event.data.step;
  }
  return step;
}

function apply(ctx, config) {
  // 不要在这里抛错：apply 抛异常会让整个 bundle 激活失败，
  // 用户只是把 YAML 里的数字填错，却会连带插件页消失、也无从改回来。
  // readNumber 已经会把非法值回落成默认值，这里只留一条警告。
  try {
    validateConfig(config);
  } catch (error) {
    ctx.logger?.warn?.(`${name}: 配置校验未通过，非法项将回落到默认值 —— ${error instanceof Error ? error.message : String(error)}`);
  }

  const ledgers = new WeakMap();
  /** 每次用时重新读，配置页改完立刻生效。 */
  const limits = () => limitsFrom(config);

  function ledgerFor(agent, turn) {
    const current = ledgers.get(agent);
    if (current !== undefined && current.turn === turn) return current;
    const created = {
      turn,
      admittedToolCalls: 0,
      softNotified: false,
      toolPressure: false,
      hardNotified: false,
      /** 本轮的 token 折叠缓存；事件只增不减，按长度记即可。 */
      tokenCache: { length: -1, total: 0 },
    };
    ledgers.set(agent, created);
    return created;
  }

  function eventsOf(agent) {
    const session = agent?.session;
    if (session === undefined || typeof session.snapshotEvents !== 'function') return undefined;
    return session.snapshotEvents();
  }

  /**
   * 本轮 token 用量。两个钩子都要用，且每步会各算一次，
   * 这里按「本轮 + 事件长度」缓存，避免对上千条事件反复全量折叠。
   */
  function tokensForTurn(events, turn, ledger) {
    if (ledger.tokenCache.length === events.length) return ledger.tokenCache.total;
    const total = providerTokensForTurn(events, turn);
    ledger.tokenCache = { length: events.length, total };
    return total;
  }

  /** 把提醒追加到本步已认领消息的末尾——保留原 decision 的其余字段。 */
  function withNotice(decision, text) {
    if (decision.kind !== 'enter') return decision;
    const messages = Array.isArray(decision.messages) ? decision.messages : [];
    return { ...decision, messages: [...messages, budgetMessage(text)] };
  }

  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const budget = limits();
    const ledger = ledgerFor(agent, turn);
    const events = eventsOf(agent);
    const usedTokens = events === undefined ? 0 : tokensForTurn(events, turn, ledger);

    const reasons = hardReasons(budget, step, usedTokens);

    if (reasons.length > 0) {
      // 给模型最后一次输出机会：本步放行，但只允许产出最终答复。
      if (!ledger.hardNotified) {
        ledger.hardNotified = true;
        ctx.logger?.warn?.(`${name}: 第 ${turn} 轮触发硬上限（第 ${step} 步 / ${usedTokens} tokens），要求立即收尾`);
        const decision = await next();
        return withNotice(decision, hardNotice(reasons));
      }
      ctx.logger?.warn?.(`${name}: 第 ${turn} 轮硬上限后仍未收尾，终止该轮`);
      return { kind: 'reject', reason: `${name}: 本轮已达预算上限（${reasons.join('；')}），且上一轮提醒后仍未收尾。` };
    }

    // ── 预警档：注入收尾指令，这是常规路径 ──
    const remaining = Math.max(0, budget.hardSteps - step);
    const reasonLines = [];
    let soft = false;
    // 软阈值被夹成 0 表示该档不可用（硬上限太小，没有提醒窗口）。
    if (budget.softSteps > 0 && step >= budget.softSteps && !ledger.softNotified) {
      soft = true;
      reasonLines.push(`已进行 ${step} 步`);
    }
    if (budget.softTokens > 0 && usedTokens >= budget.softTokens && !ledger.softNotified) {
      soft = true;
      reasonLines.push(`已用 ${usedTokens} tokens`);
    }
    if (ledger.toolPressure && !ledger.softNotified) {
      soft = true;
      reasonLines.push(`工具调用已用 ${ledger.admittedToolCalls}/${budget.maxToolCallsPerTurn} 次`);
    }

    const decision = await next();
    if (soft) {
      ledger.softNotified = true;
      ctx.logger?.info?.(`${name}: 第 ${turn} 轮注入收尾提醒（第 ${step} 步）`);
      return withNotice(decision, softNotice(remaining, reasonLines));
    }
    return decision;
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const { agent } = exec;
    if (agent === undefined) return next();
    const events = eventsOf(agent);
    if (events === undefined) return next();
    const turn = openTurn(events);
    if (turn === undefined) return next();

    const budget = limits();
    const ledger = ledgerFor(agent, turn);
    const used = ledger.admittedToolCalls;

    // 硬上限：拒绝这一次调用，但不中断整轮——模型仍可在下一步产出答复。
    // token / 步数已到顶时同样拒绝：`pre-step` 已经要求「不要再调用任何工具」，
    // 若这里继续放行，那条要求就成了纯建议，硬上限形同虚设。
    const step = currentStepForTurn(events, turn);
    const usedTokens = tokensForTurn(events, turn, ledger);
    const ceiling = hardReasons(budget, step, usedTokens);

    if (used >= budget.maxToolCallsPerTurn) {
      ceiling.push(`工具调用已达 ${budget.maxToolCallsPerTurn} 次上限`);
    }

    if (ceiling.length > 0) {
      ctx.logger?.warn?.(`${name}: 第 ${turn} 轮拒绝工具调用（${ceiling.join('；')}）`);
      return {
        kind: 'deny',
        reason: `${name}: 本轮预算已到上限（${ceiling.join('；')}），请基于已有信息直接给出结论。`,
      };
    }

    // 接近上限只做标记，由下一步的 pre-step 注入收尾提醒。
    // 这里不发 ask —— 那会弹出授权框打断用户，与“安静收尾”的目标相反。
    if (budget.softToolCalls > 0 && used + 1 >= budget.softToolCalls) ledger.toolPressure = true;

    ledger.admittedToolCalls += 1;
    return next();
  });
}

export {
  Config,
  DEFAULTS,
  FIELDS,
  apply,
  clampSoft,
  currentStepForTurn,
  hardNotice,
  hardReasons,
  limitsFrom,
  name,
  openTurn,
  providerTokensForTurn,
  softNotice,
  usageTotal,
  validateConfig,
};
