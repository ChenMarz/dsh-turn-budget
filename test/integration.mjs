/**
 * 集成测试：真正调用 apply()，用假 ctx / 假 agent 驱动 pre-step 与 tools/pre-execute。
 * 验证的是接线，不是孤立函数。
 */
import { apply, DEFAULTS } from '../index.js';

let pass = 0;
let fail = 0;
const failures = [];

function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1;
  else {
    fail += 1;
    failures.push(`${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
  }
}

/** 一个最小可用的宿主替身。 */
function makeHost(config) {
  const handlers = new Map();
  const logs = [];
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    logger: {
      warn: (m) => logs.push(['warn', m]),
      info: (m) => logs.push(['info', m]),
    },
  };
  apply(ctx, { ...DEFAULTS, ...config });
  return {
    logs,
    preStep: (agent, turn, step) =>
      handlers.get('agent/pre-step')({ agent, turn, step }, async () => ({ kind: 'enter', messages: [] })),
    tool: (agent) => handlers.get('tools/pre-execute')({ agent }, async () => ({ kind: 'execute' })),
  };
}

/** 一个会累积事件、能报当前轮的 agent。 */
function makeAgent() {
  const events = [{ type: 'turn/start', data: { turn: 1 } }];
  let step = 0;
  return {
    session: { snapshotEvents: () => events },
    get events() {
      return events;
    },
    /** 记一步助手消息，usage 可选。 */
    assistant(usage) {
      step += 1;
      events.push({ type: 'assistant/message', data: { turn: 1, step, ...(usage ? { usage } : {}) } });
      return step;
    },
  };
}

// ── 1. 软步数提醒：到点注入、不中断 ──
{
  const host = makeHost({ softSteps: 3, hardSteps: 10 });
  const agent = makeAgent();
  agent.assistant();
  agent.assistant();
  const before = await host.preStep(agent, 1, 2);
  eq('未到软阈值不注入', before.messages.length, 0);
  agent.assistant();
  const hit = await host.preStep(agent, 1, 3);
  eq('到软阈值注入一条', hit.messages.length, 1);
  eq('软档不 reject', hit.kind, 'enter');
  eq('注入 role 是 user', hit.messages[0].role, 'user');
  const body = hit.messages[0].content[0].text;
  eq('提醒含剩余步数', body.includes('剩余可用步数约 7 步'), true);
  // 同轮不重复提醒
  const again = await host.preStep(agent, 1, 4);
  eq('同轮不重复注入', again.messages.length, 0);
}

// ── 2. token 口径：input 已含 cache 时不再重复叠加 ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 99, softTokens: 1000, hardTokens: 100000 });
  const agent = makeAgent();
  // input=900 含 cacheRead=800，output=100  => 真实 1000
  agent.assistant({ inputTokens: 900, outputTokens: 100, cacheReadTokens: 800 });
  const d = await host.preStep(agent, 1, 2);
  eq('token 不重复计 cache，正好触发', d.messages.length, 1);
  eq('注入的是软提醒', d.messages[0].content[0].text.includes('[预算提醒]'), true);
  const body = d.messages[0].content[0].text;
  eq('报出的 token 是 1000 不是 1800', body.includes('已用 1000 tokens'), true);
}

// ── 3. 硬上限：首次放行注入、二次 reject 且带 reason ──
{
  const host = makeHost({ softSteps: 3, hardSteps: 5 });
  const agent = makeAgent();
  for (let i = 1; i <= 2; i += 1) agent.assistant();
  const at3 = await host.preStep(agent, 1, 3);
  eq('第 3 步是软提醒', at3.messages[0].content[0].text.includes('[预算提醒]'), true);

  agent.assistant(); // 第 4 步
  const at4 = await host.preStep(agent, 1, 4);
  eq('第 4 步未到 5 步上限', at4.kind, 'enter');
  eq('第 4 步无硬提醒', at4.messages.length, 0);

  const at5 = await host.preStep(agent, 1, 5);
  eq('第 5 步正好到顶（>= 生效）', at5.kind, 'enter');
  eq('首次到顶注入硬提醒', at5.messages[0].content[0].text.includes('[预算上限]'), true);

  const at6 = await host.preStep(agent, 1, 6);
  eq('二次仍是 reject', at6.kind, 'reject');
  eq('reject 带 reason', typeof at6.reason, 'string');
  eq('reason 说明原因', at6.reason.includes('步硬上限'), true);
}

// ── 3b. 软阈值填到硬上限以上时被夹到 hard-1（设计如此，不是 bug） ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 5 });
  const agent = makeAgent();
  for (let i = 1; i <= 3; i += 1) agent.assistant();
  const at4 = await host.preStep(agent, 1, 4);
  eq('夹紧后在第 4 步（hard-1）给出软提醒', at4.messages[0].content[0].text.includes('[预算提醒]'), true);
}

// ── 4. 工具钩子：token 到顶后必须 deny（P0-2 核心） ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 99, softTokens: 999, hardTokens: 500 });
  const agent = makeAgent();
  agent.assistant({ totalTokens: 800 }); // 已超 hardTokens=500
  const denied = await host.tool(agent);
  eq('token 超硬上限时工具被 deny', denied.kind, 'deny');
  eq('deny 的 reason 提到 token', denied.reason.includes('tokens'), true);
}

// ── 5. 工具钩子：步数到顶后必须 deny ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 3 });
  const agent = makeAgent();
  agent.assistant();
  agent.assistant();
  const ok = await host.tool(agent);
  eq('第 2 步工具放行', ok.kind, 'execute');
  agent.assistant(); // 到第 3 步
  const denied = await host.tool(agent);
  eq('第 3 步到顶后工具被 deny', denied.kind, 'deny');
  eq('deny 的 reason 提到步数', denied.reason.includes('步硬上限'), true);
}

// ── 6. 工具次数上限：只 deny 单次，不终止整轮 ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 99, softToolCalls: 99, maxToolCallsPerTurn: 2 });
  const agent = makeAgent();
  agent.assistant();
  eq('第 1 次放行', (await host.tool(agent)).kind, 'execute');
  eq('第 2 次放行', (await host.tool(agent)).kind, 'execute');
  eq('第 3 次 deny', (await host.tool(agent)).kind, 'deny');
  // 整轮还在：pre-step 仍能进入
  const d = await host.preStep(agent, 1, 2);
  eq('deny 不终止整轮', d.kind, 'enter');
}

// ── 7. 退化配置：hard=1 时不制造伪提醒 ──
{
  const host = makeHost({ softSteps: 15, hardSteps: 1 });
  const agent = makeAgent();
  const d = await host.preStep(agent, 1, 1);
  eq('hardSteps=1 时第 1 步直接进硬档', d.messages[0].content[0].text.includes('[预算上限]'), true);
  eq('不出现软提醒', d.messages[0].content[0].text.includes('[预算提醒]'), false);
}

// ── 8. 工具软阈值触发下一步提醒 ──
{
  const host = makeHost({ softSteps: 99, hardSteps: 99, softToolCalls: 2, maxToolCallsPerTurn: 10 });
  const agent = makeAgent();
  agent.assistant();
  await host.tool(agent);
  await host.tool(agent); // 达 softToolCalls=2，打标记
  const d = await host.preStep(agent, 1, 2);
  eq('工具压力触发软提醒', d.messages.length, 1);
  eq('提醒说明工具次数', d.messages[0].content[0].text.includes('工具调用已用 2/10 次'), true);
}

// ── 9. 新轮重置 ──
{
  const host = makeHost({ softSteps: 2, hardSteps: 10 });
  const agent = makeAgent();
  agent.assistant();
  agent.assistant();
  const first = await host.preStep(agent, 1, 2);
  eq('第 1 轮触发软提醒', first.messages.length, 1);

  agent.events.push({ type: 'turn/end', data: { turn: 1 } });
  agent.events.push({ type: 'turn/start', data: { turn: 2 } });
  const second = await host.preStep(agent, 2, 2);
  eq('第 2 轮重新提醒', second.messages.length, 1);
}

console.log(failures.length > 0 ? `${failures.join('\n\n')}\n` : '');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

