/**
 * 单轮预算的配置页（Web 端）。
 *
 * 两个注册点，指向同一个表单：
 *   - `plugins.bundle.config`（key = 包名）：插件详情页上直接显示的表单。
 *   - `plugins.row.config`（key = 包名#row id）：那一行的「配置」按钮打开的页面。
 *
 * 所有字段在 index.js 里都声明为 volatile，所以保存后新值立刻生效，
 * 不需要重启 DSH，也不需要重新挂载插件。
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-turn-budget',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'turnBudget';
    const PACKAGE = '@local/dsh-turn-budget';
    const ENTRY = 'turn-budget';

    const DEFAULTS = {
      softSteps: 15,
      hardSteps: 25,
      softToolCalls: 20,
      maxToolCallsPerTurn: 30,
      softTokens: 500000,
      hardTokens: 1000000,
    };

    /** 界面顺序；`below` 表示这一项必须严格小于配对项的硬上限。 */
    const ROWS = [
      { field: 'softSteps', hint: 'hintSteps', unit: 'unitSteps', below: 'hardSteps' },
      { field: 'hardSteps', hint: 'hintHardSteps', unit: 'unitSteps' },
      { field: 'softToolCalls', hint: 'hintToolCalls', unit: 'unitCalls', below: 'maxToolCallsPerTurn' },
      { field: 'maxToolCallsPerTurn', hint: 'hintMaxToolCalls', unit: 'unitCalls' },
      { field: 'softTokens', hint: 'hintTokens', unit: 'unitTokens', below: 'hardTokens' },
      { field: 'hardTokens', hint: 'hintHardTokens', unit: 'unitTokens' },
    ];

    const zh = {
      summary: '用步数、工具调用次数和 token 三重阈值控制单轮成本：先提醒收尾，再兜底刹车。',
      intro: '到达软阈值时提醒模型收尾，让它在预算内给出结论；硬上限只在模型无视提醒时才刹车。改完点保存即刻生效，无需重启。',
      softSteps: '收尾提醒步数',
      hardSteps: '步数硬上限',
      softToolCalls: '收尾提醒工具次数',
      maxToolCallsPerTurn: '工具调用硬上限',
      softTokens: '收尾提醒 token',
      hardTokens: 'token 硬上限',
      hintSteps: '到达该步数时，向模型注入“开始收尾”的提醒。',
      hintHardSteps: '达到该步数后先要求立即收尾；仍不收敛才终止这一轮。',
      hintToolCalls: '工具调用达到该次数时提醒收尾。',
      hintMaxToolCalls: '超出后只拒绝那一次工具调用，不中断整轮。',
      hintTokens: '本轮累计 token 达到该值时提醒收尾。',
      hintHardTokens: '本轮累计 token 的硬上限。',
      unitSteps: '步',
      unitCalls: '次',
      unitTokens: 'token',
      reset: '恢复默认',
      save: '保存',
      saving: '保存中…',
      discard: '放弃修改',
      unsaved: '有未保存的修改',
      saved: '已保存',
      saveFailed: '这次修改没有被接受，请检查数值后重试。',
      unavailable: '该插件当前未加载，暂时无法配置。',
      readOnly: '本部署的设置为只读。',
      loading: '正在读取配置…',
      invalid: '请填 1 以上的整数。',
      paired: '软阈值必须小于对应的硬上限。',
    };

    const en = {
      summary: 'Bound one turn with step, tool-call, and token thresholds: warn first, then brake.',
      intro: 'At the wrap-up threshold the model is told to finish with what it has; the ceiling only brakes a model that ignores that. Saving applies the values immediately — no restart.',
      softSteps: 'Wrap-up step',
      hardSteps: 'Step ceiling',
      softToolCalls: 'Wrap-up tool calls',
      maxToolCallsPerTurn: 'Tool-call ceiling',
      softTokens: 'Wrap-up tokens',
      hardTokens: 'Token ceiling',
      hintSteps: 'At this step the model is told to start wrapping up.',
      hintHardSteps: 'From this step the model must answer at once; ignoring it twice ends the turn.',
      hintToolCalls: 'At this many tool calls the model is told to wrap up.',
      hintMaxToolCalls: 'Beyond it a single tool call is refused; the turn continues.',
      hintTokens: 'At this many tokens in the turn the model is told to wrap up.',
      hintHardTokens: 'Hard ceiling on tokens spent in one turn.',
      unitSteps: 'steps',
      unitCalls: 'calls',
      unitTokens: 'tokens',
      reset: 'Reset',
      save: 'Save',
      saving: 'Saving…',
      discard: 'Discard',
      unsaved: 'Unsaved changes',
      saved: 'Saved',
      saveFailed: 'The deployment did not accept these values; check them and try again.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      readOnly: 'This deployment stores settings read-only.',
      loading: 'Reading configuration…',
      invalid: 'Enter a whole number of 1 or more.',
      paired: 'A wrap-up threshold must stay below its ceiling.',
    };

    const CSS = [
      '.tbz-root{display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);}',
      '.tbz-intro{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
      '.tbz-grid{display:flex;flex-direction:column;}',
      '.tbz-row{display:grid;grid-template-columns:minmax(0,1fr) 140px;gap:12px;align-items:start;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l2);}',
      '.tbz-row:first-child{border-top:0;}',
      '.tbz-label{font-size:13px;line-height:20px;}',
      '.tbz-hint{margin:2px 0 0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-caption);}',
      '.tbz-hint[data-tone="error"]{color:var(--dsw-alias-hovercard-state-error);}',
      '.tbz-side{display:flex;flex-direction:column;gap:4px;align-items:stretch;}',
      '.tbz-inputwrap{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);}',
      '.tbz-inputwrap:focus-within{border-color:var(--dsw-alias-border-selected);}',
      '.tbz-inputwrap[data-invalid="true"]{border-color:var(--dsw-alias-hovercard-state-error);}',
      '.tbz-input{flex:1 1 auto;min-width:0;border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;text-align:right;}',
      '.tbz-unit{flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-caption);}',
      '.tbz-reset{align-self:flex-end;border:0;padding:0;background:transparent;color:var(--dsw-alias-link);font:inherit;font-size:11px;text-align:right;cursor:pointer;}',
      '.tbz-reset:disabled{color:var(--dsw-alias-label-dimmed);cursor:default;}',
      '.tbz-footer{display:flex;align-items:center;gap:10px;}',
      '.tbz-spacer{flex:1 1 auto;}',
      '.tbz-status{font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.tbz-status[data-tone="error"]{color:var(--dsw-alias-hovercard-state-error);}',
      '.tbz-btn{height:30px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;}',
      '.tbz-btn:disabled{opacity:.5;cursor:default;}',
      '.tbz-btn[data-kind="primary"]{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-on-color);}',
      '.tbz-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
    ].join('');

    function StyleTag() {
      return h('style', { 'data-turn-budget': '' }, CSS);
    }

    function parseCount(text) {
      if (typeof text !== 'string' || text.trim() === '') return Number.NaN;
      if (!/^\d{1,9}$/.test(text.trim())) return Number.NaN;
      const value = Number(text.trim());
      return Number.isSafeInteger(value) && value >= 1 ? value : Number.NaN;
    }

    function shown(state, field) {
      const value = state?.value?.[field];
      return typeof value === 'number' ? value : DEFAULTS[field];
    }

    function Form(props) {
      const { t, form } = props;
      const state = form?.state;
      const [draft, setDraft] = React.useState({});
      const [busy, setBusy] = React.useState(false);
      const [notice, setNotice] = React.useState(null);

      const revision = state?.revision;
      React.useEffect(() => {
        setDraft({});
      }, [revision]);

      if (state === undefined) {
        return h('div', { className: 'tbz-root' }, h(StyleTag), h('p', { className: 'tbz-note' }, t('loading')));
      }
      if (state.status === 'unavailable') {
        return h('div', { className: 'tbz-root' }, h(StyleTag), h('p', { className: 'tbz-note' }, t('unavailable')));
      }
      if (state.status === 'loading') {
        return h('div', { className: 'tbz-root' }, h(StyleTag), h('p', { className: 'tbz-note' }, t('loading')));
      }

      const writable = state.writable !== false;
      const text = (field) => (draft[field] !== undefined ? draft[field] : String(shown(state, field)));
      const value = (field) => parseCount(text(field));

      const invalid = new Set();
      for (const row of ROWS) {
        if (!Number.isSafeInteger(value(row.field))) invalid.add(row.field);
      }
      for (const row of ROWS) {
        if (row.below === undefined) continue;
        const soft = value(row.field);
        const hard = value(row.below);
        if (Number.isSafeInteger(soft) && Number.isSafeInteger(hard) && soft >= hard) {
          invalid.add(row.field);
          invalid.add(row.below);
        }
      }

      const changedFields = ROWS.filter((row) => text(row.field) !== String(shown(state, row.field)));
      const canSave = writable && changedFields.length > 0 && invalid.size === 0 && !busy;

      const save = async () => {
        if (!canSave) return;
        setBusy(true);
        setNotice(null);
        const ops = changedFields.map((row) => ({ op: 'set', path: [row.field], value: value(row.field) }));
        let ok = false;
        try {
          ok = (await form.mutate(ops, state.revision)) !== false;
        } catch {
          ok = false;
        }
        setBusy(false);
        setNotice(ok ? { tone: 'ok', text: t('saved') } : { tone: 'error', text: t('saveFailed') });
      };

      const rows = ROWS.map((row) =>
        h(
          'div',
          { className: 'tbz-row', key: row.field },
          h(
            'div',
            null,
            h('div', { className: 'tbz-label' }, t(row.field)),
            h('p', { className: 'tbz-hint' }, t(row.hint)),
            invalid.has(row.field)
              ? h('p', { className: 'tbz-hint', 'data-tone': 'error' }, row.below === undefined ? t('invalid') : t('paired'))
              : null,
          ),
          h(
            'div',
            { className: 'tbz-side' },
            h(
              'div',
              { className: 'tbz-inputwrap', 'data-invalid': invalid.has(row.field) ? 'true' : undefined },
              h('input', {
                className: 'tbz-input',
                type: 'text',
                inputMode: 'numeric',
                value: text(row.field),
                disabled: !writable,
                onChange: (event) => {
                  const next = event.target.value;
                  setDraft((prev) => ({ ...prev, [row.field]: next }));
                },
                'aria-label': t(row.field),
                'aria-invalid': invalid.has(row.field) ? 'true' : undefined,
              }),
              h('span', { className: 'tbz-unit' }, t(row.unit)),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tbz-reset',
                disabled: !writable || shown(state, row.field) === DEFAULTS[row.field] && text(row.field) === String(DEFAULTS[row.field]),
                onClick: () => setDraft((prev) => ({ ...prev, [row.field]: String(DEFAULTS[row.field]) })),
              },
              `${t('reset')} ${DEFAULTS[row.field]}`,
            ),
          ),
        ),
      );

      return h(
        'div',
        { className: 'tbz-root' },
        h(StyleTag),
        h('p', { className: 'tbz-intro' }, t('intro')),
        h('div', { className: 'tbz-grid' }, rows),
        h(
          'div',
          { className: 'tbz-footer' },
          h(
            'button',
            { type: 'button', className: 'tbz-btn', 'data-kind': 'primary', disabled: !canSave, onClick: save },
            busy ? t('saving') : t('save'),
          ),
          h('button', { type: 'button', className: 'tbz-btn', disabled: changedFields.length === 0 || busy, onClick: () => { setDraft({}); setNotice(null); } }, t('discard')),
          h('div', { className: 'tbz-spacer' }),
          h(
            'span',
            { className: 'tbz-status', 'data-tone': notice?.tone === 'error' ? 'error' : undefined, role: 'status' },
            notice?.text ?? (writable ? (changedFields.length > 0 ? t('unsaved') : '') : t('readOnly')),
          ),
        ),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'turn-budget: dictionaries');
      const t = ctx.locale.bind(NS);

      /** 行级页面：插件详情页里那一行的「配置」按钮打开，form 由插件管理页提供。 */
      function RowPage(props) {
        if (props.view === 'summary') return t('summary');
        return h(Form, { t: props.t ?? t, form: props.form });
      }

      ctx.effect(
        () =>
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register({ name: 'plugins.row.config', key: `${PACKAGE}#${ENTRY}`, locale: NS }, RowPage),
          ),
        'turn-budget: row page',
      );

      /**
       * 包级页面：插件详情页上直接内嵌同一份表单。
       * 这一处没有插件管理页代劳，得自己从 configForms 驱动。
       * configForms 只在支持配置的部署上有，用可选 inject 挂载：
       * 没有它的时候，行级页面仍然可用。
       */
      ctx.effect(() => {
        const fiber = ctx.inject(['configForms'], (inner) => {
          const controller = inner.configForms.get(ENTRY);

          function BundlePage(props) {
            const state = React.useSyncExternalStore(
              (listener) => controller.subscribe(listener),
              () => controller.getSnapshot(),
            );
            if (props.view === 'summary') return t('summary');
            return h(Form, {
              t: props.t ?? t,
              form: { state, mutate: (ops, revision) => controller.mutate(ops, revision) },
            });
          }

          inner.effect(
            () =>
              inner.slots.inject('plugins.bundle.config', () =>
                inner.slots.register({ name: 'plugins.bundle.config', key: PACKAGE, locale: NS }, BundlePage),
              ),
            'turn-budget: bundle page',
          );
        });
        return () => {
          fiber?.dispose?.();
        };
      }, 'turn-budget: bundle page mount');
    }

    return { inject: ['slots', 'locale'], apply };
  },
});
