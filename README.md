# 单轮预算（turn-budget）

给 DeepSeek Harness 用的单轮成本控制插件。核心目标不是"到点掐断"，而是**在预算内把结果产出来**。

- 包名：`@local/dsh-turn-budget`
- 版本：1.1.0
- 适用：DSH 0.2.2-rc.5（`@deepseek-ai/dsh-base` + `dsh-web-app`）
- 形态：本地 bundle，以 `link:` 方式装在当前 profile

---

## 一、设计：两档式，不是一刀切

DSH 里 `agent/pre-step` 返回 `{ kind: 'reject' }` 会把该轮直接判定为 `blocked`，会话当场中断，用户拿不到任何产出。把这个当预算手段就是在制造静默失败——第一版就是这么错的（20 步硬 `reject`，用户实测"会话一直停止"）。

现在改成两档：

| 档位 | 触发条件 | 动作 | 结果 |
|---|---|---|---|
| **预警（主路径）** | 到达 `soft*` 阈值 | 注入一条"立即收尾"消息 | 模型收到指令，在剩余步数内写结论；**不中断** |
| **硬兜底** | 到达 `hard*` 阈值 | 首次注入"立刻输出最终答复"；**再次**才 `reject` | 只在模型两次无视提醒时才终止 |

工具调用另有独立处理：达 `maxToolCallsPerTurn` 返回 `{ kind: 'deny' }`，**只拒绝这一次调用**，整轮继续。这一点很关键——`deny` 和 `reject` 的语义完全不同。

```
pre-step ──> soft 命中 ──> 注入收尾提醒 ──> 正常输出（用户拿到结果）
                          │
                          └─> 模型仍继续 ──> hard 首次 ──> 注入"立刻收尾" ──> 输出
                                          └─> 仍在继续 ──> hard 二次 ──> reject
```

---

## 二、文件清单

```
turn-budget/
├── index.js            13411 B, 361 行   Host 端：钩子逻辑 + Config schema
├── client.js           15077 B           Web 端：配置界面（React）
├── package.json          975 B           bundle 清单 + dsh.client 声明
├── cordis.patch.yml      584 B           YAML patch，插入 Loader 行
├── icon.svg              320 B           仪表盘图标
├── locale/
│   ├── zh.json           339 B           meta.title / meta.description
│   └── en.json           356 B           同上（英文）
└── node_modules/
    └── @deepseek-ai/schemastery -> （指向 profile 内副本的符号链接）
```

### index.js（Host 端）

导出：`Config`、`DEFAULTS`、`FIELDS`、`apply`、`limitsFrom`、`providerTokensForTurn`、`usageTotal`、`openTurn`、`softNotice`、`hardNotice`、`validateConfig`。

挂两个生命周期钩子：

- **`agent/pre-step`** — 每步开始前。读当前轮已用 token（从 `session.snapshotEvents()` 折叠），比对阈值，必要时往 `decision.messages` 追加消息。
- **`tools/pre-execute`** — 每次工具调用前。计数、软标记、或 `deny`。

关键实现细节：

- `limitsFrom()` 每次调用现读配置，**不缓存**，所以配置页保存后立刻生效。
- 软阈值会被夹到硬上限之下（`Math.min(soft, hard - 1)`），即使有人在 YAML 里填反也不会出现"提醒晚于刹车"。
- 只统计**当前轮**的 token，同一 step 的 usage 去重，避免重复累加。
- 注入时用 `{ ...decision, messages: [...] }` 展开，保留 `startsRequestSeries` 等字段。

### client.js（Web 端）

挂到插件管理页的两个槽位，指向同一份表单：

- `plugins.bundle.config`，key = `@local/dsh-turn-budget` — 插件详情页内嵌
- `plugins.row.config`，key = `@local/dsh-turn-budget#turn-budget` — 该行的「配置」按钮打开

六个输入框两两配对（步数 / 工具调用 / token），各带说明与「恢复默认」；底部保存 / 放弃。校验：必须 ≥1 整数；软阈值必须小于对应硬上限，否则两个框同时标红。

样式全部用宿主主题变量（`--dsw-alias-*`），跟随明暗主题。

### cordis.patch.yml

```yaml
- insert:
    - id: turn-budget
      name: '@local/dsh-turn-budget'
      config:
        softSteps: 15
        hardSteps: 25
        softToolCalls: 20
        maxToolCallsPerTurn: 30
        softTokens: 500000
        hardTokens: 1000000
```

---

## 三、可调参数

六个字段全部声明为 `.volatile()`，改完即生效，**不需要重启 DSH**。

下表「默认」是**包的出厂默认值**，也是配置页「恢复默认」按钮的目标值。
实际生效值以 profile 的 `cordis.patch.yml` 为准，通常与出厂默认一致。

| 字段 | 默认 | 含义 |
|---|---|---|
| `softSteps` | 15 | 到达该步数注入收尾提醒 |
| `hardSteps` | 25 | 步数硬上限，超此值且模型不改才终止 |
| `softToolCalls` | 20 | 工具调用达此数提醒收尾 |
| `maxToolCallsPerTurn` | 30 | 超出只拒绝单次调用 |
| `softTokens` | 500000 | 本轮累计 token 达此值提醒收尾 |
| `hardTokens` | 1000000 | token 硬上限 |

> **为什么 token 阈值定得这么高**：单轮开场的上下文与工具输出很重，一轮跑满 30 万
> token 是常态，把软阈值设在 25 万会在第 2、3 步就误报。实测软阈值 50 万才落在
> 「该收尾了」的位置，硬上限 100 万留出足够收尾余量。
> 如果主要靠步数控制，token 这两档调到远高于日常用量即可，不会误伤。

---

## 四、踩过的坑（都已修复）

### 坑 1：`reject` 会静默中断会话

第一版在 20 步时返回 `reject`，用户实测"会话一直停止"。查 `dsh-agent-loop` 源码确认：

```js
if (decision.kind === "reject") {
  turnEnds = { kind: "blocked" };
  return false;
}
```

整轮直接结束。**教训：`reject` 是止损/杀死，不能当常规预算手段。**

### 坑 2：`Cannot find package '@deepseek-ai/dsh-llm'`

`pnpm link:` 把包链接到 workspace，那里没有 `node_modules`，所有 `@deepseek-ai/*` 内部包都解析不到，插件在 import 阶段就激活失败。

修法：不再 import 内部包。`createMessage` 的实现只是"补一个随机 id 再深冻结"，用 `node:crypto` 的 `randomUUID()` 等价复刻。

### 坑 3：`developer/message and developer role must occur together`（最隐蔽）

注入消息原本用 `role: 'developer'`。但 `dsh-agent-loop` 写日志时是：

```js
} else this.session.append("user/message", message, { surfaceOp: "append" });
```

**不看消息自己的 `role`**，一律按 `user/message` 事件类型写入。而 `dsh-session` 的 `validateSessionEventData` 要求两者一致：

```js
if (event.type === "developer/message" !== (message["role"] === "developer"))
  throw new Error("developer/message and developer role must occur together");
```

于是第 10、11 轮直接 `error` 结束，与步数预算毫无关系。官方 `agent-instructions` 插件用 `createUserMessage`，原因就在这里。

修法：`role` 改为 `'user'`。

**这个 bug 是从会话日志里查出来的**——解压 `session.v4.jsonl.zstd`（608 个 zstd 帧、2100 条事件），看到：

```
turn 10 → error: session event "user/message" at seq 1867
                  developer/message and developer role must occur together
```

### 坑 4：schemastery 解析不到

`Config` 需要真实的 schemastery schema，不能手写桩件。用插件管理页「添加插件」
安装时，DSH 会自动在包内建好这个符号链接，无需手工干预：

```
node_modules/@deepseek-ai/schemastery
  -> D:\code\DSHFiles\profiles\desktop\node_modules\@deepseek-ai\schemastery
```

**只有手工改 profile 的 `package.json`（不走安装流程）才需要自己建这个链接**，
否则加载时会报 `ERR_MODULE_NOT_FOUND`。这也是强烈建议走「添加插件」的原因。

---

## 五、验证状态

### 已验证（有实证）

- **33 项集成测试通过**，`test/integration.mjs`，跑 `node test/integration.mjs` 或 `npm test` 即可复现（纯 Node，无依赖、无框架）。测试**不是测孤立函数**：它真的调用 `apply()`，用假 ctx / 假 agent 驱动 `agent/pre-step` 与 `tools/pre-execute` 两个钩子，覆盖：
  - 软阈值到点注入、不 reject、同轮不重复注入；
  - 注入消息 `role === 'user'`、含剩余步数与已用 token；
  - token 口径（`input` 已含 cache 时不重复叠加；`totalTokens` 优先）；
  - 硬上限第 5 步正好触发（`>=` 对称性）、首次放行注入、二次 `reject` 且带 `reason`；
  - **token 超硬上限时工具被 `deny`**、**步数到顶时工具被 `deny`**；
  - 工具次数上限只 `deny` 单次且不终止整轮；
  - 退化配置（`hardSteps: 1`）不产生伪软提醒；
  - 软阈值填到硬上限以上时被夹到 `hard - 1`；
  - 工具压力触发下一步提醒；新轮重置。
- **真实链路已跑通**：会话中多次收到注入的 `[预算提醒]`，内容正确（剩余步数 + 已用 token），会话未中断。
- **P0-2 有现场实证**：实测中一次 `edit` 工具调用被插件自身以 `deny` 拦下，返回
  `本轮预算已到上限（本轮已用 542154 tokens，达到 500000 硬上限），请基于已有信息直接给出结论。`
  —— 该 reason 格式由本次新代码生成，证明「token 到顶后工具真的被拒」在真实宿主里成立。
  （这条记录产生时硬上限还是 500000，现已调到 1000000。）
- **插件已激活**：`plugin_manager` 中 `@local/dsh-turn-budget` 为 `enabled: true, installed: true`。
- **配置界面可用（人工确认，2026-12-10）**：
  - 插件详情页渲染正常，卡片、图标、描述都显示正确；
  - `plugins.bundle.config` 挂载出的六个输入框齐全，可编辑；
  - 实际在页面上把六个参数改成 `15 / 25 / 20 / 30 / 500000 / 1000000` 并保存成功，
    随后 `limitsFrom()` 读到的正是这组值 —— **软阈值 `softSteps: 15` 在真实会话第 15 步
    准时触发提醒，反向证明保存结果确实落到了运行中的 Host**。
  - 这一条同时证实了 `configForms` 快照形状 `{ value, revision, writable }` 与
    `form.mutate(ops, revision)` 的用法是对的。

### 未验证

- **`reject` 是否接受并展示 `reason` 字段**：按 `deny` 的用法类比添加，未读 agent-loop
  对 `reject` decision 的处理。代码确实会带上 `reason`，但界面是否展示没实测过
  （只有命中「硬上限后仍不收尾」的二次兜底才会走到这里，日常很难触发）。


---

## 六、安装与回退

**当前状态**：bundle 已在 profile 中启用，依赖 `@local/dsh-turn-budget = link:...` 仍在。

- 安装：插件管理页「添加插件」填本地路径，或 `plugin_manager` 的 `install_bundle`。
- 关闭：插件页关掉该 bundle 的开关（保留依赖）。
- 彻底移除：`remove_bundle`，会一并清掉依赖。
- 回退配置：删掉 profile `cordis.patch.yml` 里对应行，或直接把插件页的参数改回去。

修改 `index.js` / `client.js` 后，Host 端需要重启 DSH 才加载新代码；仅改参数则即时生效。

### 迁移到另一台电脑

这是一个 `private` 的本地包，不走 npm 发布。三选一：

**方案 A：复制目录（最简单，无需网络）**

把整个 `turn-budget/` 目录拷到新机器任意位置，然后在插件管理页「添加插件」里填该目录的绝对路径。DSH 会以 `link:` 方式登记到 profile，之后的安装、启用、配置流程与这台机器完全一致。

注意 `node_modules/` 不需要拷（里面只是指向当前 profile 的 `@deepseek-ai/schemastery` 符号链接，拷过去反而是错的链接）；DSH 安装时会自己解析。

**方案 B：Git（要跨机器同步改动时用这个，仓库已建好）**

仓库地址：<https://github.com/ChenMarz/dsh-turn-budget>（私有）

这台机器上已经完成 `git init` + 首次提交 + push，日常改动用：

```powershell
cd "D:\code\DSHWorkSpaces\dsh function\turn-budget"
git add .
git commit -m "说明这次改了什么"
git push
```

新机器上：

```powershell
git clone https://github.com/ChenMarz/dsh-turn-budget.git
```

再从插件管理页「添加插件」填这个克隆目录的绝对路径。

> 国内网络下 push 偶发 `Recv failure: Connection was reset`，**原样重试通常就能成功**，
> 不需要配代理。

`.gitignore` 已排除 `node_modules/`；`.gitattributes` 统一了换行符，避免 Windows 与
macOS/Linux 之间来回改文件时产生整文件 diff。`package.json` 里 `"private": true`
只阻止 `npm publish`，不影响 git 推送。

**方案 C：只同步参数（不想带代码）**

如果新机器上插件已装好、只想同步六个参数，不必用 git——直接在配置页填一遍，或把 README 第二节那段 YAML 贴进新机器的 `cordis.patch.yml`。

**为什么不能直接 `npm install`**：包名是 `@local/dsh-turn-budget`（`@local` 是本地作用域），没有发布到任何 registry，`npm i` 会 404。

---

## 七、下一步建议

1. **观察几轮真实使用后微调步数**——15/25、20/30 是按实测定的，合适的值仍取决于真实任务的步数分布。
2. **`reject` 的 `reason` 是否被宿主渲染**——我们确实发出了，但没验证界面是否展示。
3. **`softToolCalls` 与 `maxToolCallsPerTurn` 的间距仍偏大**（20 → 30 留了 10 次余量）。若想让工具次数这一档更早介入，可再收一点。
4. **`client.js` 每次渲染都注入一段 `<style>`**——风格标签挂在组件树里，切换页面时可能残留重复。当前没有视觉问题，属于可优化项而非缺陷。
