import {
  MAX_STAGE_PROMPT_CHARS,
  STAGE_PROMPTS_EXPORT_FORMAT,
  exportStagePromptsPayload,
  normalizeStagePrompts,
  parseStagePromptsImportJson,
} from '#core/shared/stage-prompts-format.mjs';
import {
  MAX_SCENARIO_AUTHORED_MODELS,
  MAX_SCENARIO_KEYWORDS,
  MAX_SCENARIO_KEYWORD_CHARS,
  MAX_SCENARIO_NAME_CHARS,
  MAX_SCENARIO_PREFERRED_MODELS,
  MAX_SCENARIO_PRESETS,
  MAX_SCENARIO_WHEN_CHARS,
  SCENARIO_PRESETS_EXPORT_FORMAT,
  calibrateScenarioPreset,
  calibrateScenarioPresetsList,
  createEmptyScenarioPreset,
  evaluateScenarioPresetCompatibility,
  exportScenarioPresetsPayload,
  findScenarioPresetKeywordConflict,
  formatPreferredModelLabel,
  formatScenarioKeywordConflictError,
  hasScenarioRoutingOverride,
  normalizeRoutingOverride,
  normalizeScenarioPresets,
  parseScenarioPresetsImportJson,
  validateStrictScenarioPresetInput,
} from '#core/shared/scenario-presets-format.mjs';
import {
  applyVisibleProviderQuotaOrder,
  applyVisibleQuotaCardOrder,
  resolveProviderQuotaOrder,
  resolveQuotaCardOrder,
} from '#core/shared/quota-card-order.mjs';
import { computeProviderQuotaLayout } from '#core/shared/provider-quota-layout.mjs';
import { computeGrid2dDropIndex, computeVerticalDropIndex } from '#core/shared/drag-reorder.mjs';
import { isProviderShownInQuotaCard } from '#core/shared/balance-support.mjs';

export function buildStagePromptsAiTemplate(lang = 'en', currentStagePrompts = {}, routingContext = null) {
  const cur = normalizeStagePrompts(currentStagePrompts);
  const rc = routingContext && typeof routingContext === 'object' ? routingContext : null;
  const modeLabelZh = (m) =>
    m === 'ensemble'
      ? '择优 · 多模型竞优 (ensemble)'
      : m === 'race'
        ? '极速 · 多模型竞速 (race)'
        : m === 'parallel'
          ? '加速 · 多路并发分摊 (parallel)'
          : '故障转移 · 串行顺延 (serial)';
  const modeLabelEn = (m) =>
    m === 'ensemble'
      ? 'Ensemble (multi-model compare & synthesize)'
      : m === 'race'
        ? 'Race (fastest wins)'
        : m === 'parallel'
          ? 'Parallel (disjoint concurrent shards)'
          : 'Serial (failover queue)';
  const formatSlotsSnapshot = (slots, isZh) => {
    const list = Array.isArray(slots) ? slots : [];
    if (list.length === 0) return isZh ? '  （暂无启用节点）' : '  (no enabled slots)';
    return list
      .map((s) => {
        const meta = [];
        if (s.model) meta.push(s.model);
        if (s.effort) meta.push(`effort=${s.effort}`);
        if (s.runner && s.runner !== 'auto') meta.push(`runner=${s.runner}`);
        if (s.isHttpOnly) meta.push(isZh ? '纯 HTTP（无本地文件工具）' : 'HTTP-only (no local file tools)');
        return `  - #${s.rank} ${s.providerName}${meta.length > 0 ? ` [${meta.join(', ')}]` : ''}`;
      })
      .join('\n');
  };
  const detectRoutingObservations = (isZh) => {
    if (!rc) return [];
    const notes = [];
    const planSlots = Array.isArray(rc.planSlots) ? rc.planSlots : [];
    const implSlots = Array.isArray(rc.implementSlots) ? rc.implementSlots : [];
    const allSlots = [...planSlots, ...implSlots];
    const hasHttpPlan = planSlots.some((s) => s.isHttpOnly);
    const distinctModels = [];
    const seenModels = new Set();
    let hasEffort = false;
    for (const s of allSlots) {
      if (String(s?.effort || '').trim()) hasEffort = true;
      const m = String(s?.model || '').trim();
      if (m && !seenModels.has(m)) {
        seenModels.add(m);
        distinctModels.push(m);
      }
    }
    if (hasHttpPlan) {
      notes.push(
        isZh
          ? '- 检测到阶段 2 含纯 HTTP 节点：阶段 1 必须将关键代码片段与行号写入 contextSummary，且阶段 2 不可假设能读本地文件。'
          : '- Stage 2 includes an HTTP-only slot: Stage 1 must include key code snippets in contextSummary, and Stage 2 must not assume local file tools.',
      );
    }
    if (distinctModels.length > 0) {
      const modelList = distinctModels.join(', ');
      const effortSuffixZh = hasEffort ? '（含上方标注的思考强度配置）' : '';
      const effortSuffixEn = hasEffort ? ' (including configured reasoning efforts shown above)' : '';
      notes.push(
        isZh
          ? `- 请即时联网检索当前已启用模型（${modelList}）${effortSuffixZh}的最新官方提示词指南与已知避坑点；若当前无法联网，请明确标注 [未联网核实]，切勿凭旧记忆硬套过期规则。`
          : `- Search online in real time for the latest official prompting guides and caveats for these active model IDs (${modelList})${effortSuffixEn}; if web access is unavailable, explicitly mark model-specific tips as [UNVERIFIED - offline] rather than guessing from stale memory.`,
      );
    }
    if (distinctModels.length > 1) {
      notes.push(
        isZh
          ? `- 当前队列包含 ${distinctModels.length} 个不同模型：最终 JSON 提示词须保持模型无关的最小公约数约束，严禁在 JSON 内写死特定模型名，确保故障转移与切换安全。`
          : `- Multiple models (${distinctModels.length}) are active across/within queues: keep the generated JSON prompts model-agnostic (never hardcode specific model names inside the JSON) so failover and switching stay safe.`,
      );
    }
    return notes;
  };
  const exampleJson = JSON.stringify(
    {
      format: STAGE_PROMPTS_EXPORT_FORMAT,
      stagePrompts: {
        overall: {
          enabled: true,
          text:
            lang === 'zh'
              ? '- 涉及第三方库、SDK 或 API 时，先查阅官方文档并核实版本差异。\n- 将关键接口签名、限制与官方文档要点写入 contextSummary 再交给细节规划。\n- 明确可量化的验收标准与目标文件清单。'
              : '- For third-party libraries, SDKs, or APIs, verify official documentation and version differences first.\n- Record key signatures, constraints, and doc findings in contextSummary before calling detail planning.\n- Define measurable acceptance criteria and exact target file paths.',
        },
        plan: {
          enabled: false,
          text: '',
        },
        implement: {
          enabled: true,
          text:
            lang === 'zh'
              ? '- 严格按细节规划编号逐点实施，不遗漏边界与错误处理。\n- 完成后运行针对性校验与测试，禁止仅凭口头推测宣称通过。\n- 回复中逐条给出验收状态、实测命令及关键输出数据（如通过/失败数）。'
              : '- Implement every numbered item from the specification without skipping edge cases or error handling.\n- Run targeted checks and tests before finishing; never claim pass without running them.\n- Report per-item status along with exact commands and measured output counts.',
        },
      },
    },
    null,
    2,
  );

  if (lang === 'zh') {
    const formatCurrent = (label, key) => {
      const e = cur[key];
      const status = e.enabled ? `已启用（${e.text.length}/${MAX_STAGE_PROMPT_CHARS} 字）` : `已关闭（${e.text.length}/${MAX_STAGE_PROMPT_CHARS} 字）`;
      const body = e.text ? e.text : '（空）';
      return `- ${label} (${key}) — ${status}:\n${body}`;
    };

    return [
      '请根据 Model Scheduler 插件的实际实现原理与边界护栏，先逐条审查并评估我的自定义提示词需求（判断哪些可用、哪些不可用、哪些正向提升、哪些反而带来负面收益），再优化并生成可直接导入「阶段附加提示词 → 导入 JSON」的配置文件。',
      '',
      '【我的需求】',
      '（在这里填写你希望在三个阶段约束的目标、规范、验收方式，或直接粘贴你已有的提示词草稿）',
      '',
      '【当前已配置的阶段提示词快照】',
      formatCurrent('阶段 1 · 主模型附加要求', 'overall'),
      formatCurrent('阶段 2 · 细节规划提示词', 'plan'),
      formatCurrent('阶段 3 · 具体实施提示词', 'implement'),
      ...(rc
        ? [
            '',
            '【当前路由模式与已启用模型队列快照】',
            `- 触发模式：${rc.triggerMode === 'global' ? '全局接管 (global)' : '关键词触发 (keywords)'}`,
            `- 阶段 2（细节规划）：${modeLabelZh(rc.planMode)}${rc.planMode !== 'serial' ? `，数量/并发=${rc.planConcurrency}` : ''}`,
            formatSlotsSnapshot(rc.planSlots, true),
            `- 阶段 3（具体实施）：${modeLabelZh(rc.implementMode)}${rc.implementMode === 'parallel' ? `，并发=${rc.implementConcurrency}` : ''}`,
            formatSlotsSnapshot(rc.implementSlots, true),
            ...detectRoutingObservations(true),
          ]
        : []),
      '',
      '【Model Scheduler 实现原理与硬边界（审查时必须严格对照）】',
      '1. 阶段 1 · overall（主模型总体规划与调研）：',
      '   - 能力：具备联网搜索、官方文档查询、MCP 与仓库只读工具。',
      '   - 注入方式：通过会话/技能提示词与路由摘要注入；关键词模式下仅在触发工作流时生效。',
      '   - 硬边界：绝不能覆盖安全、权限或触发规则（及 Antigravity 平台原生 Orchestrator 自动让位策略）。',
      '   - 正向场景：要求查官方文档核实版本、将关键约束写入 contextSummary 后再交阶段 2、明确验收标准与目标文件清单。',
      '2. 阶段 2 · plan（细节规划 · 严格只读无网沙箱）：',
      '   - 拼接顺序：内置硬规则 → 用户附加要求 → <task>/<context> 数据块（闭合标签自动转义，保 Prompt Cache 前缀）。',
      '   - 真实工具限制（所有执行器均去联网、禁写入）：',
      '     · opencode：使用 --agent plan，并显式禁用 edit / bash / question / websearch / webfetch / 子代理；',
      '     · claude：硬锁 --tools Read,Glob,Grep；',
      '     · agy：仅允许只读内置文件/搜索工具，禁用 Shell 与 MCP；',
      '     · codex：运行在 --sandbox read-only 沙箱并禁用 web-search；dsh：运行在 read-only 沙箱；',
      '     · 纯 HTTP 模式：连本地文件与 Shell 工具都没有，仅能读取传入的 contextSummary。',
      '   - 硬边界：严禁在阶段 2 要求联网查文档、调用 MCP、修改文件或执行写操作命令（否则会导致死循环或凭记忆编造依据）；这类需求必须迁移到阶段 1。',
      '   - 正向场景：规范方案输出结构（编号、文件路径、行号/符号）、边界条件、跨模块回归风险及 [UNVERIFIED] 诚实标注。',
      '3. 阶段 3 · implement（具体实施 · 工作区编码与自测）：',
      '   - 拼接顺序：内置硬规则与允许文件边界 → 用户附加要求 → <task>/<specification> 数据块。',
      '   - 真实边界：可修改工作区代码并运行测试，但绝不能越界修改无关文件/targetFiles 之外文件、擅自升版本号或执行 git commit/push（除非用户明确要求）。',
      '   - 正向场景：按细节规划编号逐点实施、强制运行针对性校验/测试、回报每项验收状态与实际命令及通过/失败数等实测数据。',
      '4. 全局作用域与实证提示词原则（防负收益）：',
      '   - 插件配置跨所有项目全局生效：单一仓库的构建命令、框架版本或业务规则不要写在这里（会跨项目污染并推高 +20%~23% 无效探索与 Token 成本），应建议用户移至该仓库的 AGENTS.md。',
      '   - 遵循精简原则：并行约束过多会导致模型遗漏指令（首因效应 + 注意力衰减）。每个启用阶段建议仅保留 3–5 条简短、可验证的跨项目通用规则（推荐 <= 400–600 字符；系统硬上限 1500 字符；Codex SessionStart 钩子上下文预算较小，阶段 1 建议控制在 400–600 字符内以免被截断）。',
      '   - 宁缺毋滥：某阶段没有明确高频收益时保持 enabled: false 且 text: ""。',
      '   - 安全红线：严禁包含任何 API Key、Token、密码、密钥片段、控制字符或本机绝对路径/用户名。',
      '5. 路由模式与模型搭配适配原则：',
      '   - 择优（ensemble）：3 个及以上候选方案时，插件会对每个候选做 12,000 字符上限截断，请约束阶段 2 输出结构简洁对齐，并提示阶段 1 按已核实事实而非篇幅长短对比（防止冗长偏见）。',
      '   - 极速（race）：优先短平快、零废话、结构化直接输出。',
      '   - 加速并发（parallel）：要求阶段 1/2 先冻结跨文件接口契约与互不重叠的 targetFiles，阶段 3 严守允许文件边界。',
      '   - 故障转移（serial）：强调增量、自包含修改，便于中断后经 Git diff 交接给备用模型；若含纯 HTTP 规划节点，要求阶段 1 填入关键代码上下文。',
      '   - 即时联网查询模型最新官方优化（不硬编码）：模型迭代极快，本模板刻意不内置具体模型的调优规则。生成建议前，请先实时联网检索上方队列中各模型 ID（及所配思考强度）的最新官方提示词指南与已知避坑点（如推理/非推理模型差异、推荐指令风格、格式偏好、示例/思维链正负收益等），在第一步简要注明检索依据（若当前无法联网，请明确标注 [未联网核实]）；将跨模型通用的正向优化融入最终 JSON，且严禁在 JSON 提示词中写死具体模型名，并在第一步标注哪些建议仅适用于当前路由模式。',
      '',
      '【必须按以下两步输出】',
      '第一步：可行性与收益评估表（逐条对照我的需求归类）',
      '- ✅ 可用 · 正向提升：保留并给出精炼后的写法与推荐阶段；',
      '- 🔀 需迁移阶段 / 移至仓库 AGENTS.md：说明为什么原位置不合适及正确归属（例如“查官方文档”从阶段 2 迁至阶段 1）；',
      '- ❌ 不可用 / 违反边界：明确剔除并指出触碰哪条沙箱或安全边界；',
      '- ⚠️ 负面收益 / 成本陷阱：冗长空话、与内置规则重复、或易诱发过度探索/高 Token 消耗，说明删改理由。',
      '',
      '第二步：只输出一个可直接导入的 ```json 代码块',
      `- 顶层固定为 {"format": "${STAGE_PROMPTS_EXPORT_FORMAT}", "stagePrompts": { ... }}`,
      '- 仅允许 overall / plan / implement 三个键（支持只输出需要更新的阶段进行合并导入，或完整输出三个阶段）。',
      '- 每项结构为 {"enabled": boolean, "text": string}，text <= 1500 字符，严禁密钥片段与控制字符。',
      '',
      '【示例 JSON】',
      '```json',
      exampleJson,
      '```',
    ].join('\n');
  }

  const formatCurrentEn = (label, key) => {
    const e = cur[key];
    const status = e.enabled
      ? `enabled (${e.text.length}/${MAX_STAGE_PROMPT_CHARS} chars)`
      : `disabled (${e.text.length}/${MAX_STAGE_PROMPT_CHARS} chars)`;
    return `- ${label} (${key}) — ${status}:\n${e.text || '(empty)'}`;
  };

  return [
    'Please audit my custom stage prompt requirements strictly against Model Scheduler’s real architecture and sandbox boundaries, classify what works / fails / helps / hurts, optimize the wording, and output an importable JSON block for Model Scheduler -> Stage Custom Prompts -> Import JSON.',
    '',
    '[My Requirements]',
    '(Describe the goals, checks, or formatting rules you want across the 3 stages, or paste your draft prompts here.)',
    '',
    '[Current Configured Stage Prompts]',
    formatCurrentEn('Stage 1 · Main Agent Requirements', 'overall'),
    formatCurrentEn('Stage 2 · Detail Planning Prompt', 'plan'),
    formatCurrentEn('Stage 3 · Implementation Prompt', 'implement'),
    ...(rc
      ? [
          '',
          '[Current Routing Modes & Active Model Queues]',
          `- Trigger mode: ${rc.triggerMode === 'global' ? 'global' : 'keywords'}`,
          `- Stage 2 (Detail Planning): ${modeLabelEn(rc.planMode)}${rc.planMode !== 'serial' ? `, count/concurrency=${rc.planConcurrency}` : ''}`,
          formatSlotsSnapshot(rc.planSlots, false),
          `- Stage 3 (Implementation): ${modeLabelEn(rc.implementMode)}${rc.implementMode === 'parallel' ? `, concurrency=${rc.implementConcurrency}` : ''}`,
          formatSlotsSnapshot(rc.implementSlots, false),
          ...detectRoutingObservations(false),
        ]
      : []),
    '',
    '[Model Scheduler Architecture & Hard Boundaries (Audit Every Item Against These)]',
    '1. Stage 1 · overall (Main Agent — high-level planning & research):',
    '   - Capabilities: web search, official docs lookup, MCP tools, and read-only repo inspection.',
    '   - Delivery: injected via session/skill instructions & routing summary (in keyword mode, applies only when a trigger phrase activates the workflow).',
    '   - Hard limits: cannot override safety, permissions, or trigger rules (or Antigravity native Orchestrator auto-yield policies).',
    '   - Best uses: requiring official docs/version verification, writing constraints into contextSummary before Stage 2, and defining measurable acceptance criteria & target file paths.',
    '2. Stage 2 · plan (Detail Planning — strictly READ-ONLY & OFFLINE sandbox):',
    '   - Layout: Built-in hard rules -> User additional requirements -> <task>/<context> data blocks (closing tags escaped, prefix cache preserved).',
    '   - Actual runner limits (all offline & non-mutating):',
    '     * opencode: runs with --agent plan and denies edit, bash, question, websearch, webfetch, and subagents;',
    '     * claude: hard-locks --tools Read,Glob,Grep;',
    '     * agy: built-in read-only file/search tools only (no shell or MCP);',
    '     * codex: --sandbox read-only with web-search disabled; dsh: read-only sandbox;',
    '     * pure HTTP mode: zero local file or shell tools (contextSummary only).',
    '   - Hard limits: NEVER ask Stage 2 to search the web, fetch online docs, call MCP tools, edit files, or run mutating commands (causes loops or hallucinated citations). Move web/docs lookups to Stage 1.',
    '   - Best uses: spec structure (numbered items, file paths, symbol/line), edge cases, cross-module regression risks, and [UNVERIFIED] honesty markers.',
    '3. Stage 3 · implement (Code Implementation — workspace edits & self-tests):',
    '   - Layout: Built-in rules & targetFiles boundary -> User additional requirements -> <task>/<specification> data blocks.',
    '   - Hard limits: may edit workspace files and run tests, but CANNOT touch unrelated files or paths outside targetFiles, bump versions, or run git commit/push unless explicitly requested.',
    '   - Best uses: item-by-item numbered execution checklists, mandatory targeted test execution, and reporting exact commands plus measured pass/fail counts.',
    '4. Global Scope & Empirical Prompt-Engineering Guardrails:',
    '   - Settings are GLOBAL across all repositories: keep single-repo build/test commands or framework-specific rules out of here (they pollute unrelated repos and add ~20%+ wasted steps/tokens); recommend placing them in the repo’s AGENTS.md instead.',
    '   - Keep enabled prompts concise: 3–5 short, verifiable cross-project rules (ideally <= 400–600 chars; hard ceiling 1500 chars; Codex SessionStart hook has a tighter context budget so keep Stage 1 within 400–600 chars to avoid truncation) to prevent instruction omission and attention decay.',
    '   - Leave unneeded stages disabled (enabled: false, text: "").',
    '   - Security: ZERO API keys, tokens, credentials, control characters, or local absolute paths/usernames.',
    '5. Routing-Mode & Model-Pairing Optimization Rules:',
    '   - Ensemble (ensemble): when there are 3+ candidates, each candidate is capped at 12,000 chars—keep Stage 2 output concise and comparable, and tell Stage 1 to compare candidates by verified facts rather than length (anti-verbosity bias).',
    '   - Race (race): keep output short, direct, and filler-free.',
    '   - Parallel (parallel): freeze cross-file interfaces and disjoint targetFiles in Stage 1/2; strictly guard boundaries in Stage 3.',
    '   - Serial failover (serial): favor self-contained incremental edits for clean Git-diff handoffs; if Stage 2 has any HTTP-only slot, remind Stage 1 to embed key code snippets in contextSummary.',
    '   - Live model-doc lookup (no hardcoded model rules): models iterate rapidly, so this template intentionally omits static per-model tips. Before writing Step 1 & Step 2, search online in real time for the latest official prompting guides and caveats of each configured model ID (and reasoning effort) listed above (e.g., reasoning vs. non-reasoning behavior, preferred instruction structure, formatting/example/CoT sensitivities). Briefly note the verified guidance in Step 1 (or explicitly flag [UNVERIFIED - offline] if web access is unavailable), apply only failover-safe cross-model optimizations to the generated JSON, never hardcode model names inside the JSON, and flag mode-specific advice in Step 1.',
    '',
    '[Required 2-Step Output]',
    'Step 1 — Feasibility & Impact Review Table (classify every requirement):',
    '- ✅ Valid · Positive Impact: keep, refine, and assign to the right stage;',
    '- 🔀 Relocate Stage / Move to AGENTS.md: explain why the original target is wrong and where it belongs (e.g., move official docs lookup from Stage 2 to Stage 1);',
    '- ❌ Invalid / Breaks Boundary: remove and cite the exact sandbox or safety rule violated;',
    '- ⚠️ Negative / Cost Trap: verbose boilerplate, duplicates built-in rules, or triggers needless exploration / wasted tokens.',
    '',
    'Step 2 — Output ONLY ONE importable ```json code block:',
    `- Top-level object: {"format": "${STAGE_PROMPTS_EXPORT_FORMAT}", "stagePrompts": { ... }}`,
    '- Allowed keys: overall, plan, implement (partial subset supported for Merge mode, or all 3).',
    '- Each value: {"enabled": boolean, "text": string}, text <= 1500 chars, no secret fragments or control chars.',
    '',
    '[Example JSON]',
    '```json',
    exampleJson,
    '```',
  ].join('\n');
}

function formatScenarioSlotsSnapshot(slots, isZh) {
  const list = Array.isArray(slots) ? slots : [];
  if (list.length === 0) return isZh ? '  （暂无启用节点）' : '  (no enabled slots)';
  return list
    .map((s, idx) => {
      const meta = [];
      if (s.model || s.effectiveModel) meta.push(s.model || s.effectiveModel);
      if (s.tokenGroup) meta.push(`group=${s.tokenGroup}`);
      if (s.effort) meta.push(`effort=${s.effort}`);
      if (s.runner && s.runner !== 'auto') meta.push(`runner=${s.runner}`);
      if (s.isHttpOnly) meta.push(isZh ? '纯 HTTP（无本地文件工具）' : 'HTTP-only (no local file tools)');
      return `  - #${idx + 1} ${s.providerId || s.providerName}${meta.length > 0 ? ` [${meta.join(', ')}]` : ''}`;
    })
    .join('\n');
}

function safeAuthoredModels(models) {
  const cleaned = (Array.isArray(models) ? models : [])
    .map((m) => String(m || '').trim().slice(0, 120))
    .filter(Boolean);
  return cleaned.length <= MAX_SCENARIO_AUTHORED_MODELS ? cleaned : [];
}

function collectScenarioActiveModels(rc) {
  const out = [];
  const seen = new Set();
  for (const s of [...(Array.isArray(rc?.planSlots) ? rc.planSlots : []), ...(Array.isArray(rc?.implementSlots) ? rc.implementSlots : [])]) {
    const m = String(s?.effectiveModel ?? s?.model ?? '').trim();
    if (!m) continue;
    const lower = m.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(m);
  }
  return out;
}

export function buildScenarioPresetsAiTemplate(lang = 'en', existingPresets = [], routingContext = null) {
  const isZh = lang === 'zh';
  const existing = normalizeScenarioPresets(existingPresets, []);
  const rc = routingContext && typeof routingContext === 'object' ? routingContext : null;
  const activeModels = collectScenarioActiveModels(rc);
  const existingLines = existing.map((p) => {
    const kws = p.keywords.join(', ');
    return `- id="${p.id}" | name="${p.name}" | mode=${p.matchMode} | keywords=[${kws}]`;
  });
  const exampleJson = JSON.stringify(
    {
      format: SCENARIO_PRESETS_EXPORT_FORMAT,
      presets: [
        {
          id: 'debug-fix',
          name: isZh ? 'Debug 排障' : 'Debug & Bugfix',
          enabled: true,
          matchMode: 'keyword_or_intent',
          keywords: isZh ? ['debug', '排查报错', '修复bug'] : ['debug', 'bugfix', 'root cause'],
          whenToUse: isZh
            ? '定位并修复报错、异常崩溃、回归缺陷或偶现问题'
            : 'Diagnose and fix crashes, regressions, failing tests, or runtime errors',
          routingOverride: {
            planMode: 'inherit',
            implementMode: 'serial',
            preferredPlanModels: [],
            preferredImplementModels: [],
            mismatchPolicy: 'fallback_to_global',
          },
          stagePrompts: {
            overall: {
              enabled: true,
              text: isZh
                ? '- 先收集完整复现步骤、报错栈与相关日志写入 contextSummary。\n- 涉及第三方库问题先查阅官方文档核实已知变更。'
                : '- Gather exact reproduction steps, stack trace, and logs into contextSummary.\n- Verify library behavior against official docs when relevant.',
            },
            plan: {
              enabled: true,
              text: isZh
                ? '- 只输出根因假设、验证路径、最小修复位置与回归风险。\n- 未能核实之处标记 [UNVERIFIED]。'
                : '- Output root-cause hypotheses, verification steps, minimal fix sites, and regression risks.\n- Mark unverified claims [UNVERIFIED].',
            },
            implement: {
              enabled: true,
              text: isZh
                ? '- 先补最小复现测试或针对性校验，再做最小改动修复并回报实测命令与输出。'
                : '- Add minimal repro check if practical, apply the smallest fix, and report exact test commands and outputs.',
            },
          },
          compatibility: {
            requiresPlanFileTools: true,
            authoredModels: safeAuthoredModels(activeModels),
          },
        },
      ],
    },
    null,
    2,
  );

  if (isZh) {
    return [
      '请根据我的需求，设计并生成可直接导入 Model Scheduler「路由与额度 → 场景预设与阶段提示词 → 导入 JSON」的多套场景预设 JSON。',
      '',
      '【我的场景需求】',
      '（例如：1. Debug 排障；2. 游戏功能开发；3. 插件开发；请写出你想约束的流程、规范或路由偏好）',
      '',
      '【当前已有预设（新增时请避开以下 id 与相互包含的关键词）】',
      ...(existingLines.length > 0 ? existingLines : ['（暂无）']),
      ...(rc
        ? [
            '',
            '【当前路由模式与已启用模型队列快照】',
            `- 阶段 2（细节规划）：${rc.planMode || 'serial'}`,
            formatScenarioSlotsSnapshot(rc.planSlots, true),
            `- 阶段 3（具体实施）：${rc.implementMode || 'serial'}`,
            formatScenarioSlotsSnapshot(rc.implementSlots, true),
            ...(activeModels.length > 0
              ? [`- 请即时联网检索当前模型（${activeModels.join(', ')}）的最新官方提示词指南与已知避坑点；若无法联网请明确标注 [未联网核实]，且不要在 prompt 正文内写死具体模型名，以保证故障转移安全。`]
              : []),
          ]
        : []),
      '',
      '【架构与合规硬边界】',
      '1. 按需渐进披露：系统常驻仅加载轻量目录索引（id/name/matchMode/keywords/whenToUse），命中后才加载该预设的三阶段正文；单次任务最多激活 1 套预设。',
      '2. 阶段能力限制：',
      '   - overall（阶段 1 主模型）：可联网查官方文档、用 MCP 与只读搜索；',
      '   - plan（阶段 2 细节规划）：严格只读无网沙箱（纯 HTTP 节点甚至没有本地文件工具），严禁要求阶段 2 联网/改文件/跑写命令；',
      '   - implement（阶段 3 具体实施）：仅改目标文件并自测，严禁擅自提交 git 或升版本号。',
      '3. 触发防冲突规则：',
      '   - 同一预设内关键词可重叠，不同预设间严禁重复或互为子串（不区分大小写，避免误触发）；',
      '   - matchMode 支持 keyword_or_intent（关键词或主模型语义识别，推荐）或 keyword_only（仅关键词触发）；',
      '   - 关键词触发模式下仅在主触发词激活工作流后才会匹配场景预设。',
      '4. 模型偏好（软绑定 + 自动降级）：',
      '   - routingOverride 默认全部设为 inherit / 空数组（跟随全局最稳妥）；',
      '   - 若某场景确实需要指定模式或优先模型，填写后若用户当前未配置或模型不可用，运行时会自动平滑回退全局队列，绝不报错阻断；',
      '   - compatibility.authoredModels 请记录本次参考的当前模型 ID，便于未来换代时自动提示校准。',
      '5. 字段限制：',
      `   - format 固定为 "${SCENARIO_PRESETS_EXPORT_FORMAT}"，最多 ${MAX_SCENARIO_PRESETS} 套预设；`,
      `   - id 仅允许 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$；name <= ${MAX_SCENARIO_NAME_CHARS} 字；whenToUse <= ${MAX_SCENARIO_WHEN_CHARS} 字；`,
      `   - keywords 最多 ${MAX_SCENARIO_KEYWORDS} 个，每个 <= ${MAX_SCENARIO_KEYWORD_CHARS} 字；`,
      `   - stagePrompts 每阶段 <= ${MAX_STAGE_PROMPT_CHARS} 字（推荐 200–500 字精炼可执行条目）；`,
      `   - preferredPlanModels / preferredImplementModels 最多 ${MAX_SCENARIO_PREFERRED_MODELS} 项，每项 {"providerId", "model", "tokenGroup"?}；`,
      '   - 严禁包含任何 API Key、Token、密码或本机绝对路径/用户名。',
      '',
      '【请按两步输出】',
      '第一步：简要说明每套预设的边界审查（如有需从阶段 2 移至阶段 1 的联网需求或过短关键词风险，请指出并注明模型指南是否已联网核实）。',
      '第二步：只输出一个可直接导入的 ```json 代码块。',
      '',
      '【示例 JSON】',
      '```json',
      exampleJson,
      '```',
    ].join('\n');
  }

  return [
    'Design and output an importable JSON block for Model Scheduler -> Routing & Quotas -> Scenario Presets & Stage Prompts -> Import JSON.',
    '',
    '[My Scenario Requirements]',
    '(e.g., 1. Debug & bugfix; 2. Game feature dev; 3. Plugin dev — list desired constraints and optional routing preferences.)',
    '',
    '[Existing Presets (avoid colliding with these IDs or overlapping keywords across presets)]',
    ...(existingLines.length > 0 ? existingLines : ['(none yet)']),
    ...(rc
      ? [
          '',
          '[Current Routing Modes & Active Model Queues]',
          `- Stage 2 (Detail Planning): ${rc.planMode || 'serial'}`,
          formatScenarioSlotsSnapshot(rc.planSlots, false),
          `- Stage 3 (Implementation): ${rc.implementMode || 'serial'}`,
          formatScenarioSlotsSnapshot(rc.implementSlots, false),
          ...(activeModels.length > 0
            ? [`- Search online in real time for the latest official prompting guides and caveats for (${activeModels.join(', ')}); if offline, mark [UNVERIFIED - offline]. Never hardcode model names inside prompt text so failover stays safe.`]
            : []),
        ]
      : []),
    '',
    '[Architecture & Compliance Rules]',
    '1. Progressive disclosure: only the lightweight catalog index stays resident; full prompts load on demand for at most ONE matched preset per task.',
    '2. Stage boundaries: overall (online docs/MCP/read-only), plan (strictly read-only offline; HTTP-only slots have no local file tools), implement (scoped edits & tests; no unrequested git commit/version bump).',
    '3. Keywords: no duplicate or substring-overlapping keywords across different presets (case-insensitive). matchMode is "keyword_or_intent" or "keyword_only".',
    '4. Soft routing overrides: default planMode/implementMode="inherit" and empty preferred arrays; unavailable preferred models automatically fall back to the global queue.',
    `5. Limits: format="${SCENARIO_PRESETS_EXPORT_FORMAT}", max ${MAX_SCENARIO_PRESETS} presets, name <= ${MAX_SCENARIO_NAME_CHARS}, whenToUse <= ${MAX_SCENARIO_WHEN_CHARS}, max ${MAX_SCENARIO_KEYWORDS} keywords (<= ${MAX_SCENARIO_KEYWORD_CHARS}), each stage prompt <= ${MAX_STAGE_PROMPT_CHARS} chars, max ${MAX_SCENARIO_PREFERRED_MODELS} preferred models per stage. ZERO secrets or local absolute paths.`,
    '',
    '[Output Format]',
    'Step 1: Briefly audit boundaries, keyword risks, and live model-guide checks.',
    'Step 2: Output ONLY ONE valid ```json code block.',
    '',
    '[Example JSON]',
    '```json',
    exampleJson,
    '```',
  ].join('\n');
}

export function buildScenarioPresetCalibrateAiTemplate(lang = 'en', preset, routingContext = null, compatReport = null) {
  const isZh = lang === 'zh';
  const rc = routingContext && typeof routingContext === 'object' ? routingContext : null;
  const activeModels = collectScenarioActiveModels(rc);
  const reasons = Array.isArray(compatReport?.reasons) ? compatReport.reasons : [];
  const presetPayload = JSON.stringify({ format: SCENARIO_PRESETS_EXPORT_FORMAT, presets: [preset] }, null, 2);

  if (isZh) {
    return [
      '请根据我当前真实的模型队列与路由模式，校准下面这套 Model Scheduler 场景预设（保留原 `id` 以便合并导入覆盖更新）。',
      '',
      '【当前检测到的兼容性差异】',
      ...(reasons.length > 0 ? reasons.map((r) => `- ${r}`) : ['- 需按当前活跃模型重新校验提示词效果']),
      ...(rc
        ? [
            '',
            '【当前路由模式与已启用模型队列】',
            `- 阶段 2（细节规划）：${rc.planMode || 'serial'}`,
            formatScenarioSlotsSnapshot(rc.planSlots, true),
            `- 阶段 3（具体实施）：${rc.implementMode || 'serial'}`,
            formatScenarioSlotsSnapshot(rc.implementSlots, true),
          ]
        : []),
      '',
      '【校准要求】',
      `1. 请即时联网检索当前活跃模型（${activeModels.join(', ') || '见上方队列'}）的最新官方提示词指南与已知避坑点（若无法联网请标注 [未联网核实]）。`,
      '2. 保留原 `id`，更新 `compatibility.authoredModels` 为上方当前模型列表；如阶段 2 含纯 HTTP 节点，确保阶段 1 提醒写入关键代码上下文且阶段 2 不假设有读文件工具。',
      '3. 对不可用的 preferredPlanModels / preferredImplementModels，清空或替换为当前实际存在的节点；严禁在提示词正文内写死具体模型名。',
      '4. 遵守阶段只读/无网/安全边界，只输出一个可直接合并导入的 ```json 代码块（含原 id）。',
      '',
      '【待校准预设 JSON】',
      '```json',
      presetPayload,
      '```',
    ].join('\n');
  }

  return [
    'Calibrate this Model Scheduler scenario preset to match my current active model queues and routing modes (keep the EXACT same `id` so Merge import updates it in place).',
    '',
    '[Detected Compatibility Issues]',
    ...(reasons.length > 0 ? reasons.map((r) => `- ${r}`) : ['- Re-verify prompt fit against current active models']),
    ...(rc
      ? [
          '',
          '[Current Routing Modes & Active Queues]',
          `- Stage 2 (Detail Planning): ${rc.planMode || 'serial'}`,
          formatScenarioSlotsSnapshot(rc.planSlots, false),
          `- Stage 3 (Implementation): ${rc.implementMode || 'serial'}`,
          formatScenarioSlotsSnapshot(rc.implementSlots, false),
        ]
      : []),
    '',
    '[Calibration Rules]',
    `1. Search online in real time for the latest official prompting guides for (${activeModels.join(', ') || 'current models listed above'}); mark [UNVERIFIED - offline] if web access is unavailable.`,
    '2. Keep the exact `id`, update `compatibility.authoredModels`, and account for any HTTP-only Stage 2 slot (embed code snippets in Stage 1 contextSummary; never assume file tools in Stage 2).',
    '3. Clear or remap any unavailable preferredPlanModels / preferredImplementModels; never hardcode model names inside prompt text.',
    '4. Output Step 1 (brief notes) and Step 2 (ONLY ONE valid ```json block).',
    '',
    '[Preset JSON to Calibrate]',
    '```json',
    presetPayload,
    '```',
  ].join('\n');
}

export function createRoutingTab(ctx) {
  const {
    byId,
    domId,
    idAttrs,
    qs,
    qsa,
    GRIP_ICON_SVG,
    applyIncomingToolResult,
    bumpStateEpoch,
    callTool,
    clampPct,
    clampRoutingConcurrencies,
    clearActivePointerDragCleanup,
    copyTextToClipboard,
    countEligibleStageModelsUi,
    createDragGhost,
    deferOrRenderForTabs,
    effortBadgeLabel,
    effortDisplayName,
    esc,
    extensions,
    fetchAgyQuota,
    fetchColabQuota,
    fetchOpencodeQuota,
    fetchProviderQuotas,
    filterStaleIncomingCooldowns,
    flushDeferredDragUpdates,
    flushDeferredEditUpdates,
    formatMoney,
    formatQueryTime,
    formatQuotaGroupName,
    formatQuotaWindowI18n,
    formatResetCountdownI18n,
    formatSlotDisplayTitle,
    getConfiguredPackyGroupsUi,
    getRefreshCooldownMs,
    getSlotStatusBadge,
    hostBridge,
    isConfigLockedByActiveRun,
    isConfigLockedError,
    isEditingFormInput,
    isRunnerOptionDisabledUi,
    isUnifiedPackyProviderUi,
    normalizeUiConcurrency,
    openExternalUrl,
    panelRoot,
    platformProfile,
    populateAddSlotDatalist,
    providerDisplayName,
    render,
    renderAfterMutation,
    renderEffortOptions,
    renderModelCombo,
    renderRefreshButtonMarkup,
    renderInfoTip,
    renderRunningLockBanner,
    runnerDisplayName,
    selectCopyShortcutToast,
    setActivePointerDragCleanup,
    setProviderQuotaLayoutCleanup,
    showToast,
    syncActiveRunsAfterLockError,
    syncHeaderHealth,
    tr,
    translateServerMessage,
    uiState,
  } = ctx;

  const saveRoutingLocked = async (payload, toastKey = 'toastPrioritySaved', triggerBtn = null, toastVars = null, { preserveView = false } = {}) => {
    if (uiState.routingSaving) return false;
    const startTab = uiState.tab;
    uiState.routingSaving = true;
    const epoch = bumpStateEpoch();
    uiState.pendingToolResult = null;
    uiState.pendingRenderAfterEdit = false;
    uiState.inFlightMutations++;
    if (triggerBtn) triggerBtn.disabled = true;
    const lockedSelects = [...panelRoot.querySelectorAll('[data-stage-mode], [data-stage-concurrency]')];
    lockedSelects.forEach((s) => {
      s.disabled = true;
    });
    try {
      const args = payload && (payload.routing || payload.failover) ? payload : { routing: payload };
      const res = await callTool('app_save_routing', args);
      if (epoch !== uiState.stateEpoch) return false;
      uiState.pendingToolResult = null;
      uiState.data.config = res.config;
      if (typeof extensions !== 'undefined') extensions?.syncExtraStateFromPayload?.(res, uiState);
      if (args.routing) uiState.editingSlot = null;
      uiState.routingSaving = false;
      showToast(toastVars ? tr(toastKey, toastVars) : tr(toastKey));
      renderAfterMutation(startTab, { preserveView });
      return true;
    } catch (e) {
      if (epoch !== uiState.stateEpoch) return false;
      showToast(e?.message || tr('actionFailed'));
      if (isConfigLockedError(e)) await syncActiveRunsAfterLockError(e);
      return false;
    } finally {
      uiState.inFlightMutations = Math.max(0, uiState.inFlightMutations - 1);
      uiState.routingSaving = false;
      const lockedByRun = isConfigLockedByActiveRun();
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = lockedByRun;
      panelRoot
        .querySelectorAll('[data-stage-mode], [data-stage-concurrency], [data-stage-prompt-toggle], [data-scenario-toggle], [data-scenario-calibrate]')
        .forEach((s) => {
          s.disabled = lockedByRun;
        });
      if (typeof byId === 'function') {
        for (const id of ['toggle-workflow-enabled', 'toggle-direct-model-enabled', 'btn-save-stage-prompts', 'btn-scenario-calibrate-all']) {
          const el = byId(id);
          if (!el) continue;
          if (id === 'btn-scenario-calibrate-all') {
            const hasPresets = Array.isArray(uiState.data?.config?.routing?.scenarioPresets) && uiState.data.config.routing.scenarioPresets.length > 0;
            el.disabled = lockedByRun || !hasPresets;
          } else {
            el.disabled = lockedByRun;
          }
        }
      }
      if (
        uiState.inFlightMutations === 0 &&
        (uiState.pendingRenderAfterEdit || uiState.pendingToolResult) &&
        !uiState.dragging &&
        !uiState.editingSlot &&
        !isEditingFormInput()
      ) {
        flushDeferredEditUpdates();
      }
    }
  };

  function renderQuotasTab() {
    const { config, agyQuota, clis } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const routingExt = typeof extensions !== 'undefined' ? extensions?.routing : null;
    const extCtx = { byId, domId, idAttrs, qs, qsa, uiState, tr, esc, formatMoney, formatQueryTime, renderRefreshButtonMarkup, renderInfoTip, isConfigLockedByActiveRun, openExternalUrl, panelRoot };
    const agyInstalled = clis?.agy?.installed;
    const agyProvider =
      Object.values(config.providers || {}).find(
        (p) => p && typeof p === 'object' && p.kind === 'subscription' && p.cli === 'agy',
      ) || {};
    const creditOverageActive = Boolean(
      agyProvider.agyAllowCreditOverages || agyQuota?.cliCreditsEnabled || agyQuota?.overageEnabled,
    );

    const reservePct = config.failover?.agyReservePercent ?? 5;
    let quotaBody = '';
    if (!agyInstalled) {
      quotaBody = `
        <div class="notice warn">
          <span>${esc(tr('agyCliMissing'))}</span>
          <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoInstall'))}</button>
        </div>`;
    } else if (uiState.quotaLoading && !agyQuota) {
      quotaBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
    } else if (!agyQuota) {
      quotaBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
    } else if (
      agyQuota.authMode === 'gemini_api_key' ||
      (agyQuota.authMode === 'adc' && (!Array.isArray(agyQuota.groups) || agyQuota.groups.length === 0))
    ) {
      quotaBody = `<div class="notice"><span class="badge badge-info">${esc(tr('agyAuthGeminiApiKeyBadge'))}</span><span>${esc(tr('agyAuthGeminiApiKeyNote'))}</span></div>`;
    } else if (!agyQuota.ok) {
      quotaBody = `<div class="notice warn"><span>${esc(tr('quotaReadFailed', { error: translateServerMessage(uiState.lang, agyQuota.error) || tr('loginAgyFirst') }))}</span></div>`;
    } else if (!Array.isArray(agyQuota.groups) || agyQuota.groups.length === 0) {
      quotaBody = `<div class="muted">${esc(translateServerMessage(uiState.lang, agyQuota.error) || tr('noQuotaData'))}</div>`;
    } else {
      quotaBody = `<div class="quota-grid">${agyQuota.groups
        .filter((g) => g && typeof g === 'object')
        .map((g) => {
          const pct = g.minRemainingPercent ?? 0;
          const pctSafe = clampPct(pct);
          const badgeCls = pctSafe <= reservePct ? 'badge-err' : pctSafe <= 25 ? 'badge-warn' : 'badge-ok';
          const winRows = (Array.isArray(g.windows) ? g.windows : [])
            .filter((w) => w && typeof w === 'object')
            .map((w) => {
              const wPct = clampPct(w.remainingPercent);
              const wBarCls = wPct <= reservePct ? 'low' : wPct <= 25 ? 'warn' : '';
              const resetStr = formatResetCountdownI18n(uiState.lang, w.resetAt);
              const resetPart = resetStr
                ? `<span class="quota-win-reset"> · ${esc(resetStr)}</span>`
                : wPct >= 100
                  ? `<span class="quota-win-reset"> · ${esc(tr('quotaFull'))}</span>`
                  : '';
              return `
                <div class="quota-win-row">
                  <div class="quota-win-head">
                    <span class="quota-win-label">${esc(formatQuotaWindowI18n(uiState.lang, w.window))}</span>
                    <span class="quota-win-val">${wPct}%${resetPart}</span>
                  </div>
                  <div class="progress-track"><div class="progress-fill ${wBarCls}" style="width:${wPct}%"></div></div>
                </div>`;
            })
            .join('');
          return `
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(formatQuotaGroupName(g.group))}</strong>
                <span class="badge ${badgeCls}">${pctSafe}%</span>
              </div>
              <div class="quota-windows">${winRows}</div>
            </div>`;
        })
        .join('')}</div>`;
    }

    const quotaTime = formatQueryTime(agyQuota?.fetchedAt);

    const providerQuotas = uiState.data.providerQuotas || {};
    const balanceAuthMap = uiState.data.balanceAuth || {};
    const rawPaygProviders = Object.values(config.providers || {}).filter((p) => {
      if (!p || p.kind !== 'payg' || !p.enabled) return false;
      const q = Object.hasOwn(providerQuotas, p.id) ? providerQuotas[p.id] : null;
      const bAuth = Object.hasOwn(balanceAuthMap, p.id) ? balanceAuthMap[p.id] : null;
      return isProviderShownInQuotaCard(p, q, { balanceAuth: bAuth });
    });
    const paygProviders = resolveProviderQuotaOrder(config.routing?.providerQuotaOrder, rawPaygProviders);
    let providerQuotaCard = '';
    if (paygProviders.length > 0) {
      const canReorderProviders = paygProviders.length > 1;
      const providerDragHint = tr('providerQuotaDragHint');
      const activePqFilter = uiState.providerQuotaFilter === 'attention' ? 'attention' : 'all';
      const activePqSearch = String(uiState.providerQuotaSearch || '').trim().toLowerCase();
      const hasActivePqFilter = activePqFilter === 'attention' || activePqSearch.length > 0;
      const renderProviderQuotaHandle = (p, idx) => {
        if (!canReorderProviders) return '';
        const handleLabel = `${p.name} · ${providerDragHint}`;
        return `<button type="button" class="drag-handle provider-quota-drag-handle" data-provider-quota-drag-idx="${idx}" data-provider-quota-drag-id="${esc(p.id)}" title="${esc(providerDragHint)}" aria-label="${esc(handleLabel)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>`;
      };
      const isProviderQuotaAttention = (q, keyList) => {
        if (keyList.length === 0) return true;
        if (q && (!q.ok || !q.summary) && q.errorCode !== 'unsupported') return true;
        if (
          q?.ok &&
          q?.summary &&
          typeof q.summary.remainingPercent === 'number' &&
          Number.isFinite(q.summary.remainingPercent) &&
          clampPct(q.summary.remainingPercent) <= Math.max(reservePct, 25)
        ) {
          return true;
        }
        return false;
      };
      const buildPqSearchText = (p, keyList) => {
        const parts = [p.name || '', p.id || '', p.baseUrl || p.defaultBaseUrl || ''];
        for (const k of keyList) {
          if (k.groupSource === 'inferred') continue;
          const kGroups =
            Array.isArray(k.tokenGroups) && k.tokenGroups.length > 0
              ? k.tokenGroups
              : k.tokenGroup
                ? [k.tokenGroup]
                : [];
          for (const rawG of kGroups) {
            const g = String(rawG || '').trim().toLowerCase();
            if (g) parts.push(g);
          }
        }
        return parts.join(' ').toLowerCase();
      };
      let attentionCount = 0;
      let visibleCount = 0;
      const pqBoxes = paygProviders
        .map((p, idx) => {
          const q = Object.hasOwn(providerQuotas, p.id) ? providerQuotas[p.id] : null;
          const keyList =
            uiState.data.keys && Object.hasOwn(uiState.data.keys, p.id) && Array.isArray(uiState.data.keys[p.id])
              ? uiState.data.keys[p.id].filter((k) => k && typeof k === 'object')
              : [];
          const isAttention = isProviderQuotaAttention(q, keyList);
          if (isAttention) attentionCount++;
          const searchText = buildPqSearchText(p, keyList);
          const isHiddenByFilter =
            (activePqFilter === 'attention' && !isAttention) ||
            (activePqSearch.length > 0 && !searchText.includes(activePqSearch));
          if (!isHiddenByFilter) visibleCount++;
          const itemAttrs = `class="quota-box provider-quota-item" data-provider-quota-id="${esc(p.id)}" data-provider-quota-idx="${idx}" data-pq-attention="${isAttention ? '1' : '0'}" data-pq-search-text="${esc(searchText)}"${isHiddenByFilter ? ' hidden' : ''}`;
          if (keyList.length === 0) {
            const noKeyLabel = tr('noKeyConfigured');
            return `
              <div ${itemAttrs}>
                <div class="provider-quota-head">
                  ${renderProviderQuotaHandle(p, idx)}
                  <strong class="provider-quota-name" title="${esc(p.name)}">${esc(p.name)}</strong>
                  <span class="badge badge-warn provider-quota-badge" title="${esc(noKeyLabel)}">${esc(noKeyLabel)}</span>
                </div>
                <div class="muted provider-quota-sub"><button type="button" class="tab-footer-link" data-goto-tab="keys" data-goto-key-pool="${esc(p.id)}">${esc(tr('gotoKeys'))}</button></div>
              </div>`;
          }
          if (!q) {
            const statusText = uiState.providerQuotaLoading ? tr('queryingBalance') : tr('keyUnknown');
            const subNotQueried = tr('balanceNotQueried');
            return `
              <div ${itemAttrs}>
                <div class="provider-quota-head">
                  ${renderProviderQuotaHandle(p, idx)}
                  <strong class="provider-quota-name" title="${esc(p.name)}">${esc(p.name)}</strong>
                  <span class="badge badge-muted provider-quota-badge" title="${esc(statusText)}">${esc(statusText)}</span>
                </div>
                <div class="muted provider-quota-sub" title="${esc(subNotQueried)}">${esc(subNotQueried)}</div>
              </div>`;
          }
          if (!q.ok || !q.summary) {
            const reason =
              q.errorCode === 'needs_system_token'
                ? tr('balanceNeedsSystemToken')
                : q.errorCode === 'unsupported'
                  ? tr('balanceUnsupported')
                  : q.errorCode === 'auth_failed'
                    ? tr('balanceAuthFailed')
                    : translateServerMessage(uiState.lang, q.error) || tr('balanceQueryFailed');
            const badgeCls = q.errorCode === 'unsupported' ? 'badge-muted' : 'badge-warn';
            const fallbackUrl = p.baseUrl || p.defaultBaseUrl || '';
            return `
              <div ${itemAttrs}>
                <div class="provider-quota-head">
                  ${renderProviderQuotaHandle(p, idx)}
                  <strong class="provider-quota-name" title="${esc(p.name)}">${esc(p.name)}</strong>
                  <span class="badge ${badgeCls} provider-quota-badge" title="${esc(reason)}">${esc(reason)}</span>
                </div>
                <div class="muted mono provider-quota-sub"${q.errorCode !== 'needs_system_token' && fallbackUrl ? ` title="${esc(fallbackUrl)}"` : ''}>
                  ${
                    q.errorCode === 'needs_system_token'
                      ? `<button type="button" class="tab-footer-link" data-goto-provider="${esc(p.id)}">${esc(tr('packyBalanceAuthTitle'))}</button>`
                      : esc(fallbackUrl)
                  }
                </div>
              </div>`;
          }
          const s = q.summary;
          const hasNum = (v) => typeof v === 'number' && Number.isFinite(v);
          const badgeText = s.unlimited
            ? tr('balanceUnlimited')
            : hasNum(s.remaining)
              ? formatMoney(s.remaining, s.currency)
              : hasNum(s.used)
                ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
                : tr('ready');
          const pct = hasNum(s.remainingPercent) ? clampPct(s.remainingPercent) : null;
          const badgeCls = pct !== null && pct <= reservePct ? 'badge-err' : pct !== null && pct <= 25 ? 'badge-warn' : 'badge-ok';
          // Balance-only tile: show remaining balance; fall back to used amount when the provider exposes no remaining value.
          const subText = hasNum(s.remaining)
            ? tr('balanceRemaining', { val: formatMoney(s.remaining, s.currency) })
            : !s.unlimited && hasNum(s.used)
              ? tr('balanceUsedOnly', { used: formatMoney(s.used, s.currency) })
              : '';
          return `
            <div ${itemAttrs}>
              <div class="provider-quota-head">
                ${renderProviderQuotaHandle(p, idx)}
                <strong class="provider-quota-name" title="${esc(p.name)}">${esc(p.name)}</strong>
                <span class="badge ${badgeCls} provider-quota-badge" title="${esc(badgeText)}">${esc(badgeText)}</span>
              </div>
              ${subText ? `<div class="muted provider-quota-sub" title="${esc(subText)}">${esc(subText)}</div>` : ''}
            </div>`;
        })
        .join('');

      const latestPqMs = paygProviders.reduce((acc, p) => {
        const rec = Object.hasOwn(providerQuotas, p.id) ? providerQuotas[p.id] : null;
        if (!rec || rec.errorCode === 'no_key' || !rec.checkedAt) return acc;
        const tMs = Date.parse(rec.checkedAt);
        return Number.isFinite(tMs) && tMs > acc ? tMs : acc;
      }, 0);
      const pqTime = latestPqMs > 0 ? formatQueryTime(latestPqMs) : '';

      providerQuotaCard = `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('providerQuotasTitle'))}</h2>
              ${renderInfoTip({ id: 'provider-quotas-layout', title: tr('providerQuotasTitle'), text: tr('providerQuotasLayoutHint'), icon: 'question' })}
              <span class="badge badge-muted">${paygProviders.length}</span>
              ${pqTime ? `<span class="muted">${esc(pqTime)}</span>` : ''}
            </div>
            ${renderRefreshButtonMarkup({ id: 'btn-refresh-provider-quotas', key: 'providers' })}
          </div>
          <div class="provider-quota-toolbar" data-provider-quota-toolbar="1" role="region" aria-label="${esc(tr('providerQuotaFilterLabel'))}"${hasActivePqFilter ? '' : ' hidden'}>
            <div class="provider-quota-filter-group">
              <button type="button" class="provider-quota-filter-btn${activePqFilter === 'all' ? ' is-active' : ''}" data-pq-filter="all" aria-pressed="${activePqFilter === 'all' ? 'true' : 'false'}">
                <span>${esc(tr('providerQuotaFilterAll'))}</span>
                <span class="provider-quota-filter-count">${paygProviders.length}</span>
              </button>
              <button type="button" class="provider-quota-filter-btn${activePqFilter === 'attention' ? ' is-active' : ''}" data-pq-filter="attention" aria-pressed="${activePqFilter === 'attention' ? 'true' : 'false'}">
                <span>${esc(tr('providerQuotaFilterAttention'))}</span>
                <span class="provider-quota-filter-count">${attentionCount}</span>
              </button>
            </div>
            <div class="provider-quota-search-wrap">
              <input
                type="search"
                class="provider-quota-search"
                data-pq-search="1"
                value="${esc(uiState.providerQuotaSearch || '')}"
                placeholder="${esc(tr('providerQuotaSearchPlaceholder'))}"
                aria-label="${esc(tr('providerQuotaSearchPlaceholder'))}"
                autocomplete="off"
                spellcheck="false"
              />
              <button type="button" class="provider-quota-search-clear" data-pq-search-clear="1" aria-label="${esc(tr('clear'))}"${activePqSearch ? '' : ' hidden'}>×</button>
            </div>
          </div>
          <div class="provider-quota-grid-wrap" data-provider-quota-wrap="1">
            <div class="provider-quota-grid" data-provider-quota-grid="1" data-scroll-id="provider-quota-grid">${pqBoxes}</div>
            <div class="muted provider-quota-empty" data-pq-empty="1"${visibleCount > 0 ? ' hidden' : ''}>${esc(tr('providerQuotaNoMatches'))}</div>
          </div>
        </section>`;
    }

    const opencodeProviders = Object.values(config.providers || {}).filter((p) => p && p.cli === 'opencode' && p.enabled);
    const opencodeQuota = uiState.data.opencodeQuota || null;
    let opencodeQuotaCard = '';
    const ocKeys =
      opencodeProviders.length > 0
        ? opencodeProviders.flatMap((p) =>
            uiState.data.keys && Object.hasOwn(uiState.data.keys, p.id) && Array.isArray(uiState.data.keys[p.id])
              ? uiState.data.keys[p.id].filter((k) => k && typeof k === 'object')
              : [],
          )
        : [];
    if (opencodeProviders.length > 0 && ocKeys.length > 0) {
      const ocTime = formatQueryTime(opencodeQuota?.fetchedAt);
      let ocBody = '';
      if (uiState.opencodeQuotaLoading && !opencodeQuota) {
        ocBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
      } else if (!opencodeQuota) {
        ocBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
      } else if (!opencodeQuota.ok) {
        const errMsg =
          opencodeQuota.errorCode === 'no_subscription'
            ? tr('opencodeQuotaNoSub')
            : opencodeQuota.errorCode === 'auth_failed'
              ? tr('balanceAuthFailed')
              : translateServerMessage(uiState.lang, opencodeQuota.error) || tr('balanceQueryFailed');
        ocBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
      } else {
        const winLabel = (id) =>
          id === 'rolling' ? tr('opencodeWinRolling') : id === 'weekly' ? tr('opencodeWinWeekly') : tr('opencodeWinMonthly');
        const winBoxes = (Array.isArray(opencodeQuota.windows) ? opencodeQuota.windows : [])
          .filter((w) => w && typeof w === 'object')
          .map((w) => {
            const pct = clampPct(w.remainingPercent);
            const barCls = pct <= reservePct ? 'low' : pct <= 25 ? 'warn' : '';
            const badgeCls = pct <= reservePct ? 'badge-err' : pct <= 25 ? 'badge-warn' : 'badge-ok';
            const resetStr = formatResetCountdownI18n(uiState.lang, w.resetsAt);
            const statusPart =
              w.status === 'rate-limited'
                ? tr('opencodeRateLimited')
                : resetStr || (pct >= 100 ? tr('quotaFull') : '');
            return `
              <div class="quota-box">
                <div class="card-header">
                  <strong>${esc(winLabel(w.id))}</strong>
                  <span class="badge ${badgeCls}">${pct}%</span>
                </div>
                <div class="progress-track"><div class="progress-fill ${barCls}" style="width:${pct}%"></div></div>
                <div class="muted">${esc(statusPart)}</div>
              </div>`;
          })
          .join('');
        ocBody = `<div class="quota-grid">${winBoxes}</div>`;
      }

      opencodeQuotaCard = `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('opencodeQuotaTitle'))}</h2>
              ${ocTime ? `<span class="muted">${esc(ocTime)}</span>` : ''}
            </div>
            ${renderRefreshButtonMarkup({ id: 'btn-refresh-opencode-quota', key: 'opencode', unavailable: ocKeys.length === 0 })}
          </div>
          ${ocBody}
        </section>`;
    }

    const colabMonitorCfg = config.colabMonitor || { enabled: false, authMode: 'oauth2', lowBalanceThreshold: 0 };
    const colabQuota = uiState.data.colabQuota || null;
    let colabQuotaCard = '';
    if (colabMonitorCfg.enabled) {
      const colabInstalled = Boolean(clis?.colab?.installed);
      const colabTime = formatQueryTime(colabQuota?.fetchedAt);
      const authMode = colabMonitorCfg.authMode === 'adc' ? 'adc' : 'oauth2';
      const lowBalThreshold = Number(colabMonitorCfg.lowBalanceThreshold) || 0;
      const isLowBal = Boolean(
        colabQuota?.ok &&
          typeof colabQuota.balance === 'number' &&
          lowBalThreshold > 0 &&
          colabQuota.balance <= lowBalThreshold,
      );
      const loginCmd =
        authMode === 'adc'
          ? 'gcloud auth application-default login --scopes="openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory"'
          : (() => {
              const rawPath = String(clis?.colab?.displayPath || clis?.colab?.executable || '').trim();
              if (!rawPath || clis?.colab?.inPath !== false) return 'colab usage';
              if (/^(?:[a-zA-Z]:[\\/]|\\\\)/u.test(rawPath)) return `& '${rawPath.replace(/'/gu, "''")}' usage`;
              return /^[A-Za-z0-9_./-]+$/u.test(rawPath) ? `${rawPath} usage` : `'${rawPath.replace(/'/gu, "'\\''")}' usage`;
            })();
      let colabBody = '';
      if (!colabInstalled) {
        colabBody = `
          <div class="notice">
            <span>${esc(tr('colabCliMissing'))}</span>
            <button type="button" class="btn btn-sm" data-goto-tab="clis">${esc(tr('gotoInstall'))}</button>
          </div>`;
      } else if (uiState.colabQuotaLoading && !colabQuota) {
        colabBody = `<div class="muted">${esc(tr('loadingQuota'))}</div>`;
      } else if (!colabQuota) {
        colabBody = `<div class="muted">${esc(tr('clickRefreshQuota'))}</div>`;
      } else if (!colabQuota.ok) {
        if (colabQuota.errorCode === 'not_logged_in') {
          colabBody = `
            <div class="notice warn notice-stack">
              <span>${esc(tr('colabNotLoggedIn'))}</span>
              <div class="cmd-row">
                <code class="mono cmd-code" data-colab-login-cmd="1">${esc(loginCmd)}</code>
                <button type="button" class="btn btn-sm" data-copy-cli-cmd="${esc(loginCmd)}" data-colab-login-cmd="1">${esc(tr('copyCommand'))}</button>
              </div>
            </div>`;
        } else {
          const errMsg =
            colabQuota.errorCode === 'auth_failed'
              ? tr('colabAuthFailed')
              : colabQuota.errorCode === 'keyring_error'
                ? tr('colabKeyringError')
                : translateServerMessage(uiState.lang, colabQuota.error) || tr('balanceQueryFailed');
          colabBody = `<div class="notice warn"><span>${esc(errMsg)}</span></div>`;
        }
      } else {
        const bal = typeof colabQuota.balance === 'number' && Number.isFinite(colabQuota.balance) ? colabQuota.balance : 0;
        const rate = typeof colabQuota.rateHourly === 'number' && Number.isFinite(colabQuota.rateHourly) ? colabQuota.rateHourly : 0;
        const count =
          typeof colabQuota.assignmentsCount === 'number' && Number.isInteger(colabQuota.assignmentsCount)
            ? colabQuota.assignmentsCount
            : 0;
        const estHrs =
          typeof colabQuota.estimatedHoursRemaining === 'number' && Number.isFinite(colabQuota.estimatedHoursRemaining)
            ? colabQuota.estimatedHoursRemaining
            : null;
        const balBadgeCls = bal <= 0 ? 'badge-err' : isLowBal ? 'badge-warn' : 'badge-ok';
        const activeBadgeCls = count > 0 ? 'badge-info' : 'badge-muted';
        const rateSub = estHrs !== null ? tr('colabEstHours', { hours: estHrs.toFixed(1) }) : tr('colabNoConsumption');
        colabBody = `
          <div class="quota-grid">
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricBalance'))}</strong>
                <span class="badge ${balBadgeCls}">${esc(bal.toFixed(2))} CU</span>
              </div>
            </div>
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricRate'))}</strong>
                <span class="badge badge-muted">${esc(rate.toFixed(2))} CU/hr</span>
              </div>
              <div class="muted">${esc(rateSub)}</div>
            </div>
            <div class="quota-box">
              <div class="card-header">
                <strong>${esc(tr('colabMetricActive'))}</strong>
                <span class="badge ${activeBadgeCls}">${esc(String(count))}</span>
              </div>
            </div>
          </div>`;
      }

      colabQuotaCard = `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(tr('colabQuotaTitle'))}</h2>
              ${isLowBal ? `<span class="badge badge-warn">${esc(tr('colabLowBalanceBadge'))}</span>` : ''}
              ${colabTime ? `<span class="muted">${esc(colabTime)}</span>` : ''}
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" data-goto-tab="colab">${esc(tr('colabManageRuntimes'))}</button>
              ${renderRefreshButtonMarkup({ id: 'btn-refresh-colab-quota', key: 'colab', unavailable: !colabInstalled })}
            </div>
          </div>
          ${colabBody}
        </section>`;
    }

    const topCardsHtml = routingExt?.renderTopCards ? routingExt.renderTopCards(extCtx) : '';
    const isAgyHost = (platformProfile?.builtinProviderId ?? 'agy') === 'agy';
    const showAgyQuotaCard = routingExt?.isAgyQuotaVisible ? routingExt.isAgyQuotaVisible(uiState.data) : true;
    const isAgyQuotaNotSignedIn = (q) =>
      Boolean(
        q &&
          !q.ok &&
          (q.errorCode === 'not_signed_in' ||
            /please\s+sign\s+in|not\s+(?:signed|logged)\s+in|launch\s+the\s+cli\s+without\s+arguments\s+to\s+sign\s+in/iu.test(
              String(q.error || ''),
            )),
      );
    const renderAgyQuotaCard =
      showAgyQuotaCard && (isAgyHost || (agyInstalled && agyQuota && !isAgyQuotaNotSignedIn(agyQuota)));
    const agyQuotaCard = renderAgyQuotaCard ? `
      <section class="card">
        <div class="card-header">
          <div class="card-title-row">
            <h2 class="card-title">${esc(tr('agyQuotaTitle'))}</h2>
            ${renderInfoTip({ id: 'agy-quota', title: tr('agyQuotaTitle'), text: tr('agyChannelInfoHint') })}
            ${creditOverageActive ? `<span class="badge badge-info">${esc(tr('agyCreditOverageActiveBadge'))}</span>` : ''}
            ${quotaTime ? `<span class="muted">${esc(quotaTime)}</span>` : ''}
          </div>
          ${renderRefreshButtonMarkup({ id: 'btn-refresh-quota', key: 'agy', unavailable: !agyInstalled })}
        </div>
        ${quotaBody}
      </section>` : '';

    const cardHtmlById = {
      host: topCardsHtml.trim(),
      agy: agyQuotaCard.trim(),
      opencode: opencodeQuotaCard.trim(),
      providers: providerQuotaCard.trim(),
      colab: colabQuotaCard.trim(),
    };
    const effectiveQuotaOrder = resolveQuotaCardOrder(config.routing?.quotaCardOrder, isAgyHost);
    const visibleQuotaCards = effectiveQuotaOrder
      .map((id) => ({ id, html: cardHtmlById[id] || '' }))
      .filter((item) => Boolean(item.html));
    const quotaDragHint = tr('dragHint');
    const quotaCardsStackHtml =
      visibleQuotaCards.length > 0
        ? `<div class="quota-card-stack" data-quota-card-list="1">
            ${visibleQuotaCards
              .map(
                (item, idx) => `
              <div class="quota-card-sortable" data-quota-card-id="${esc(item.id)}" data-quota-card-idx="${idx}">
                <button type="button" class="drag-handle quota-card-drag-handle" data-quota-card-drag-idx="${idx}" title="${esc(quotaDragHint)}" aria-label="${esc(quotaDragHint)}"${configLocked || visibleQuotaCards.length <= 1 ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>
                <div class="quota-card-content">
                  ${item.html}
                </div>
              </div>`,
              )
              .join('')}
          </div>`
        : `<section class="card" ${idAttrs('quotas-empty-card')}>
          <div class="muted">${esc(tr('quotasEmptyHint'))}</div>
          <div class="inline-form mt-2">
            <button type="button" class="btn btn-sm" data-goto-tab="providers">${esc(tr('tabProviders'))}</button>
            <button type="button" class="btn btn-sm" data-goto-tab="routing">${esc(tr('tabRouting'))}</button>
          </div>
        </section>`;

    return `
      ${renderRunningLockBanner()}
      ${quotaCardsStackHtml}`;
  }

  function renderRoutingTab() {
    const { config, clis } = uiState.data;
    const configLocked = isConfigLockedByActiveRun();
    const routingExt = typeof extensions !== 'undefined' ? extensions?.routing : null;
    const extCtx = { byId, domId, idAttrs, qs, qsa, uiState, tr, esc, formatMoney, formatQueryTime, renderRefreshButtonMarkup, renderInfoTip, isConfigLockedByActiveRun, openExternalUrl, panelRoot };
    const isAgyHost = (platformProfile?.builtinProviderId ?? 'agy') === 'agy';
    const showAgyQuotaCard = routingExt?.isAgyQuotaVisible ? routingExt.isAgyQuotaVisible(uiState.data) : true;
    const f = config.failover || {};
    const renderStageQueue = (stage, title, opts = {}) => {
      const bare = Boolean(opts?.bare);
      const pane = Boolean(opts?.pane);
      const routing = config.routing && typeof config.routing === 'object' ? config.routing : {};
      const slots = Array.isArray(routing[stage]) ? routing[stage] : [];
      const isSerialOnly = Boolean(routingExt?.isSerialOnlyStage?.(stage));
      const curMode = isSerialOnly
        ? 'serial'
        : stage === 'plan'
          ? routing.planMode || 'serial'
          : routing.implementMode || 'serial';
      const modeOptions =
        isSerialOnly
          ? ''
          : stage === 'plan'
            ? `<option value="serial" ${curMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
             <option value="parallel" ${curMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>
             <option value="race" ${curMode === 'race' ? 'selected' : ''}>${esc(tr('routingModeRace'))}</option>
             <option value="ensemble" ${curMode === 'ensemble' ? 'selected' : ''}>${esc(tr('routingModeEnsemble'))}</option>`
            : `<option value="serial" ${curMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
             <option value="parallel" ${curMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>`;
      const showConcurrencySelect =
        !isSerialOnly &&
        ((stage === 'plan' && ['parallel', 'race', 'ensemble'].includes(curMode)) ||
          (stage === 'implement' && curMode === 'parallel'));
      const maxSelectable = isSerialOnly ? 0 : Math.min(4, countEligibleStageModelsUi(stage, curMode));
      const savedConcurrency =
        stage === 'plan'
          ? routing.planConcurrency ?? routing.maxParallel ?? 2
          : routing.implementConcurrency ?? routing.maxParallel ?? 2;
      let concurrencyHtml = '';
      if (showConcurrencySelect && maxSelectable >= 2) {
        const selectedVal = Math.min(normalizeUiConcurrency(savedConcurrency, 2), maxSelectable);
        const optionKey = curMode === 'parallel' ? 'routingMaxParallelOption' : 'routingModelCountOption';
        const options = [];
        for (let n = 2; n <= maxSelectable; n++) {
          options.push(
            `<option value="${n}" ${selectedVal === n ? 'selected' : ''}>${esc(tr(optionKey, { n }))}</option>`,
          );
        }
        concurrencyHtml = `<select data-stage-concurrency="${stage}" aria-label="${esc(tr('routingConcurrencySelectLabel'))}"${uiState.routingSaving || configLocked ? ' disabled' : ''}>${options.join('')}</select>`;
      }
      const dragHint = tr('dragHint');
      const rows =
        slots.length === 0
          ? `<div class="muted">${esc(tr('queueEmpty'))}</div>`
          : slots
              .map((slot, idx) => {
                if (!slot || typeof slot !== 'object') return '';
                const provName = providerDisplayName(slot.providerId);
                const provObj =
                  config.providers && Object.hasOwn(config.providers, slot.providerId)
                    ? config.providers[slot.providerId]
                    : null;
                const isSub = provObj?.kind === 'subscription';
                const isAgy = provObj?.cli === 'agy';
                const isUnifiedPacky = isUnifiedPackyProviderUi(provObj);
                const slotGroup = String(slot.tokenGroup || '').trim().toLowerCase();
                const displayTitle = formatSlotDisplayTitle(slot, provName);
                const showProvBadge = provName && provName.toLowerCase() !== displayTitle.toLowerCase();
                const isEditing = !configLocked && Boolean(slot.id) && uiState.editingSlot?.stage === stage && uiState.editingSlot?.slotId === slot.id;
                if (isEditing) {
                  const rawRunner = slot.runner || 'auto';
                  const curRunner = isRunnerOptionDisabledUi(provObj, rawRunner, slotGroup) ? 'auto' : rawRunner;
                  const curEffort = isAgy ? '' : slot.effort || '';
                  const rawPackyGroupOpts = isUnifiedPacky ? getConfiguredPackyGroupsUi(slot.providerId) : [];
                  const packyGroupOpts = routingExt?.filterSlotPackyGroups
                    ? routingExt.filterSlotPackyGroups(stage, rawPackyGroupOpts, provObj)
                    : rawPackyGroupOpts;
                  return `
            <div class="slot-row slot-row-stack" data-slot-stage="${stage}" data-slot-index="${idx}">
              <div class="inline-form">
                <div class="field">
                  <label>${esc(tr('slotDisplayName'))}</label>
                  <input type="text" class="edit-slot-label" value="${esc(displayTitle)}" placeholder="${esc(tr('slotDisplayPlaceholder'))}" />
                </div>
                ${
                  isUnifiedPacky
                    ? `<div class="field field-packy-group">
                        <label>${esc(tr('packySlotGroupLabel'))}</label>
                        <select class="edit-slot-packy-group">
                          ${
                            packyGroupOpts.length === 0
                              ? `<option value="">${esc(tr('packySlotGroupSelectPlaceholder'))}</option>`
                              : packyGroupOpts
                                  .map(
                                    (g) =>
                                      `<option value="${esc(g)}" ${g === slotGroup ? 'selected' : ''}>${esc(g)}</option>`,
                                  )
                                  .join('')
                          }
                        </select>
                      </div>`
                    : ''
                }
                <div class="field field-model">
                  <label>${esc(tr('slotModelId'))}</label>
                  ${renderModelCombo({ inputClass: 'edit-slot-model', providerId: slot.providerId, tokenGroup: slotGroup, value: slot.model || '', placeholder: tr('slotModelPlaceholder') })}
                </div>
                ${
                  isSerialOnly
                    ? ''
                    : `<div class="field field-compact">
                  <label>${esc(tr('slotRunner'))}</label>
                  <select class="edit-slot-runner" ${Boolean(routingExt?.isRunnerLockedToAuto?.(stage, provObj)) || (isSub && provObj?.cli !== 'opencode') ? 'disabled' : ''}>
                    <option value="auto" ${curRunner === 'auto' ? 'selected' : ''}>${esc(tr('runnerAuto'))}</option>
                    ${stage === 'plan' ? `<option value="http" ${curRunner === 'http' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'http', slotGroup) ? 'disabled' : ''}>${esc(tr('runnerHttp'))}</option>` : ''}
                    <option value="codex" ${curRunner === 'codex' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'codex', slotGroup) ? 'disabled' : ''}>Codex</option>
                    <option value="claude" ${curRunner === 'claude' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'claude', slotGroup) ? 'disabled' : ''}>Claude</option>
                    <option value="dsh" ${curRunner === 'dsh' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'dsh', slotGroup) ? 'disabled' : ''}>DeepSeek Harness</option>
                    <option value="opencode" ${curRunner === 'opencode' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'opencode', slotGroup) ? 'disabled' : ''}>OpenCode</option>
                    <option value="pi" ${curRunner === 'pi' ? 'selected' : ''} ${isRunnerOptionDisabledUi(provObj, 'pi', slotGroup) ? 'disabled' : ''}>Pi</option>
                  </select>
                </div>`
                }
                ${
                  isAgy
                    ? ''
                    : `<div class="field field-compact">
                  <label>${esc(tr('slotEffort'))}</label>
                  <select class="edit-slot-effort">
                    ${renderEffortOptions(curEffort)}
                  </select>
                </div>`
                }
                <div class="slot-actions">
                  <button type="button" class="btn btn-primary btn-sm" data-save-slot-edit="${stage}:${esc(slot.id)}">${esc(tr('save'))}</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-cancel-slot-edit="1">${esc(tr('cancel'))}</button>
                </div>
              </div>
            </div>`;
                }
                const effortBadge =
                  !isAgy && slot.effort
                    ? `<span class="badge badge-muted" title="${esc(tr('effortMetaLabel', { level: effortDisplayName(slot.effort) }))}">${esc(effortBadgeLabel(slot.effort))}</span>`
                    : '';
                const extraMetaParts = [
                  slot.quotaGroup,
                  !isSerialOnly && slot.runner && slot.runner !== 'auto' ? runnerDisplayName(slot.runner) : '',
                ].filter(Boolean);
                const metaTitle = extraMetaParts.length > 0 ? [slot.model, ...extraMetaParts].filter(Boolean).join(' · ') : '';
                const metaTitleAttr = metaTitle ? ` title="${esc(metaTitle)}"` : '';
                const slotStatus = getSlotStatusBadge(slot, stage);
                const rankState = slotStatus && typeof slotStatus === 'object' ? slotStatus.state : '';
                const rankTitle = slotStatus && typeof slotStatus === 'object' ? slotStatus.title : '';
                const statusHtml = slotStatus && typeof slotStatus === 'object' ? slotStatus.html : String(slotStatus || '');
                const rankCls = rankState === 'ok' ? ' rank-ok' : rankState === 'err' ? ' rank-err' : '';
                const rankAttr = rankTitle ? ` title="${esc(rankTitle)}" aria-label="${esc(rankTitle)}"` : '';
                return `
            <div class="slot-row ${slot.enabled ? '' : 'disabled'}" data-slot-stage="${stage}" data-slot-index="${idx}">
              <div class="slot-main">
                <button type="button" class="drag-handle" data-drag-stage="${stage}" data-drag-index="${idx}" title="${esc(dragHint)}" aria-label="${esc(dragHint)}"${configLocked ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>
                <span class="rank-num${rankCls}"${rankAttr}>#${idx + 1}</span>
                <div class="slot-info">
                  <div class="slot-title">
                    <span>${esc(displayTitle)}</span>
                    ${showProvBadge ? `<span class="badge badge-info">${esc(provName)}</span>` : ''}
                    ${slotGroup ? `<span class="badge badge-muted">${esc(slotGroup)}</span>` : ''}
                    ${statusHtml}
                  </div>
                  <div class="slot-meta"${metaTitleAttr}>${slot.model ? `<span>${esc(slot.model)}</span>` : ''}${effortBadge}</div>
                </div>
              </div>
              <div class="slot-actions">
                <button type="button" class="btn btn-sm" data-edit-slot="${stage}:${esc(slot.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('edit'))}</button>
                <button type="button" class="btn btn-sm" data-toggle-slot="${stage}:${idx}"${configLocked ? ' disabled' : ''}>${esc(slot.enabled ? tr('disable') : tr('enable'))}</button>
                <button type="button" class="btn btn-sm btn-danger" data-del-slot="${stage}:${idx}"${configLocked ? ' disabled' : ''}>${esc(tr('remove'))}</button>
              </div>
            </div>`;
              })
              .join('');

      const rawAddProviders = Object.values(config.providers || {}).filter((p) => p && typeof p === 'object');
      const addProviders = routingExt?.filterAddSlotProviders ? routingExt.filterAddSlotProviders(stage, rawAddProviders) : rawAddProviders;
      const providerOpts = addProviders
        .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
        .join('');
      const defaultAddProviderId = addProviders[0]?.id || '';

      const stageModeHint = isSerialOnly
        ? (routingExt?.getSerialStageHint ? routingExt.getSerialStageHint(stage, tr) : '')
        : stage === 'plan'
          ? curMode === 'parallel'
            ? tr('routingModeHintPlanParallel')
            : curMode === 'race'
              ? tr('routingModeHintPlanRace')
              : curMode === 'ensemble'
                ? tr('routingModeHintPlanEnsemble')
                : tr('routingModeHintPlanSerial')
          : curMode === 'parallel'
            ? tr('routingModeHintImplParallel')
            : tr('routingModeHintImplSerial');

      const queueBodyHtml = `
          <div class="row-list" data-stage-list="${stage}">${rows}</div>
          <details data-details-id="add-slot-${stage}">
            <summary>${esc(tr('addSlot'))}</summary>
            <div class="inline-form mt-3" data-add-slot-form="${stage}">
              <div class="field">
                <label>${esc(tr('slotProvider'))}</label>
                <select class="add-slot-provider" data-stage="${stage}"${configLocked ? ' disabled' : ''}>${providerOpts}</select>
              </div>
              <div class="field field-packy-group add-slot-packy-group-field" data-stage="${stage}" hidden>
                <label>${esc(tr('packySlotGroupLabel'))}</label>
                <select class="add-slot-packy-group" data-stage="${stage}"${configLocked ? ' disabled' : ''}></select>
              </div>
              <div class="field field-model">
                <label>${esc(tr('slotModelId'))}</label>
                ${renderModelCombo({ inputClass: 'add-slot-model', providerId: defaultAddProviderId, value: '', placeholder: tr('slotModelPlaceholder'), disabled: configLocked })}
              </div>
              <div class="field">
                <label>${esc(tr('slotDisplayName'))}</label>
                <input type="text" class="add-slot-label" placeholder="${esc(tr('slotDisplayPlaceholder'))}"${configLocked ? ' disabled' : ''} />
              </div>
              ${
                isSerialOnly
                  ? ''
                  : `<div class="field field-compact">
                <label>${esc(tr('slotRunner'))}</label>
                <select class="add-slot-runner" data-stage="${stage}"${configLocked ? ' disabled' : ''}>
                  <option value="auto" selected>${esc(tr('runnerAuto'))}</option>
                  ${stage === 'plan' ? `<option value="http">${esc(tr('runnerHttp'))}</option>` : ''}
                  <option value="codex">Codex</option>
                  <option value="claude">Claude</option>
                  <option value="dsh">DeepSeek Harness</option>
                  <option value="opencode">OpenCode</option>
                  <option value="pi">Pi</option>
                </select>
              </div>`
              }
              <div class="field field-compact add-slot-effort-field" data-stage="${stage}">
                <label>${esc(tr('slotEffort'))}</label>
                <select class="add-slot-effort" data-stage="${stage}"${configLocked ? ' disabled' : ''}>
                  ${renderEffortOptions('')}
                </select>
              </div>
              <button type="button" class="btn btn-primary" data-add-slot-btn="${stage}"${configLocked || !providerOpts ? ' disabled' : ''}>${esc(tr('slotJoin'))}</button>
            </div>
          </details>`;

      if (bare) {
        return queueBodyHtml;
      }

      const headerControlsHtml = isSerialOnly
        ? (routingExt?.renderSerialStageBadge ? routingExt.renderSerialStageBadge(stage, tr, esc) : '')
        : `<select data-stage-mode="${stage}" aria-label="${esc(tr('routingModeSelectLabel'))}"${uiState.routingSaving || configLocked ? ' disabled' : ''}>${modeOptions}</select>
           ${concurrencyHtml}`;

      if (pane) {
        return `
        <div class="routing-stage-pane" data-stage-pane="${stage}">
          <div class="card-header">
            <div class="card-title-row">
              <h3 class="card-title">${esc(title)}</h3>
              ${renderInfoTip({ id: `stage-mode-${stage}`, title, text: stageModeHint })}
            </div>
            <div class="stage-mode-controls">${headerControlsHtml}</div>
          </div>
          ${queueBodyHtml}
        </div>`;
      }

      return `
        <section class="card">
          <div class="card-header">
            <div class="card-title-row">
              <h2 class="card-title">${esc(title)}</h2>
              ${renderInfoTip({ id: `stage-mode-${stage}`, title, text: stageModeHint })}
            </div>
            <div class="stage-mode-controls">${headerControlsHtml}</div>
          </div>
          ${queueBodyHtml}
        </section>`;
    };

    const beforeQueuesHtml = routingExt?.renderBeforeQueues ? routingExt.renderBeforeQueues(extCtx) : '';
    const queuesSection = routingExt?.renderQueues
      ? routingExt.renderQueues(extCtx, renderStageQueue)
      : `<section class="card routing-section-card routing-workflow-card">
          <div class="routing-section-head">
            <div class="routing-section-title-group">
              <h2 class="card-title">${esc(tr('routingWorkflowSectionTitle'))}</h2>
            </div>
            <div class="routing-section-controls">
              <span class="badge badge-ok">${esc(tr('routingWorkflowSectionBadge'))}</span>
            </div>
          </div>
          <div class="routing-section-body">
            <div class="grid-2 routing-subgrid">
              ${renderStageQueue('plan', tr('stagePlan'), { pane: true })}
              ${renderStageQueue('implement', tr('stageImplement'), { pane: true })}
            </div>
          </div>
        </section>`;

    const showStagePrompts = routingExt?.isStagePromptsVisible ? routingExt.isStagePromptsVisible(uiState.data) : true;
    const MAX_PROMPT_CHARS = 1500;
    const STAGE_PROMPT_KEYS = ['overall', 'plan', 'implement'];
    const savedStagePrompts = config.routing?.stagePrompts && typeof config.routing.stagePrompts === 'object'
      ? config.routing.stagePrompts
      : {};
    const scenarioPresets = Array.isArray(config.routing?.scenarioPresets)
      ? config.routing.scenarioPresets.filter((p) => p && typeof p === 'object')
      : [];
    const enabledScenarioCount = scenarioPresets.filter((p) => p.enabled !== false).length;
    const buildUiRoutingContext = () => {
      const providers = config.providers && typeof config.providers === 'object' ? config.providers : {};
      const mapActive = (stage) => {
        const list = Array.isArray(config.routing?.[stage]) ? config.routing[stage] : [];
        const out = [];
        for (const s of list) {
          if (!s || typeof s !== 'object' || s.enabled === false) continue;
          const p = Object.hasOwn(providers, s.providerId) ? providers[s.providerId] : null;
          if (!p || p.enabled === false) continue;
          const wire = String(p.wireApi || '').toLowerCase();
          const runner = String(s.runner || 'auto').toLowerCase();
          const cliKey = String(p.cli || '').toLowerCase();
          const cliInfo = cliKey ? uiState.data?.clis?.[cliKey] : null;
          const isCliMissing = Boolean(cliKey && cliInfo && cliInfo.installed === false);
          const isPackyGeminiGroup =
            isUnifiedPackyProviderUi(p) && /^gemini(?:$|-)/iu.test(String(s.tokenGroup || '').trim());
          const isHttpOnly =
            runner === 'http' ||
            (p.kind !== 'subscription' && wire === 'gemini' && runner === 'auto') ||
            (isPackyGeminiGroup && runner === 'auto') ||
            (isCliMissing && runner === 'auto');
          const effectiveModel = String(s.model || p.defaultModel || '').trim();
          out.push({
            slotId: s.id,
            providerId: s.providerId,
            providerName: String(p.name || s.providerId),
            kind: p.kind || '',
            model: String(s.model || '').trim(),
            effectiveModel,
            tokenGroup: String(s.tokenGroup || p.tokenGroup || '').trim().toLowerCase(),
            runner,
            effort: p.cli === 'agy' ? '' : String(s.effort || '').trim(),
            isHttpOnly,
          });
        }
        return out;
      };
      return {
        triggerMode: config.triggerMode === 'global' ? 'global' : 'keywords',
        planMode: config.routing?.planMode || 'serial',
        planConcurrency: config.routing?.planConcurrency ?? config.routing?.maxParallel ?? 2,
        implementMode: config.routing?.implementMode || 'serial',
        implementConcurrency: config.routing?.implementConcurrency ?? config.routing?.maxParallel ?? 2,
        planSlots: mapActive('plan'),
        implementSlots: mapActive('implement'),
      };
    };
    const uiRoutingContext = buildUiRoutingContext();
    const getEffectiveStagePromptEntry = (key) => {
      const draftEntry = uiState.stagePromptsDraft?.[key];
      const savedEntry = savedStagePrompts[key];
      return {
        enabled: typeof draftEntry?.enabled === 'boolean' ? draftEntry.enabled : Boolean(savedEntry?.enabled),
        text: typeof draftEntry?.text === 'string' ? draftEntry.text : String(savedEntry?.text || ''),
      };
    };
    const savedEnabledCount = STAGE_PROMPT_KEYS.filter((k) => Boolean(savedStagePrompts[k]?.enabled)).length;
    const isStagePromptsDirty = STAGE_PROMPT_KEYS.some((k) => {
      const cur = getEffectiveStagePromptEntry(k);
      const saved = savedStagePrompts[k];
      return cur.enabled !== Boolean(saved?.enabled) || cur.text !== String(saved?.text || '');
    });
    const renderStagePromptPanel = (key, titleKey, hintKey, placeholderKey) => {
      const entry = getEffectiveStagePromptEntry(key);
      const trimmedLen = entry.text.trim().length;
      const isEmptyEnabled = entry.enabled && trimmedLen === 0;
      const titleText = tr(titleKey);
      return `
        <div class="stage-prompt-panel${entry.enabled ? ' is-active' : ''}" data-stage-prompt-panel="${key}">
          <div class="stage-prompt-head">
            <div class="stage-prompt-title-row">
              <span>${esc(titleText)}</span>
              ${renderInfoTip({ id: `stage-prompt-${key}`, title: titleText, text: tr(hintKey) })}
              <span class="badge badge-warn" data-stage-prompt-empty-badge="${key}"${isEmptyEnabled ? '' : ' hidden'}>${esc(tr('stagePromptEmptyEnabledBadge'))}</span>
            </div>
            <label class="brew-switch-wrap">
              <input type="checkbox" switch role="switch" data-stage-prompt-toggle="${key}" aria-label="${esc(titleText)}" ${entry.enabled ? 'checked' : ''}${uiState.routingSaving || configLocked ? ' disabled' : ''} />
            </label>
          </div>
          <textarea class="stage-prompt-textarea" data-stage-prompt-text="${key}" rows="4" maxlength="${MAX_PROMPT_CHARS}" placeholder="${esc(tr(placeholderKey))}" aria-label="${esc(titleText)}"${configLocked ? ' disabled' : ''}>${esc(entry.text)}</textarea>
          <div class="stage-prompt-foot">
            <div class="stage-prompt-foot-actions">
              <button type="button" class="btn btn-sm btn-ghost" data-stage-prompt-example="${key}"${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptInsertExample'))}</button>
              <button type="button" class="btn btn-sm btn-ghost" data-stage-prompt-clear="${key}"${configLocked || entry.text.length === 0 ? ' disabled' : ''}>${esc(tr('stagePromptClear'))}</button>
            </div>
            <span class="stage-prompt-counter${entry.text.length >= MAX_PROMPT_CHARS ? ' is-limit' : ''}" data-stage-prompt-count="${key}">${entry.text.length} / ${MAX_PROMPT_CHARS}</span>
          </div>
        </div>`;
    };
    const renderScenarioStageEditor = (draft, key, titleKey, hintKey, placeholderKey) => {
      const entry = draft?.stagePrompts?.[key] || { enabled: false, text: '' };
      const titleText = tr(titleKey);
      const isEmptyEnabled = Boolean(entry.enabled) && String(entry.text || '').trim().length === 0;
      return `
        <div class="stage-prompt-panel${entry.enabled ? ' is-active' : ''}" data-scenario-stage-panel="${key}">
          <div class="stage-prompt-head">
            <div class="stage-prompt-title-row">
              <span>${esc(titleText)}</span>
              ${renderInfoTip({ id: `scn-stage-${key}`, title: titleText, text: tr(hintKey) })}
              <span class="badge badge-warn" data-scenario-stage-empty="${key}"${isEmptyEnabled ? '' : ' hidden'}>${esc(tr('stagePromptEmptyEnabledBadge'))}</span>
            </div>
            <label class="brew-switch-wrap">
              <input type="checkbox" switch role="switch" data-scenario-stage-toggle="${key}" aria-label="${esc(titleText)}" ${entry.enabled ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
            </label>
          </div>
          <textarea class="stage-prompt-textarea" data-scenario-stage-text="${key}" rows="3" maxlength="${MAX_PROMPT_CHARS}" placeholder="${esc(tr(placeholderKey))}" aria-label="${esc(titleText)}"${configLocked ? ' disabled' : ''}>${esc(entry.text || '')}</textarea>
          <div class="stage-prompt-foot">
            <div class="stage-prompt-foot-actions">
              <button type="button" class="btn btn-sm btn-ghost" data-scenario-stage-example="${key}"${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptInsertExample'))}</button>
              <button type="button" class="btn btn-sm btn-ghost" data-scenario-stage-clear="${key}"${configLocked || !entry.text ? ' disabled' : ''}>${esc(tr('stagePromptClear'))}</button>
            </div>
            <span class="stage-prompt-counter${(entry.text || '').length >= MAX_PROMPT_CHARS ? ' is-limit' : ''}" data-scenario-stage-count="${key}">${(entry.text || '').length} / ${MAX_PROMPT_CHARS}</span>
          </div>
        </div>`;
    };
    const renderPreferredModelChips = (stageKey, activeSlots, selectedList) => {
      const selected = Array.isArray(selectedList) ? selectedList : [];
      const keyOf = (item) =>
        `${String(item?.providerId || '').trim().toLowerCase()}|${String(item?.model || item?.effectiveModel || '').trim().toLowerCase()}|${String(item?.tokenGroup || '').trim().toLowerCase()}`;
      const selectedKeys = new Set(selected.map(keyOf));
      const activeKeys = new Set(activeSlots.map(keyOf));
      const activeChips = activeSlots.map((slot) => {
        const k = keyOf(slot);
        const checked = selectedKeys.has(k);
        const label = `${slot.providerName}${slot.effectiveModel ? ` · ${slot.effectiveModel}` : ''}${slot.tokenGroup ? ` [${slot.tokenGroup}]` : ''}`;
        return `<label class="scenario-pref-chip">
          <input type="checkbox" data-scenario-pref-toggle="${stageKey}" data-pref-provider="${esc(slot.providerId)}" data-pref-model="${esc(slot.effectiveModel || '')}" data-pref-group="${esc(slot.tokenGroup || '')}" ${checked ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
          <span>${esc(label)}</span>
        </label>`;
      });
      const missingChips = selected
        .filter((item) => !activeKeys.has(keyOf(item)))
        .map((item) => {
          const label = `${item.providerId || ''}${item.model ? ` · ${item.model}` : ''}${item.tokenGroup ? ` [${item.tokenGroup}]` : ''}`.replace(/^ · /u, '');
          return `<span class="scenario-pref-chip is-missing">
            <span>${esc(label)}</span>
            <button type="button" class="scenario-pref-chip-remove" data-scenario-pref-remove="${stageKey}" data-pref-provider="${esc(item.providerId || '')}" data-pref-model="${esc(item.model || '')}" data-pref-group="${esc(item.tokenGroup || '')}" aria-label="${esc(tr('remove'))}"${configLocked ? ' disabled' : ''}>×</button>
          </span>`;
        });
      const emptyHint =
        activeChips.length === 0 && missingChips.length === 0
          ? `<span class="muted">${esc(tr('scenarioPrefModelsEmpty'))}</span>`
          : '';
      return `<div class="scenario-pref-chips">${activeChips.join('')}${missingChips.join('')}${emptyHint}</div>`;
    };
    const scenarioSummaryBadge =
      enabledScenarioCount > 0
        ? tr('scenarioPresetsActiveCount', { count: enabledScenarioCount })
        : savedEnabledCount > 0
          ? tr('scenarioPresetsDefaultActiveCount', { enabled: savedEnabledCount, total: 3 })
          : tr('scenarioPresetsEmptyBadge');
    const scenarioListHtml =
      scenarioPresets.length === 0
        ? `<div class="muted">${esc(tr('scenarioPresetsEmpty'))}</div>`
        : `<div class="slot-list" data-scenario-list="1">${scenarioPresets
            .map((p, idx) => {
              const compat = evaluateScenarioPresetCompatibility(p, uiRoutingContext);
              const activeStages = STAGE_PROMPT_KEYS.filter(
                (k) => p.stagePrompts?.[k]?.enabled && String(p.stagePrompts[k]?.text || '').trim(),
              );
              const stageTag = activeStages
                .map((k) => (k === 'overall' ? 'S1' : k === 'plan' ? 'S2' : 'S3'))
                .join('·');
              const compatBadge =
                compat.status === 'warn'
                  ? `<span class="badge badge-warn">${esc(tr('scenarioCompatWarnBadge'))}</span>${renderInfoTip({ id: `scn-compat-${p.id}`, title: tr('scenarioCompatTipTitle'), text: compat.reasons.join('\n') })}`
                  : compat.status === 'info'
                    ? `<span class="badge badge-info">${esc(tr('scenarioCompatInfoBadge'))}</span>${renderInfoTip({ id: `scn-compat-${p.id}`, title: tr('scenarioCompatTipTitle'), text: compat.reasons.join('\n') })}`
                    : `<span class="badge badge-ok">${esc(compat.hasRoutingOverride ? tr('scenarioCompatOkOverrideBadge') : tr('scenarioCompatOkInheritBadge'))}</span>`;
              const kwSummary = Array.isArray(p.keywords) && p.keywords.length > 0 ? p.keywords.join(', ') : '';
              const metaLine = [kwSummary, p.whenToUse || ''].filter(Boolean).join(' · ') || '-';
              return `
                <div class="slot-row scenario-preset-row${uiState.scenarioPresetEditingId === p.id ? ' is-editing' : ''}" data-scenario-row="${idx}">
                  <div class="slot-main">
                    <button type="button" class="drag-handle" data-scenario-drag-idx="${idx}" aria-label="${esc(tr('dragHint'))}"${configLocked || scenarioPresets.length <= 1 ? ' disabled' : ''}>${GRIP_ICON_SVG}</button>
                    <div class="slot-info">
                      <div class="slot-title">
                        <span class="badge badge-muted mono">#${idx + 1}</span>
                        <strong>${esc(p.name)}</strong>
                        <span class="badge badge-muted">${esc(p.matchMode === 'keyword_only' ? tr('scenarioMatchKeywordOnlyShort') : tr('scenarioMatchHybridShort'))}</span>
                        ${stageTag ? `<span class="badge badge-info mono">${esc(stageTag)}</span>` : ''}
                        ${compatBadge}
                      </div>
                      <div class="slot-meta scenario-preset-meta" title="${esc(metaLine)}"><span>${esc(metaLine)}</span></div>
                    </div>
                  </div>
                  <div class="slot-actions">
                    <label class="brew-switch-wrap">
                      <input type="checkbox" switch role="switch" data-scenario-toggle="${esc(p.id)}" ${p.enabled !== false ? 'checked' : ''}${configLocked || uiState.routingSaving ? ' disabled' : ''} />
                    </label>
                    <button type="button" class="btn btn-sm${compat.status === 'warn' ? ' btn-primary' : ''}" data-scenario-calibrate="${esc(p.id)}"${configLocked || uiState.routingSaving ? ' disabled' : ''}>${esc(tr('scenarioCalibrateBtn'))}</button>
                    <button type="button" class="btn btn-sm" data-scenario-export-one="${esc(p.id)}">${esc(tr('colabPresetExportOneBtn'))}</button>
                    <button type="button" class="btn btn-sm" data-scenario-edit="${esc(p.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('colabPresetEditBtn'))}</button>
                    <button type="button" class="btn btn-danger btn-sm" data-scenario-del="${esc(p.id)}"${configLocked ? ' disabled' : ''}>${esc(tr('remove'))}</button>
                  </div>
                </div>`;
            })
            .join('')}</div>`;
    const scnDraft = uiState.scenarioPresetDraft;
    const scnShortKw =
      scnDraft &&
      String(scnDraft.keywordsText || '')
        .split(/[,，\n]/u)
        .map((s) => s.trim())
        .some((s) => s.length > 0 && s.length <= 2);
    const scnEditorTitle =
      uiState.scenarioPresetEditingId && uiState.scenarioPresetEditingId !== '__new__'
        ? tr('scenarioEditorTitleEdit', { name: scnDraft?.name || uiState.scenarioPresetEditingId })
        : tr('scenarioEditorTitleNew');
    const scnEditorHtml = scnDraft
      ? `<div class="preset-editor mt-3">
           <div class="editor-header">
             <h3 class="editor-title">${esc(scnEditorTitle)}</h3>
             <span class="badge badge-muted">${esc(scnDraft.matchMode === 'keyword_only' ? tr('scenarioMatchKeywordOnlyShort') : tr('scenarioMatchHybridShort'))}</span>
           </div>
           <div class="form-grid-3">
             <div class="field">
               <label for="${domId('scn-name')}">${esc(tr('scenarioNameLabel'))}</label>
               <input type="text" ${idAttrs('scn-name')} value="${esc(scnDraft.name || '')}" placeholder="${esc(tr('scenarioNamePlaceholder'))}" maxlength="60"${configLocked ? ' disabled' : ''} />
             </div>
             <div class="field">
               <label for="${domId('scn-id')}">${esc(tr('scenarioIdLabel'))}</label>
               <input type="text" ${idAttrs('scn-id')} class="mono" value="${esc(scnDraft.id || '')}" placeholder="${esc(tr('scenarioIdPlaceholder'))}" maxlength="64"${configLocked ? ' disabled' : ''} />
             </div>
             <div class="field">
               <label for="${domId('scn-match-mode')}">${esc(tr('scenarioMatchModeLabel'))}</label>
               <select ${idAttrs('scn-match-mode')}${configLocked ? ' disabled' : ''}>
                 <option value="keyword_or_intent" ${scnDraft.matchMode !== 'keyword_only' ? 'selected' : ''}>${esc(tr('scenarioMatchHybrid'))}</option>
                 <option value="keyword_only" ${scnDraft.matchMode === 'keyword_only' ? 'selected' : ''}>${esc(tr('scenarioMatchKeywordOnly'))}</option>
               </select>
             </div>
           </div>
           <div class="form-grid-2 mt-2">
             <div class="field">
               <label for="${domId('scn-keywords')}">${esc(tr('scenarioKeywordsLabel'))}</label>
               <input type="text" ${idAttrs('scn-keywords')} value="${esc(scnDraft.keywordsText || '')}" placeholder="${esc(tr('scenarioKeywordsPlaceholder'))}"${configLocked ? ' disabled' : ''} />
             </div>
             <div class="field">
               <label for="${domId('scn-when')}">${esc(tr('scenarioWhenLabel'))}</label>
               <input type="text" ${idAttrs('scn-when')} value="${esc(scnDraft.whenToUse || '')}" placeholder="${esc(tr('scenarioWhenPlaceholder'))}" maxlength="160"${configLocked ? ' disabled' : ''} />
             </div>
           </div>
           ${scnShortKw ? `<div class="notice warn mt-2"><span>${esc(tr('scenarioShortKwWarn'))}</span></div>` : ''}
           <div class="stage-prompts-stack mt-3">
             ${renderScenarioStageEditor(scnDraft, 'overall', 'stagePromptOverallTitle', 'stagePromptOverallHint', 'stagePromptOverallPlaceholder')}
             <div class="grid-2">
               ${renderScenarioStageEditor(scnDraft, 'plan', 'stagePromptPlanTitle', 'stagePromptPlanHint', 'stagePromptPlanPlaceholder')}
               ${renderScenarioStageEditor(scnDraft, 'implement', 'stagePromptImplementTitle', 'stagePromptImplementHint', 'stagePromptImplementPlaceholder')}
             </div>
           </div>
           <details class="mt-3" data-details-id="scenario-routing-override">
             <summary>${esc(tr('scenarioRoutingOverrideSummary'))}</summary>
             <div class="form-grid-2 mt-2">
               <div class="field">
                 <label for="${domId('scn-plan-mode')}">${esc(tr('scenarioPlanModeLabel'))}</label>
                 <select ${idAttrs('scn-plan-mode')}${configLocked ? ' disabled' : ''}>
                   <option value="inherit" ${(scnDraft.routingOverride?.planMode || 'inherit') === 'inherit' ? 'selected' : ''}>${esc(tr('scenarioModeInherit'))}</option>
                   <option value="serial" ${scnDraft.routingOverride?.planMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
                   <option value="ensemble" ${scnDraft.routingOverride?.planMode === 'ensemble' ? 'selected' : ''}>${esc(tr('routingModeEnsemble'))}</option>
                   <option value="race" ${scnDraft.routingOverride?.planMode === 'race' ? 'selected' : ''}>${esc(tr('routingModeRace'))}</option>
                   <option value="parallel" ${scnDraft.routingOverride?.planMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>
                 </select>
               </div>
               <div class="field">
                 <label for="${domId('scn-impl-mode')}">${esc(tr('scenarioImplModeLabel'))}</label>
                 <select ${idAttrs('scn-impl-mode')}${configLocked ? ' disabled' : ''}>
                   <option value="inherit" ${(scnDraft.routingOverride?.implementMode || 'inherit') === 'inherit' ? 'selected' : ''}>${esc(tr('scenarioModeInherit'))}</option>
                   <option value="serial" ${scnDraft.routingOverride?.implementMode === 'serial' ? 'selected' : ''}>${esc(tr('routingModeSerial'))}</option>
                   <option value="parallel" ${scnDraft.routingOverride?.implementMode === 'parallel' ? 'selected' : ''}>${esc(tr('routingModeParallel'))}</option>
                 </select>
               </div>
             </div>
             <div class="field mt-2">
               <label>${esc(tr('scenarioPrefPlanModelsLabel'))}</label>
               ${renderPreferredModelChips('plan', uiRoutingContext.planSlots, scnDraft.routingOverride?.preferredPlanModels)}
             </div>
             <div class="field mt-2">
               <label>${esc(tr('scenarioPrefImplModelsLabel'))}</label>
               ${renderPreferredModelChips('implement', uiRoutingContext.implementSlots, scnDraft.routingOverride?.preferredImplementModels)}
             </div>
             <label class="brew-switch-wrap mt-2">
               <input type="checkbox" ${idAttrs('scn-requires-file-tools')} ${scnDraft.compatibility?.requiresPlanFileTools ? 'checked' : ''}${configLocked ? ' disabled' : ''} />
               <span>${esc(tr('scenarioRequiresFileToolsLabel'))}</span>
             </label>
             <div class="muted mt-2">${esc(tr('scenarioMismatchPolicyNote'))}</div>
           </details>
           <div class="editor-footer mt-3">
             ${
               uiState.scenarioPresetEditingId && uiState.scenarioPresetEditingId !== '__new__'
                 ? `<button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-copy-calibrate-ai')}>${esc(tr('scenarioCopyCalibrateAiBtn'))}</button>`
                 : ''
             }
             <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-cancel')}>${esc(tr('cancel'))}</button>
             <button type="button" class="btn btn-primary btn-sm" ${idAttrs('btn-scenario-save')}${configLocked ? ' disabled' : ''}>${esc(tr('scenarioSaveBtn'))}</button>
           </div>
         </div>`
      : '';
    const stagePromptsCard = showStagePrompts
      ? `
      <section class="card">
        <details data-details-id="stage-prompts" data-remember-open="1"${uiState.rememberedDetailsOpen?.['stage-prompts'] ? ' open' : ''}>
          <summary class="stage-prompts-summary">
            <span>${esc(tr('scenarioPresetsTitle'))}</span>
            <span class="badge ${enabledScenarioCount > 0 || savedEnabledCount > 0 ? 'badge-ok' : 'badge-muted'}" data-stage-prompts-summary-badge>${esc(scenarioSummaryBadge)}</span>
          </summary>
          <div class="stage-prompts-toolbar">
            <div class="label-with-tip">
              <span class="muted">${esc(tr('infoTipLabel'))}</span>
              ${renderInfoTip({ id: 'scenario-presets-global', title: tr('scenarioPresetsTitle'), text: tr('scenarioPresetsGlobalHint') })}
            </div>
            <div class="slot-actions">
              <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-calibrate-all')}${configLocked || uiState.routingSaving || scenarioPresets.length === 0 ? ' disabled' : ''}>${esc(tr('scenarioCalibrateAllBtn'))}</button>
              <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-copy-ai-template')}>${esc(tr('stagePromptsCopyAiTemplateBtn'))}</button>
              <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-export-all')}${scenarioPresets.length === 0 ? ' disabled' : ''}>${esc(tr('colabPresetExportAllBtn'))}</button>
              <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-import-toggle')}${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptsImportBtn'))}</button>
              <button type="button" class="btn btn-primary btn-sm" ${idAttrs('btn-scenario-add')}${configLocked ? ' disabled' : ''}>${esc(tr('scenarioAddBtn'))}</button>
            </div>
          </div>
          ${
            uiState.scenarioPresetExportText
              ? `<div class="quota-box stack-sm mb-3">
                   <div class="card-header">
                     <strong>${esc(tr('scenarioExportTitle'))}</strong>
                     <div class="slot-actions">
                       <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-export-copy')}>${esc(tr('copy'))}</button>
                       <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-export-download')}>${esc(tr('stagePromptsDownloadJsonBtn'))}</button>
                       <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-export-close')}>${esc(tr('cancel'))}</button>
                     </div>
                   </div>
                   <textarea ${idAttrs('scenario-export-box')} class="mono" rows="8" readonly>${esc(uiState.scenarioPresetExportText)}</textarea>
                 </div>`
              : ''
          }
          ${
            uiState.scenarioPresetImportOpen
              ? `<div class="quota-box stack-sm mb-3">
                   <div class="card-header">
                     <strong>${esc(tr('scenarioImportTitle'))}</strong>
                     <div class="slot-actions">
                       <label class="btn btn-sm btn-file-label">
                         ${esc(tr('stagePromptsImportFileBtn'))}
                         <input type="file" ${idAttrs('scenario-import-file')} accept=".json,.md,.txt,application/json,text/markdown,text/plain" class="file-input-hidden"${configLocked ? ' disabled' : ''} />
                       </label>
                       <select class="select-auto" ${idAttrs('scenario-import-mode')}${configLocked ? ' disabled' : ''}>
                         <option value="merge" ${uiState.scenarioPresetImportMode !== 'replace' ? 'selected' : ''}>${esc(tr('scenarioImportModeMerge'))}</option>
                         <option value="replace" ${uiState.scenarioPresetImportMode === 'replace' ? 'selected' : ''}>${esc(tr('scenarioImportModeReplace'))}</option>
                       </select>
                     </div>
                   </div>
                   <textarea ${idAttrs('scenario-import-box')} class="mono" rows="7" placeholder="${esc(tr('scenarioImportPlaceholder'))}"${configLocked ? ' disabled' : ''}>${esc(uiState.scenarioPresetImportText)}</textarea>
                   <div class="editor-footer">
                     <button type="button" class="btn btn-sm" ${idAttrs('btn-scenario-import-cancel')}>${esc(tr('cancel'))}</button>
                     <button type="button" class="btn btn-primary btn-sm" ${idAttrs('btn-scenario-import-confirm')}${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptsImportConfirmBtn'))}</button>
                   </div>
                 </div>`
              : ''
          }
          ${scenarioListHtml}
          ${scnEditorHtml}
          <details class="mt-3 scenario-preset-default-details" data-details-id="stage-prompts-default" data-remember-open="1"${uiState.rememberedDetailsOpen?.['stage-prompts-default'] ? ' open' : ''}>
            <summary class="stage-prompts-summary">
              <span>${esc(tr('scenarioDefaultPromptsSummary'))}</span>
              <span class="badge ${savedEnabledCount > 0 ? 'badge-ok' : 'badge-muted'}">${esc(savedEnabledCount > 0 ? tr('stagePromptsActiveCount', { enabled: savedEnabledCount, total: 3 }) : tr('stagePromptsAllOff'))}</span>
            </summary>
            <div class="stage-prompts-toolbar mt-2">
              <div class="label-with-tip">
                <span class="muted">${esc(tr('infoTipLabel'))}</span>
                ${renderInfoTip({ id: 'stage-prompts-global', title: tr('stagePromptsSummary'), text: tr('stagePromptsGlobalHint') })}
              </div>
              <div class="slot-actions">
                <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-copy-ai-template')}>${esc(tr('stagePromptsCopyAiTemplateBtn'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-export')}>${esc(tr('stagePromptsExportBtn'))}</button>
                <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-import-toggle')}${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptsImportBtn'))}</button>
              </div>
            </div>
            ${
              uiState.stagePromptsExportText
                ? `<div class="quota-box stack-sm mb-3">
                     <div class="card-header">
                       <strong>${esc(tr('stagePromptsExportTitle'))}</strong>
                       <div class="slot-actions">
                         <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-export-copy')}>${esc(tr('copy'))}</button>
                         <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-export-download')}>${esc(tr('stagePromptsDownloadJsonBtn'))}</button>
                         <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-export-close')}>${esc(tr('cancel'))}</button>
                       </div>
                     </div>
                     <textarea ${idAttrs('stage-prompts-export-box')} class="mono" rows="8" readonly>${esc(uiState.stagePromptsExportText)}</textarea>
                   </div>`
                : ''
            }
            ${
              uiState.stagePromptsImportOpen
                ? `<div class="quota-box stack-sm mb-3">
                     <div class="card-header">
                       <strong>${esc(tr('stagePromptsImportTitle'))}</strong>
                       <div class="slot-actions">
                         <label class="btn btn-sm btn-file-label">
                           ${esc(tr('stagePromptsImportFileBtn'))}
                           <input type="file" ${idAttrs('stage-prompts-import-file')} accept=".json,.md,.txt,application/json,text/markdown,text/plain" class="file-input-hidden"${configLocked ? ' disabled' : ''} />
                         </label>
                         <select class="select-auto" ${idAttrs('stage-prompts-import-mode')}${configLocked ? ' disabled' : ''}>
                           <option value="merge" ${uiState.stagePromptsImportMode !== 'replace' ? 'selected' : ''}>${esc(tr('stagePromptsImportModeMerge'))}</option>
                           <option value="replace" ${uiState.stagePromptsImportMode === 'replace' ? 'selected' : ''}>${esc(tr('stagePromptsImportModeReplace'))}</option>
                         </select>
                       </div>
                     </div>
                     <textarea ${idAttrs('stage-prompts-import-box')} class="mono" rows="7" placeholder="${esc(tr('stagePromptsImportPlaceholder'))}"${configLocked ? ' disabled' : ''}>${esc(uiState.stagePromptsImportText)}</textarea>
                     <div class="editor-footer">
                       <button type="button" class="btn btn-sm" ${idAttrs('btn-stage-prompts-import-cancel')}>${esc(tr('cancel'))}</button>
                       <button type="button" class="btn btn-primary btn-sm" ${idAttrs('btn-stage-prompts-import-confirm')}${configLocked ? ' disabled' : ''}>${esc(tr('stagePromptsImportConfirmBtn'))}</button>
                     </div>
                   </div>`
                : ''
            }
            <div class="stage-prompts-stack">
              ${renderStagePromptPanel('overall', 'stagePromptOverallTitle', 'stagePromptOverallHint', 'stagePromptOverallPlaceholder')}
              <div class="grid-2">
                ${renderStagePromptPanel('plan', 'stagePromptPlanTitle', 'stagePromptPlanHint', 'stagePromptPlanPlaceholder')}
                ${renderStagePromptPanel('implement', 'stagePromptImplementTitle', 'stagePromptImplementHint', 'stagePromptImplementPlaceholder')}
              </div>
            </div>
            <div class="stage-prompts-actions mt-3">
              <button type="button" class="btn btn-primary" ${idAttrs('btn-save-stage-prompts')}${uiState.routingSaving || configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
              <span class="badge badge-warn" data-stage-prompts-dirty${isStagePromptsDirty ? '' : ' hidden'}>${esc(tr('stagePromptUnsaved'))}</span>
            </div>
          </details>
        </details>
      </section>`
      : '';

    return `
      ${renderRunningLockBanner()}
      ${beforeQueuesHtml}

      ${queuesSection}

      ${stagePromptsCard}

      <section class="card">
        <details data-details-id="failover-params">
          <summary>${esc(tr('failoverSummary'))}</summary>
          <div class="form-grid mt-3">
            ${showAgyQuotaCard ? `<div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-reserve")}">${esc(tr('foReserve'))}</label>
                ${renderInfoTip({ id: 'fo-reserve', title: tr('foReserve'), text: tr('foReserveHint') })}
              </div>
              <input type="number" ${idAttrs("fo-reserve")} min="0" max="50" value="${esc(f.agyReservePercent)}"${configLocked ? ' disabled' : ''} />
            </div>` : ''}
            <div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-cache")}">${esc(tr('foCache'))}</label>
                ${renderInfoTip({ id: 'fo-cache', title: tr('foCache'), text: tr('foCacheHint') })}
              </div>
              <input type="number" ${idAttrs("fo-cache")} min="30" max="3600" value="${esc(f.agyUsageCacheSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-429")}">${esc(tr('fo429'))}</label>
                ${renderInfoTip({ id: 'fo-429', title: tr('fo429'), text: tr('fo429Hint') })}
              </div>
              <input type="number" ${idAttrs("fo-429")} min="5" max="3600" value="${esc(f.rateLimitCooldownSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-5xx")}">${esc(tr('fo5xx'))}</label>
                ${renderInfoTip({ id: 'fo-5xx', title: tr('fo5xx'), text: tr('fo5xxHint') })}
              </div>
              <input type="number" ${idAttrs("fo-5xx")} min="5" max="1800" value="${esc(f.networkCooldownSec)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-switches")}">${esc(tr('foSwitches'))}</label>
                ${renderInfoTip({ id: 'fo-switches', title: tr('foSwitches'), text: tr('foSwitchesHint') })}
              </div>
              <input type="number" ${idAttrs("fo-switches")} min="1" max="10" value="${esc(f.maxProviderSwitches)}"${configLocked ? ' disabled' : ''} />
            </div>
            <div class="field">
              <div class="label-with-tip">
                <label for="${domId("fo-key-retries")}">${esc(tr('foKeyRetries'))}</label>
                ${renderInfoTip({ id: 'fo-key-retries', title: tr('foKeyRetries'), text: tr('foKeyRetriesHint') })}
              </div>
              <input type="number" ${idAttrs("fo-key-retries")} min="1" max="10" value="${esc(f.maxKeyRetriesPerProvider)}"${configLocked ? ' disabled' : ''} />
            </div>
          </div>
          <div class="inline-form mt-3">
            <button type="button" class="btn btn-primary" ${idAttrs("btn-save-failover")}${configLocked ? ' disabled' : ''}>${esc(tr('save'))}</button>
          </div>
        </details>
      </section>`;
  }


  function bindQuotasTabEvents() {
    const routingExt = typeof extensions !== 'undefined' ? extensions?.routing : null;
    const extCtx = { byId, domId, idAttrs, qs, qsa, uiState, tr, esc, callTool, showToast, openExternalUrl, getRefreshCooldownMs, panelRoot };
  const refreshQuotaBtn = byId('btn-refresh-quota');
  if (refreshQuotaBtn) {
    refreshQuotaBtn.addEventListener('click', () => {
      if (uiState.quotaLoading) return;
      if (getRefreshCooldownMs('agy') > 0) {
        showToast(tr('toastRefreshCooldown'));
        return;
      }
      fetchAgyQuota({ forceRefresh: true, silent: false });
    });
  }
  byId('btn-refresh-opencode-quota')?.addEventListener('click', () => {
    if (uiState.opencodeQuotaLoading) return;
    if (getRefreshCooldownMs('opencode') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchOpencodeQuota({ forceRefresh: true, silent: false });
  });
  byId('btn-refresh-colab-quota')?.addEventListener('click', () => {
    if (uiState.colabQuotaLoading) return;
    if (getRefreshCooldownMs('colab') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchColabQuota({ forceRefresh: true, silent: false });
  });
  byId('btn-refresh-provider-quotas')?.addEventListener('click', () => {
    if (uiState.providerQuotaLoading) return;
    if (getRefreshCooldownMs('providers') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchProviderQuotas({ forceRefresh: true, silent: false });
  });
  byId('btn-check-pool-balance')?.addEventListener('click', () => {
    if (uiState.providerQuotaLoading) return;
    if (getRefreshCooldownMs('providers') > 0) {
      showToast(tr('toastRefreshCooldown'));
      return;
    }
    fetchProviderQuotas({ providerId: uiState.selectedKeyPool, forceRefresh: true, silent: false });
  });

  // Quota card drag & keyboard reorder
  panelRoot.querySelectorAll('[data-quota-card-drag-idx]').forEach((handle) => {
    const readVisibleIds = (listEl) =>
      [...listEl.querySelectorAll('[data-quota-card-id]')]
        .map((el) => String(el.dataset.quotaCardId || '').trim())
        .filter(Boolean);
    const isAgyHostFlag = (platformProfile?.builtinProviderId ?? 'agy') === 'agy';

    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.routingSaving || isConfigLockedByActiveRun()) return;
      const fromIdx = Number(handle.dataset.quotaCardDragIdx);
      const listEl = panelRoot.querySelector('[data-quota-card-list="1"]');
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll('[data-quota-card-idx]')];
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;
      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fallback to window
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');
      const rowRects = rowEls.map((r) => r.getBoundingClientRect());
      const ghost = createDragGhost(sourceRow, ev);
      let insertIdx = fromIdx;
      const clearMarkers = () => rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const ghostRect = ghost.update(moveEv.clientX, moveEv.clientY);
        const res = computeVerticalDropIndex(rowRects, fromIdx, ghostRect.top, ghostRect.height);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && rowEls[res.indicatorIdx]) {
          rowEls[res.indicatorIdx].classList.add(res.indicatorSide === 'after' ? 'drop-after' : 'drop-before');
        }
      };
      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        clearActivePointerDragCleanup(abortDrag);
        uiState.dragging = false;
        clearMarkers();
        ghost.destroy();
        sourceRow?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onEscape);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);
      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };
      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };
      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const visibleIds = readVisibleIds(listEl);
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < visibleIds.length;
        if (didMove) {
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup({ flush: !didMove });
        if (!didMove) return;
        const nextVisibleIds = [...visibleIds];
        const [moved] = nextVisibleIds.splice(fromIdx, 1);
        nextVisibleIds.splice(insertIdx, 0, moved);
        const nextOrder = applyVisibleQuotaCardOrder(
          uiState.data.config?.routing?.quotaCardOrder,
          nextVisibleIds,
          isAgyHostFlag,
        );
        await saveRoutingLocked({ routing: { quotaCardOrder: nextOrder } }, 'toastPrioritySaved');
      };
      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onEscape);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (uiState.routingSaving || isConfigLockedByActiveRun() || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
      const listEl = panelRoot.querySelector('[data-quota-card-list="1"]');
      if (!listEl) return;
      const visibleIds = readVisibleIds(listEl);
      const idx = Number(handle.dataset.quotaCardDragIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= visibleIds.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= visibleIds.length) return;
      ev.preventDefault();
      const movedId = visibleIds[idx];
      const nextVisibleIds = [...visibleIds];
      [nextVisibleIds[idx], nextVisibleIds[target]] = [nextVisibleIds[target], nextVisibleIds[idx]];
      const nextOrder = applyVisibleQuotaCardOrder(
        uiState.data.config?.routing?.quotaCardOrder,
        nextVisibleIds,
        isAgyHostFlag,
      );
      const ok = await saveRoutingLocked({ routing: { quotaCardOrder: nextOrder } }, 'toastPrioritySaved');
      if (ok) {
        panelRoot.querySelector(`[data-quota-card-id="${movedId}"] [data-quota-card-drag-idx]`)?.focus();
      }
    });
  });

  // PAYG provider tile 2D grid drag, keyboard reorder, rule-driven layout observer & filter/search
  const pqWrapEl = panelRoot.querySelector('[data-provider-quota-wrap="1"]');
  const pqGridEl = panelRoot.querySelector('[data-provider-quota-grid="1"]');
  const pqToolbarEl = panelRoot.querySelector('[data-provider-quota-toolbar="1"]');
  const pqEmptyEl = panelRoot.querySelector('[data-pq-empty="1"]');
  const pqSearchInput = panelRoot.querySelector('[data-pq-search="1"]');
  const pqSearchClearBtn = panelRoot.querySelector('[data-pq-search-clear="1"]');

  const readVisibleProviderQuotaTiles = (gridEl) =>
    [...gridEl.querySelectorAll('[data-provider-quota-id]')].filter((el) => !el.hidden);

  const readVisibleProviderQuotaIds = (gridEl) =>
    readVisibleProviderQuotaTiles(gridEl)
      .map((el) => String(el.dataset.providerQuotaId || '').trim())
      .filter(Boolean);

  const readAllProviderQuotaIds = (gridEl) =>
    [...gridEl.querySelectorAll('[data-provider-quota-id]')]
      .map((el) => String(el.dataset.providerQuotaId || '').trim())
      .filter(Boolean);

  const mergeVisibleOrderIntoAll = (gridEl, nextVisibleIds) => {
    const allDomIds = readAllProviderQuotaIds(gridEl);
    const visibleSet = new Set(nextVisibleIds);
    const merged = [...allDomIds];
    let cursor = 0;
    for (let i = 0; i < merged.length; i++) {
      if (visibleSet.has(merged[i]) && cursor < nextVisibleIds.length) {
        merged[i] = nextVisibleIds[cursor++];
      }
    }
    return merged;
  };

  if (pqWrapEl && pqGridEl) {
    const updateScrollEdges = () => {
      const overflowing = pqGridEl.scrollHeight > pqGridEl.clientHeight + 2;
      pqGridEl.dataset.overflowing = overflowing ? '1' : '0';
      pqWrapEl.dataset.scrollTop = pqGridEl.scrollTop > 2 ? '1' : '0';
      pqWrapEl.dataset.scrollBottom =
        pqGridEl.scrollHeight - pqGridEl.clientHeight - pqGridEl.scrollTop > 2 ? '1' : '0';
      return overflowing;
    };

    const applyFilterAndLayout = () => {
      const filter = uiState.providerQuotaFilter === 'attention' ? 'attention' : 'all';
      const query = String(uiState.providerQuotaSearch || '').trim().toLowerCase();
      const hasActiveFilter = filter === 'attention' || query.length > 0;
      if (pqSearchClearBtn) pqSearchClearBtn.hidden = query.length === 0;
      panelRoot.querySelectorAll('[data-pq-filter]').forEach((btn) => {
        const active = btn.dataset.pqFilter === filter;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });

      const allTiles = [...pqGridEl.querySelectorAll('[data-provider-quota-id]')];
      let visibleCount = 0;
      for (const tile of allTiles) {
        const isAttention = tile.dataset.pqAttention === '1';
        const hay = String(tile.dataset.pqSearchText || '');
        const hide =
          (filter === 'attention' && !isAttention) ||
          (query.length > 0 && !hay.includes(query));
        tile.hidden = hide;
        if (!hide) visibleCount++;
      }
      if (pqEmptyEl) pqEmptyEl.hidden = visibleCount > 0;
      pqGridEl.hidden = visibleCount === 0;

      const wrapWidth =
        pqWrapEl.getBoundingClientRect?.().width || pqWrapEl.clientWidth || pqGridEl.clientWidth || 0;
      const layout = computeProviderQuotaLayout({
        containerWidth: wrapWidth,
        itemCount: Math.max(visibleCount, 1),
      });
      if (layout.cols !== null) {
        pqGridEl.style.setProperty('--pq-cols', String(layout.cols));
        pqGridEl.dataset.pqCols = String(layout.cols);
      } else {
        pqGridEl.style.removeProperty('--pq-cols');
        delete pqGridEl.dataset.pqCols;
      }
      pqGridEl.dataset.density = layout.density;

      const overflowing = visibleCount > 0 ? updateScrollEdges() : false;
      if (!overflowing) {
        pqWrapEl.dataset.scrollTop = '0';
        pqWrapEl.dataset.scrollBottom = '0';
      }
      if (pqToolbarEl) {
        pqToolbarEl.hidden = !(overflowing || hasActiveFilter);
      }
    };

    applyFilterAndLayout();
    const onPqScroll = () => updateScrollEdges();
    pqGridEl.addEventListener('scroll', onPqScroll, { passive: true });
    let pqResizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      let lastWidth = -1;
      pqResizeObserver = new ResizeObserver((entries) => {
        const nextWidth = Math.round(entries?.[0]?.contentRect?.width ?? pqWrapEl.clientWidth ?? 0);
        if (nextWidth === lastWidth) return;
        lastWidth = nextWidth;
        applyFilterAndLayout();
      });
      pqResizeObserver.observe(pqWrapEl);
    }
    setProviderQuotaLayoutCleanup?.(() => {
      pqGridEl.removeEventListener('scroll', onPqScroll);
      pqResizeObserver?.disconnect();
    });

    panelRoot.querySelectorAll('[data-pq-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.providerQuotaFilter = btn.dataset.pqFilter === 'attention' ? 'attention' : 'all';
        pqGridEl.scrollTop = 0;
        applyFilterAndLayout();
      });
    });
    pqSearchInput?.addEventListener('input', () => {
      uiState.providerQuotaSearch = String(pqSearchInput.value || '');
      pqGridEl.scrollTop = 0;
      applyFilterAndLayout();
    });
    pqSearchInput?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && pqSearchInput.value) {
        ev.preventDefault();
        pqSearchInput.value = '';
        uiState.providerQuotaSearch = '';
        pqGridEl.scrollTop = 0;
        applyFilterAndLayout();
      }
    });
    pqSearchClearBtn?.addEventListener('click', () => {
      if (pqSearchInput) pqSearchInput.value = '';
      uiState.providerQuotaSearch = '';
      pqGridEl.scrollTop = 0;
      applyFilterAndLayout();
      pqSearchInput?.focus({ preventScroll: true });
    });
  }

  const buildVisualRows = (tileEls) => {
    const rows = [];
    tileEls.forEach((el, idx) => {
      const rect = el.getBoundingClientRect();
      let row = null;
      for (const candidate of rows) {
        const tol = Math.max(12, Math.min(rect.height, candidate.avgHeight) * 0.5);
        if (Math.abs(rect.top - candidate.top) <= tol) {
          row = candidate;
          break;
        }
      }
      if (!row) {
        row = {
          top: rect.top,
          bottom: rect.bottom,
          avgHeight: rect.height || 1,
          items: [],
        };
        rows.push(row);
      } else {
        row.top = Math.min(row.top, rect.top);
        row.bottom = Math.max(row.bottom, rect.bottom);
        row.avgHeight = (row.avgHeight * row.items.length + (rect.height || 1)) / (row.items.length + 1);
      }
      row.items.push({ idx, rect, el });
    });
    rows.sort((a, b) => a.top - b.top);
    for (const row of rows) {
      row.items.sort((a, b) => a.rect.left - b.rect.left);
    }
    return rows;
  };

  panelRoot.querySelectorAll('[data-provider-quota-drag-idx]').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.routingSaving || isConfigLockedByActiveRun()) return;
      const gridEl = panelRoot.querySelector('[data-provider-quota-grid="1"]');
      if (!gridEl) return;
      const tileEls = readVisibleProviderQuotaTiles(gridEl);
      const sourceTile = handle.closest('[data-provider-quota-id]');
      const fromIdx = sourceTile ? tileEls.indexOf(sourceTile) : -1;
      if (tileEls.length <= 1 || fromIdx < 0 || fromIdx >= tileEls.length) return;
      ev.preventDefault();
      ev.stopPropagation();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fallback to window
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      sourceTile?.classList.add('is-dragging');
      const ghost = createDragGhost(sourceTile, ev);
      let insertIdx = fromIdx;
      let lastClientX = ev.clientX;
      let lastClientY = ev.clientY;
      let autoScrollRaf = null;
      const clearMarkers = () =>
        tileEls.forEach((el) => el.classList.remove('drop-before-inline', 'drop-after-inline'));

      const compute2dDropTarget = (clientX, clientY) => {
        clearMarkers();
        const ghostRect = ghost.update(clientX, clientY);
        const rows = buildVisualRows(tileEls);
        const res = computeGrid2dDropIndex(rows, fromIdx, ghostRect);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && tileEls[res.indicatorIdx]) {
          tileEls[res.indicatorIdx].classList.add(
            res.indicatorSide === 'after' ? 'drop-after-inline' : 'drop-before-inline',
          );
        }
      };

      const stopAutoScroll = () => {
        if (autoScrollRaf !== null) {
          cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = null;
        }
      };

      const maybeAutoScroll = () => {
        if (gridEl.scrollHeight <= gridEl.clientHeight + 1) {
          stopAutoScroll();
          return;
        }
        const rect = gridEl.getBoundingClientRect();
        const edge = 36;
        let delta = 0;
        if (lastClientY < rect.top + edge) {
          const intensity = Math.min(1, Math.max(0.2, (rect.top + edge - lastClientY) / edge));
          delta = -Math.round(6 + 6 * intensity);
        } else if (lastClientY > rect.bottom - edge) {
          const intensity = Math.min(1, Math.max(0.2, (lastClientY - (rect.bottom - edge)) / edge));
          delta = Math.round(6 + 6 * intensity);
        }
        if (delta === 0) {
          stopAutoScroll();
          return;
        }
        const prev = gridEl.scrollTop;
        gridEl.scrollTop = prev + delta;
        if (gridEl.scrollTop !== prev) {
          compute2dDropTarget(lastClientX, lastClientY);
          autoScrollRaf = requestAnimationFrame(maybeAutoScroll);
        } else {
          stopAutoScroll();
        }
      };

      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
        lastClientX = moveEv.clientX;
        lastClientY = moveEv.clientY;
        compute2dDropTarget(lastClientX, lastClientY);
        if (autoScrollRaf === null && gridEl.scrollHeight > gridEl.clientHeight + 1) {
          autoScrollRaf = requestAnimationFrame(maybeAutoScroll);
        }
      };

      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        stopAutoScroll();
        clearActivePointerDragCleanup(abortDrag);
        uiState.dragging = false;
        clearMarkers();
        ghost.destroy();
        sourceTile?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onEscape);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);
      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };
      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };
      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const visibleIds = readVisibleProviderQuotaIds(gridEl);
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < visibleIds.length;
        if (didMove) {
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup({ flush: !didMove });
        if (!didMove) return;
        const nextVisibleIds = [...visibleIds];
        const [moved] = nextVisibleIds.splice(fromIdx, 1);
        nextVisibleIds.splice(insertIdx, 0, moved);
        const nextAllIds = mergeVisibleOrderIntoAll(gridEl, nextVisibleIds);
        const nextOrder = applyVisibleProviderQuotaOrder(
          uiState.data.config?.routing?.providerQuotaOrder,
          nextAllIds,
          Object.keys(uiState.data.config?.providers || {}),
        );
        await saveRoutingLocked({ routing: { providerQuotaOrder: nextOrder } }, 'toastPrioritySaved');
      };
      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onEscape);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (
        uiState.routingSaving ||
        isConfigLockedByActiveRun() ||
        (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' && ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')
      ) {
        return;
      }
      const gridEl = panelRoot.querySelector('[data-provider-quota-grid="1"]');
      if (!gridEl) return;
      const tileEls = readVisibleProviderQuotaTiles(gridEl);
      const visibleIds = readVisibleProviderQuotaIds(gridEl);
      const sourceTile = handle.closest('[data-provider-quota-id]');
      const idx = sourceTile ? tileEls.indexOf(sourceTile) : -1;
      if (idx < 0 || idx >= visibleIds.length) return;
      let delta = 0;
      if (ev.key === 'ArrowLeft') {
        delta = -1;
      } else if (ev.key === 'ArrowRight') {
        delta = 1;
      } else {
        const curRect = tileEls[idx]?.getBoundingClientRect();
        let cols = 1;
        if (curRect) {
          const tol = Math.max(12, curRect.height * 0.5);
          cols = Math.max(
            1,
            tileEls.filter((el) => Math.abs(el.getBoundingClientRect().top - curRect.top) <= tol).length,
          );
        }
        delta = ev.key === 'ArrowUp' ? -cols : cols;
      }
      const target = idx + delta;
      if (target < 0 || target >= visibleIds.length) return;
      ev.preventDefault();
      const movedId = visibleIds[idx];
      const nextVisibleIds = [...visibleIds];
      const [moved] = nextVisibleIds.splice(idx, 1);
      nextVisibleIds.splice(target, 0, moved);
      const nextAllIds = mergeVisibleOrderIntoAll(gridEl, nextVisibleIds);
      const nextOrder = applyVisibleProviderQuotaOrder(
        uiState.data.config?.routing?.providerQuotaOrder,
        nextAllIds,
        Object.keys(uiState.data.config?.providers || {}),
      );
      const ok = await saveRoutingLocked({ routing: { providerQuotaOrder: nextOrder } }, 'toastPrioritySaved');
      if (ok) {
        const nextHandle = [...panelRoot.querySelectorAll('[data-provider-quota-drag-id]')].find(
          (el) => el.dataset.providerQuotaDragId === movedId,
        );
        if (nextHandle) {
          nextHandle.focus({ preventScroll: true });
          nextHandle.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
    });
  });

  }

  function bindRoutingTabEvents() {
  const routingExt = typeof extensions !== 'undefined' ? extensions?.routing : null;
  const extCtx = { byId, domId, idAttrs, qs, qsa, uiState, tr, esc, callTool, showToast, openExternalUrl, getRefreshCooldownMs, panelRoot };
  const activeStages = routingExt?.getActiveStages ? routingExt.getActiveStages(uiState.data?.config) : ['plan', 'implement'];
  for (const stage of activeStages) {
    const sel = panelRoot.querySelector(`.add-slot-provider[data-stage="${stage}"]`);
    const grpSel = panelRoot.querySelector(`.add-slot-packy-group[data-stage="${stage}"]`);
    if (sel) {
      populateAddSlotDatalist(stage, sel.value);
      sel.addEventListener('change', () => populateAddSlotDatalist(stage, sel.value));
    }
    if (grpSel && sel) {
      grpSel.addEventListener('change', () => populateAddSlotDatalist(stage, sel.value, grpSel.value));
    }
  }
  panelRoot.querySelectorAll('.edit-slot-packy-group').forEach((grpSel) => {
    grpSel.addEventListener('change', () => {
      const row = grpSel.closest('.slot-row');
      const combo = row?.querySelector('[data-model-combo]');
      const runnerSel = row?.querySelector('.edit-slot-runner');
      const nextGroup = grpSel.value.trim().toLowerCase();
      if (combo) combo.dataset.tokenGroup = nextGroup;
      const pid = combo?.dataset?.providerId || '';
      const prov =
        uiState.data.config?.providers && Object.hasOwn(uiState.data.config.providers, pid)
          ? uiState.data.config.providers[pid]
          : null;
      if (runnerSel && prov) {
        for (const opt of runnerSel.options) {
          opt.disabled = isRunnerOptionDisabledUi(prov, opt.value, nextGroup);
        }
        if (isRunnerOptionDisabledUi(prov, runnerSel.value, nextGroup)) {
          runnerSel.value = 'auto';
        }
      }
    });
  });

  panelRoot.querySelectorAll('[data-stage-mode]').forEach((sel) => {
    sel.addEventListener('change', async (ev) => {
      const stage = sel.dataset.stageMode;
      const currentRouting =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? uiState.data.config.routing
          : {};
      const savedMode =
        stage === 'plan' ? currentRouting.planMode || 'serial' : currentRouting.implementMode || 'serial';
      const nextMode = sel.value;
      const patch = {};
      if (stage === 'plan') {
        patch.planMode = nextMode;
        const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi('plan', nextMode, currentRouting)));
        const curConc = normalizeUiConcurrency(currentRouting.planConcurrency ?? currentRouting.maxParallel, 2);
        patch.planConcurrency = Math.min(maxSelectable, Math.max(2, curConc));
      } else if (stage === 'implement') {
        patch.implementMode = nextMode;
        const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi('implement', nextMode, currentRouting)));
        const curConc = normalizeUiConcurrency(currentRouting.implementConcurrency ?? currentRouting.maxParallel, 2);
        patch.implementConcurrency = Math.min(maxSelectable, Math.max(2, curConc));
      }
      const ok = await saveRoutingLocked({ routing: patch }, 'toastRoutingModeSaved', ev.currentTarget);
      if (!ok && sel.isConnected) sel.value = savedMode;
    });
  });

  panelRoot.querySelectorAll('[data-stage-concurrency]').forEach((sel) => {
    sel.addEventListener('change', async (ev) => {
      const stage = sel.dataset.stageConcurrency;
      const currentRouting =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? uiState.data.config.routing
          : {};
      const mode = stage === 'plan' ? currentRouting.planMode || 'serial' : currentRouting.implementMode || 'serial';
      const maxSelectable = Math.max(2, Math.min(4, countEligibleStageModelsUi(stage, mode, currentRouting)));
      const savedConcurrency = Math.min(
        maxSelectable,
        normalizeUiConcurrency(
          stage === 'plan'
            ? currentRouting.planConcurrency ?? currentRouting.maxParallel ?? 2
            : currentRouting.implementConcurrency ?? currentRouting.maxParallel ?? 2,
          2,
        ),
      );
      const requested = Math.round(Number(sel.value) || 2);
      const nextConcurrency = Math.min(maxSelectable, Math.max(2, requested));
      const patch =
        stage === 'plan'
          ? { planConcurrency: nextConcurrency }
          : stage === 'implement'
            ? { implementConcurrency: nextConcurrency }
            : {};
      const ok = await saveRoutingLocked({ routing: patch }, 'toastRoutingModeSaved', ev.currentTarget);
      if (!ok && sel.isConnected) sel.value = String(savedConcurrency);
    });
  });

  panelRoot.querySelectorAll('[data-clear-cooldown]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const providerId = btn.dataset.clearCooldown;
      if (!providerId) return;
      btn.disabled = true;
      uiState.cooldownClearReqSeq++;
      const seq = (uiState.cooldownClearReqSeqByProvider[providerId] =
        (uiState.cooldownClearReqSeqByProvider[providerId] || 0) + 1);
      const epoch = uiState.stateEpoch;
      const startCompletionSeq = uiState.cooldownClearCompletionSeq;
      try {
        const res = await callTool('app_clear_provider_cooldown', { providerId });
        if (seq !== uiState.cooldownClearReqSeqByProvider[providerId] || epoch !== uiState.stateEpoch) return;
        const myCompletionSeq = ++uiState.cooldownClearCompletionSeq;
        uiState.cooldownClearCompletedByProvider[providerId] = {
          epoch,
          completionSeq: myCompletionSeq,
        };
        if (res.cooldowns && uiState.data) {
          uiState.data.cooldowns = filterStaleIncomingCooldowns(
            res.cooldowns,
            epoch,
            startCompletionSeq,
            providerId,
          );
        }
        showToast(tr('toastCooldownCleared'));
        syncHeaderHealth();
        deferOrRenderForTabs(['routing']);
      } catch (e) {
        if (seq === uiState.cooldownClearReqSeqByProvider[providerId] && epoch === uiState.stateEpoch) {
          showToast(e?.message || tr('actionFailed'));
        }
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });

  // Pointer-based 6-dot drag handle reorder (cached geometry prevents per-frame layout thrashing)
  panelRoot.querySelectorAll('.drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.routingSaving || isConfigLockedByActiveRun()) return;
      const stage = handle.dataset.dragStage;
      const rawIdx = String(handle.dataset.dragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const fromIdx = Number(rawIdx);
      const listEl = panelRoot.querySelector(`[data-stage-list="${stage}"]`);
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll(`[data-slot-stage="${stage}"]`)];
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;

      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fall back to window listeners when pointer capture is unavailable
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');
      const rowRects = rowEls.map((r) => r.getBoundingClientRect());
      const ghost = createDragGhost(sourceRow, ev);

      let insertIdx = fromIdx;

      const clearMarkers = () => {
        rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const ghostRect = ghost.update(moveEv.clientX, moveEv.clientY);
        const res = computeVerticalDropIndex(rowRects, fromIdx, ghostRect.top, ghostRect.height);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && rowEls[res.indicatorIdx]) {
          rowEls[res.indicatorIdx].classList.add(res.indicatorSide === 'after' ? 'drop-after' : 'drop-before');
        }
      };

      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        clearActivePointerDragCleanup(abortDrag);
        uiState.dragging = false;
        clearMarkers();
        ghost.destroy();
        sourceRow?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onEscape);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) {
            handle.releasePointerCapture(ev.pointerId);
          }
        } catch {
          // ignore release errors
        }
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);

      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };
      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };

      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < rowEls.length;
        if (didMove) {
          // Discard stale deferred snapshot before persisting user's new order
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup();
        if (!didMove) return;
        const routing = structuredClone(uiState.data.config.routing);
        const list = routing?.[stage];
        if (!routing || !Array.isArray(list) || fromIdx >= list.length || insertIdx >= list.length) return;
        const [moved] = list.splice(fromIdx, 1);
        list.splice(insertIdx, 0, moved);
        await saveRoutingLocked({ routing }, 'toastPrioritySaved');
      };

      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onEscape);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });

    handle.addEventListener('keydown', async (ev) => {
      if (uiState.routingSaving || isConfigLockedByActiveRun() || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
      const stage = handle.dataset.dragStage;
      const rawIdx = String(handle.dataset.dragIndex ?? '');
      if (!/^\d+$/u.test(rawIdx)) return;
      const idx = Number(rawIdx);
      const routing = structuredClone(uiState.data.config.routing);
      const list = routing?.[stage];
      if (!routing || typeof routing !== 'object' || !Array.isArray(list)) return;
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= list.length) return;
      ev.preventDefault();
      [list[idx], list[target]] = [list[target], list[idx]];
      const ok = await saveRoutingLocked({ routing }, 'toastPrioritySaved');
      if (ok) {
        panelRoot.querySelector(`.drag-handle[data-drag-stage="${stage}"][data-drag-index="${target}"]`)?.focus();
      }
    });
  });

  panelRoot.querySelectorAll('[data-edit-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      const colonIdx = btn.dataset.editSlot.indexOf(':');
      if (colonIdx < 0) return;
      const stage = btn.dataset.editSlot.slice(0, colonIdx);
      const slotId = btn.dataset.editSlot.slice(colonIdx + 1);
      uiState.editingSlot = { stage, slotId };
      render();
    });
  });

  panelRoot.querySelectorAll('[data-cancel-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.editingSlot = null;
      if (uiState.pendingToolResult && uiState.inFlightMutations === 0) {
        const deferred = uiState.pendingToolResult;
        uiState.pendingToolResult = null;
        uiState.pendingRenderAfterEdit = false;
        applyIncomingToolResult(deferred);
        return;
      }
      render();
    });
  });

  panelRoot.querySelectorAll('[data-save-slot-edit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const colonIdx = btn.dataset.saveSlotEdit.indexOf(':');
      if (colonIdx < 0) return;
      const stage = btn.dataset.saveSlotEdit.slice(0, colonIdx);
      const slotId = btn.dataset.saveSlotEdit.slice(colonIdx + 1);
      const row = btn.closest('.slot-row');
      const routing = structuredClone(uiState.data.config.routing);
      if (!routing || typeof routing !== 'object' || !Array.isArray(routing[stage])) {
        uiState.editingSlot = null;
        showToast(tr('actionFailed'));
        render();
        return;
      }
      routing[stage] = routing[stage].filter((s) => s && typeof s === 'object');
      const slot = routing[stage]?.find((s) => s.id === slotId);
      if (!slot || !row) {
        uiState.editingSlot = null;
        showToast(tr('actionFailed'));
        render();
        return;
      }
      const prov =
        uiState.data.config?.providers && Object.hasOwn(uiState.data.config.providers, slot.providerId)
          ? uiState.data.config.providers[slot.providerId]
          : null;
      const nextModel = row.querySelector('.edit-slot-model')?.value.trim() ?? '';
      const nextLabel = row.querySelector('.edit-slot-label')?.value.trim() ?? '';
      const editGroupSel = row.querySelector('.edit-slot-packy-group');
      const nextTokenGroup = editGroupSel ? editGroupSel.value.trim().toLowerCase() : String(slot.tokenGroup || '').trim().toLowerCase();
      if (isUnifiedPackyProviderUi(prov)) {
        const allowedGroups = routingExt?.filterSlotPackyGroups
          ? routingExt.filterSlotPackyGroups(stage, nextTokenGroup ? [nextTokenGroup] : [], prov)
          : nextTokenGroup
            ? [nextTokenGroup]
            : [];
        if (!nextTokenGroup || !allowedGroups.includes(nextTokenGroup)) {
          showToast(tr('packySlotGroupRequiredToast'));
          return;
        }
      }
      const rawNextRunner =
        Boolean(routingExt?.isRunnerLockedToAuto?.(stage, prov)) ||
        (prov?.kind === 'subscription' && prov?.cli !== 'opencode')
          ? 'auto'
          : row.querySelector('.edit-slot-runner')?.value || 'auto';
      const nextRunner =
        isRunnerOptionDisabledUi(prov, rawNextRunner, nextTokenGroup) || (stage !== 'plan' && rawNextRunner === 'http')
          ? 'auto'
          : rawNextRunner;
      const nextEffort = prov?.cli === 'agy' ? '' : row.querySelector('.edit-slot-effort')?.value.trim() ?? '';
      slot.model = nextModel;
      slot.label = nextLabel || prov?.name || slot.providerId;
      if (nextTokenGroup) slot.tokenGroup = nextTokenGroup;
      else delete slot.tokenGroup;
      slot.runner = nextRunner;
      slot.effort = nextEffort;
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotSaved', btn);
    });
  });

  panelRoot.querySelectorAll('[data-toggle-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const parts = btn.dataset.toggleSlot.split(':');
      if (parts.length !== 2) return;
      const [stage, idxStr] = parts;
      if (!/^\d+$/u.test(idxStr || '')) return;
      const idx = Number(idxStr);
      const routing = structuredClone(uiState.data.config.routing);
      if (
        !routing ||
        typeof routing !== 'object' ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        !Array.isArray(routing[stage]) ||
        !routing[stage][idx] ||
        typeof routing[stage][idx] !== 'object' ||
        Array.isArray(routing[stage][idx])
      ) {
        return;
      }
      routing[stage][idx].enabled = !routing[stage][idx].enabled;
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotToggled', btn);
    });
  });

  panelRoot.querySelectorAll('[data-del-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const parts = btn.dataset.delSlot.split(':');
      if (parts.length !== 2) return;
      const [stage, idxStr] = parts;
      if (!/^\d+$/u.test(idxStr || '')) return;
      const idx = Number(idxStr);
      const routing = structuredClone(uiState.data.config.routing);
      if (
        !routing ||
        typeof routing !== 'object' ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        !Array.isArray(routing[stage]) ||
        idx >= routing[stage].length
      ) {
        return;
      }
      routing[stage].splice(idx, 1);
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotRemoved', btn);
    });
  });

  panelRoot.querySelectorAll('[data-add-slot-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stage = btn.dataset.addSlotBtn;
      const form = panelRoot.querySelector(`[data-add-slot-form="${stage}"]`);
      if (!form) return;
      const providerId = form.querySelector('.add-slot-provider')?.value || '';
      if (!providerId) return;
      const model = (form.querySelector('.add-slot-model')?.value || '').trim();
      const label = (form.querySelector('.add-slot-label')?.value || '').trim();
      const runnerSel = form.querySelector('.add-slot-runner');
      const effortSel = form.querySelector('.add-slot-effort');
      const provider =
        uiState.data.config?.providers && Object.hasOwn(uiState.data.config.providers, providerId)
          ? uiState.data.config.providers[providerId]
          : null;
      if (!provider || typeof provider !== 'object') return;
      const addGroupSel = form.querySelector('.add-slot-packy-group');
      const tokenGroup = isUnifiedPackyProviderUi(provider) ? (addGroupSel?.value || '').trim().toLowerCase() : '';
      if (isUnifiedPackyProviderUi(provider)) {
        const allowedGroups = routingExt?.filterSlotPackyGroups
          ? routingExt.filterSlotPackyGroups(stage, tokenGroup ? [tokenGroup] : [], provider)
          : tokenGroup
            ? [tokenGroup]
            : [];
        if (!tokenGroup || !allowedGroups.includes(tokenGroup)) {
          showToast(tr('packySlotGroupRequiredToast'));
          return;
        }
      }
      const rawRunner =
        Boolean(routingExt?.isRunnerLockedToAuto?.(stage, provider)) ||
        (provider?.kind === 'subscription' && provider?.cli !== 'opencode')
          ? 'auto'
          : runnerSel?.value || 'auto';
      const runner =
        isRunnerOptionDisabledUi(provider, rawRunner, tokenGroup) || (stage !== 'plan' && rawRunner === 'http')
          ? 'auto'
          : rawRunner;
      const effort = provider?.cli === 'agy' ? '' : effortSel?.value.trim() || '';
      const routing =
        uiState.data.config.routing && typeof uiState.data.config.routing === 'object'
          ? structuredClone(uiState.data.config.routing)
          : {};
      if (!Array.isArray(routing[stage])) routing[stage] = [];
      const effModel = model || provider.defaultModel;
      routing[stage].push({
        id: `${stage}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        providerId,
        model: effModel,
        label: label || provider.name,
        enabled: true,
        quotaGroup: '',
        ...(tokenGroup ? { tokenGroup } : {}),
        runner,
        effort,
      });
      clampRoutingConcurrencies(routing);
      await saveRoutingLocked({ routing }, 'toastSlotAdded', btn);
    });
  });

  byId('btn-save-failover')?.addEventListener('click', async (ev) => {
    const parseIntClamped = (id, min, max, fallback) => {
      const raw = byId(id)?.value;
      if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
      const n = Number(raw);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, Math.round(n)));
    };
    const cur = uiState.data?.config?.failover || {};
    const failover = {
      agyReservePercent: parseIntClamped('fo-reserve', 0, 50, cur.agyReservePercent ?? 5),
      agyUsageCacheSec: parseIntClamped('fo-cache', 30, 3600, cur.agyUsageCacheSec ?? 120),
      rateLimitCooldownSec: parseIntClamped('fo-429', 5, 3600, cur.rateLimitCooldownSec ?? 60),
      networkCooldownSec: parseIntClamped('fo-5xx', 5, 1800, cur.networkCooldownSec ?? 30),
      maxProviderSwitches: parseIntClamped('fo-switches', 1, 10, cur.maxProviderSwitches ?? 5),
      maxKeyRetriesPerProvider: parseIntClamped('fo-key-retries', 1, 10, cur.maxKeyRetriesPerProvider ?? 3),
    };
    await saveRoutingLocked({ failover }, 'toastFailoverSaved', ev.currentTarget);
  });

  // ---- Stage Custom Prompts Events (Stage 1 / Stage 2 / Stage 3) ----
  const STAGE_PROMPT_KEYS = ['overall', 'plan', 'implement'];
  const MAX_PROMPT_CHARS = 1500;
  const EXAMPLE_KEYS = {
    overall: 'stagePromptOverallExample',
    plan: 'stagePromptPlanExample',
    implement: 'stagePromptImplementExample',
  };
  const readStagePromptsDraft = () => {
    const saved = uiState.data?.config?.routing?.stagePrompts || {};
    const out = {};
    for (const k of STAGE_PROMPT_KEYS) {
      const d = uiState.stagePromptsDraft?.[k];
      const s = saved[k];
      out[k] = {
        enabled: typeof d?.enabled === 'boolean' ? d.enabled : Boolean(s?.enabled),
        text: typeof d?.text === 'string' ? d.text : String(s?.text || ''),
      };
    }
    return out;
  };
  const ensureStagePromptsDraft = () => {
    if (!uiState.stagePromptsDraft) {
      uiState.stagePromptsDraft = readStagePromptsDraft();
    }
    return uiState.stagePromptsDraft;
  };
  const syncStagePromptsUiMeta = () => {
    const saved = uiState.data?.config?.routing?.stagePrompts || {};
    const draft = readStagePromptsDraft();
    const locked = isConfigLockedByActiveRun();
    let dirty = false;
    for (const k of STAGE_PROMPT_KEYS) {
      const entry = draft[k];
      const s = saved[k];
      if (entry.enabled !== Boolean(s?.enabled) || entry.text !== String(s?.text || '')) dirty = true;
      const panel = panelRoot.querySelector(`[data-stage-prompt-panel="${k}"]`);
      if (panel) panel.classList.toggle('is-active', entry.enabled);
      const emptyBadge = panelRoot.querySelector(`[data-stage-prompt-empty-badge="${k}"]`);
      if (emptyBadge) emptyBadge.hidden = !(entry.enabled && entry.text.trim().length === 0);
      const countEl = panelRoot.querySelector(`[data-stage-prompt-count="${k}"]`);
      if (countEl) {
        countEl.textContent = `${entry.text.length} / ${MAX_PROMPT_CHARS}`;
        countEl.classList.toggle('is-limit', entry.text.length >= MAX_PROMPT_CHARS);
      }
      const clearBtn = panelRoot.querySelector(`[data-stage-prompt-clear="${k}"]`);
      if (clearBtn) clearBtn.disabled = locked || entry.text.length === 0;
    }
    const dirtyEl = panelRoot.querySelector('[data-stage-prompts-dirty]');
    if (dirtyEl) dirtyEl.hidden = !dirty;
  };

  panelRoot.querySelectorAll('[data-stage-prompt-text]').forEach((ta) => {
    ta.addEventListener('input', () => {
      const key = ta.dataset.stagePromptText;
      if (!STAGE_PROMPT_KEYS.includes(key)) return;
      const draft = ensureStagePromptsDraft();
      draft[key].text = ta.value;
      syncStagePromptsUiMeta();
    });
  });

  panelRoot.querySelectorAll('[data-stage-prompt-example]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.stagePromptExample;
      if (!STAGE_PROMPT_KEYS.includes(key) || isConfigLockedByActiveRun()) return;
      const draft = ensureStagePromptsDraft();
      const example = tr(EXAMPLE_KEYS[key]);
      draft[key].text = example;
      const ta = panelRoot.querySelector(`[data-stage-prompt-text="${key}"]`);
      if (ta) {
        ta.value = example;
        ta.focus();
      }
      syncStagePromptsUiMeta();
    });
  });

  panelRoot.querySelectorAll('[data-stage-prompt-clear]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.stagePromptClear;
      if (!STAGE_PROMPT_KEYS.includes(key) || isConfigLockedByActiveRun()) return;
      const draft = ensureStagePromptsDraft();
      draft[key].text = '';
      const ta = panelRoot.querySelector(`[data-stage-prompt-text="${key}"]`);
      if (ta) {
        ta.value = '';
        ta.focus();
      }
      syncStagePromptsUiMeta();
    });
  });

  panelRoot.querySelectorAll('[data-stage-prompt-toggle]').forEach((chk) => {
    chk.addEventListener('change', async () => {
      const key = chk.dataset.stagePromptToggle;
      if (!STAGE_PROMPT_KEYS.includes(key)) return;
      const prevDraft = uiState.stagePromptsDraft ? structuredClone(uiState.stagePromptsDraft) : null;
      const draft = ensureStagePromptsDraft();
      const nextEnabled = Boolean(chk.checked);
      draft[key].enabled = nextEnabled;
      const wasEmpty = draft[key].text.trim().length === 0;
      syncStagePromptsUiMeta();
      const ok = await saveRoutingLocked({ routing: { stagePrompts: structuredClone(draft) } }, 'toastStagePromptsSaved', chk);
      if (ok) {
        uiState.stagePromptsDraft = null;
        render({ preserveView: true });
        if (nextEnabled && wasEmpty) {
          panelRoot.querySelector(`[data-stage-prompt-text="${key}"]`)?.focus();
        }
      } else {
        uiState.stagePromptsDraft = prevDraft;
        if (chk.isConnected) chk.checked = !nextEnabled;
        syncStagePromptsUiMeta();
      }
    });
  });

  byId('btn-save-stage-prompts')?.addEventListener('click', async (ev) => {
    const draft = readStagePromptsDraft();
    const ok = await saveRoutingLocked({ routing: { stagePrompts: draft } }, 'toastStagePromptsSaved', ev.currentTarget);
    if (ok) {
      uiState.stagePromptsDraft = null;
      render({ preserveView: true });
    }
  });

  byId('btn-stage-prompts-copy-ai-template')?.addEventListener('click', async () => {
    const cfg = uiState.data?.config || {};
    const r = cfg.routing && typeof cfg.routing === 'object' ? cfg.routing : {};
    const providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
    const mapActiveSlots = (stage) => {
      const list = Array.isArray(r[stage]) ? r[stage] : [];
      const out = [];
      let rank = 1;
      for (const s of list) {
        if (!s || typeof s !== 'object' || s.enabled === false) continue;
        const p = Object.hasOwn(providers, s.providerId) ? providers[s.providerId] : null;
        if (!p || p.enabled === false) continue;
        const wire = String(p.wireApi || '').toLowerCase();
        const runner = String(s.runner || 'auto').toLowerCase();
        const cliKey = String(p.cli || '').toLowerCase();
        const cliInfo = cliKey ? uiState.data?.clis?.[cliKey] : null;
        const isCliMissing = Boolean(cliKey && cliInfo && cliInfo.installed === false);
        const isPackyGeminiGroup =
          isUnifiedPackyProviderUi(p) && /^gemini(?:$|-)/iu.test(String(s.tokenGroup || '').trim());
        const isHttpOnly =
          stage === 'plan' &&
          (runner === 'http' ||
            (p.kind !== 'subscription' && wire === 'gemini' && runner === 'auto') ||
            (isPackyGeminiGroup && runner === 'auto') ||
            (isCliMissing && runner === 'auto'));
        out.push({
          rank: rank++,
          providerName: String(p.name || s.providerId),
          model: String(s.model || p.defaultModel || '').trim(),
          runner,
          effort: p.cli === 'agy' ? '' : String(s.effort || '').trim(),
          isHttpOnly,
        });
      }
      return out;
    };
    const routingContext = {
      triggerMode: cfg.triggerMode === 'global' ? 'global' : 'keywords',
      planMode: r.planMode || 'serial',
      planConcurrency: r.planConcurrency ?? r.maxParallel ?? 2,
      implementMode: r.implementMode || 'serial',
      implementConcurrency: r.implementConcurrency ?? r.maxParallel ?? 2,
      planSlots: mapActiveSlots('plan'),
      implementSlots: mapActiveSlots('implement'),
    };
    const tpl = buildStagePromptsAiTemplate(uiState.lang, readStagePromptsDraft(), routingContext);
    const ok = await copyTextToClipboard(tpl);
    showToast(ok ? tr('toastStagePromptsAiTemplateCopied') : selectCopyShortcutToast());
  });

  byId('btn-stage-prompts-export')?.addEventListener('click', () => {
    const payload = exportStagePromptsPayload(readStagePromptsDraft());
    uiState.stagePromptsExportText = JSON.stringify(payload, null, 2);
    uiState.stagePromptsImportOpen = false;
    render({ preserveView: true });
  });

  byId('btn-stage-prompts-export-copy')?.addEventListener('click', async () => {
    if (!uiState.stagePromptsExportText) return;
    const ok = await copyTextToClipboard(uiState.stagePromptsExportText);
    if (ok) {
      showToast(tr('toastCopied'));
      return;
    }
    const box = byId('stage-prompts-export-box');
    if (box) {
      box.focus?.();
      box.select?.();
    }
    showToast(selectCopyShortcutToast());
  });

  byId('btn-stage-prompts-export-download')?.addEventListener('click', async () => {
    if (!uiState.stagePromptsExportText) return;
    try {
      const hostRes = await hostBridge?.downloadFile?.({
        fileName: 'stage-prompts.json',
        mimeType: 'application/json;charset=utf-8',
        text: uiState.stagePromptsExportText,
      });
      if (hostRes) return;
    } catch {
      // fall through to browser anchor download
    }
    try {
      const blob = new Blob([uiState.stagePromptsExportText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'stage-prompts.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      const box = byId('stage-prompts-export-box');
      if (box) {
        box.focus?.();
        box.select?.();
      }
      showToast(selectCopyShortcutToast());
    }
  });

  byId('btn-stage-prompts-export-close')?.addEventListener('click', () => {
    uiState.stagePromptsExportText = '';
    render({ preserveView: true });
  });

  byId('btn-stage-prompts-import-toggle')?.addEventListener('click', () => {
    uiState.stagePromptsImportOpen = !uiState.stagePromptsImportOpen;
    if (uiState.stagePromptsImportOpen) uiState.stagePromptsExportText = '';
    render({ preserveView: true });
  });

  byId('btn-stage-prompts-import-cancel')?.addEventListener('click', () => {
    uiState.stagePromptsImportOpen = false;
    render({ preserveView: true });
  });

  byId('stage-prompts-import-mode')?.addEventListener('change', (ev) => {
    uiState.stagePromptsImportMode = ev.currentTarget.value === 'replace' ? 'replace' : 'merge';
  });

  byId('stage-prompts-import-box')?.addEventListener('input', (ev) => {
    uiState.stagePromptsImportText = ev.currentTarget.value;
  });

  byId('stage-prompts-import-file')?.addEventListener('change', async (ev) => {
    const inputEl = ev.currentTarget;
    if (isConfigLockedByActiveRun()) {
      if (inputEl) inputEl.value = '';
      return;
    }
    const file = inputEl?.files?.[0];
    if (!file) return;
    try {
      uiState.stagePromptsImportText = await file.text();
      render({ preserveView: true });
    } catch {
      showToast(tr('actionFailed'));
    } finally {
      if (inputEl) inputEl.value = '';
    }
  });

  byId('btn-stage-prompts-import-confirm')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const rawText = String(byId('stage-prompts-import-box')?.value ?? uiState.stagePromptsImportText ?? '').trim();
    if (!rawText) {
      showToast(tr('errStagePromptsImportInvalid'));
      return;
    }
    const mode = byId('stage-prompts-import-mode')?.value === 'replace' ? 'replace' : 'merge';
    let parsed;
    try {
      parsed = parseStagePromptsImportJson(rawText, {
        mode,
        existing: readStagePromptsDraft(),
      });
    } catch (err) {
      const msg = String(err?.message || '').trim();
      const translated = msg ? translateServerMessage(uiState.lang, msg) : '';
      showToast(
        translated && translated !== '配置参数错误' && msg !== '配置参数错误'
          ? translated
          : tr('errStagePromptsImportInvalid'),
      );
      return;
    }
    const ok = await saveRoutingLocked(
      { routing: { stagePrompts: parsed.stagePrompts } },
      'toastStagePromptsImported',
      btn,
      { updated: parsed.updatedCount, enabled: parsed.enabledCount },
    );
    if (ok) {
      uiState.stagePromptsDraft = null;
      uiState.stagePromptsImportOpen = false;
      uiState.stagePromptsImportText = '';
      render({ preserveView: true });
    }
  });

  // ---- Scenario Presets Events ----
  const getLiveRoutingContextForScenario = () => {
    const cfg = uiState.data?.config || {};
    const r = cfg.routing && typeof cfg.routing === 'object' ? cfg.routing : {};
    const providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
    const mapActive = (stage) => {
      const list = Array.isArray(r[stage]) ? r[stage] : [];
      const out = [];
      for (const s of list) {
        if (!s || typeof s !== 'object' || s.enabled === false) continue;
        const p = Object.hasOwn(providers, s.providerId) ? providers[s.providerId] : null;
        if (!p || p.enabled === false) continue;
        const wire = String(p.wireApi || '').toLowerCase();
        const runner = String(s.runner || 'auto').toLowerCase();
        const cliKey = String(p.cli || '').toLowerCase();
        const cliInfo = cliKey ? uiState.data?.clis?.[cliKey] : null;
        const isCliMissing = Boolean(cliKey && cliInfo && cliInfo.installed === false);
        const isPackyGeminiGroup =
          isUnifiedPackyProviderUi(p) && /^gemini(?:$|-)/iu.test(String(s.tokenGroup || '').trim());
        const isHttpOnly =
          runner === 'http' ||
          (p.kind !== 'subscription' && wire === 'gemini' && runner === 'auto') ||
          (isPackyGeminiGroup && runner === 'auto') ||
          (isCliMissing && runner === 'auto');
        const effectiveModel = String(s.model || p.defaultModel || '').trim();
        out.push({
          providerId: s.providerId,
          providerName: String(p.name || s.providerId),
          kind: p.kind || '',
          model: String(s.model || '').trim(),
          effectiveModel,
          tokenGroup: String(s.tokenGroup || p.tokenGroup || '').trim().toLowerCase(),
          runner,
          effort: p.cli === 'agy' ? '' : String(s.effort || '').trim(),
          isHttpOnly,
        });
      }
      return out;
    };
    return {
      triggerMode: cfg.triggerMode === 'global' ? 'global' : 'keywords',
      planMode: r.planMode || 'serial',
      planConcurrency: r.planConcurrency ?? r.maxParallel ?? 2,
      implementMode: r.implementMode || 'serial',
      implementConcurrency: r.implementConcurrency ?? r.maxParallel ?? 2,
      planSlots: mapActive('plan'),
      implementSlots: mapActive('implement'),
    };
  };
  const getSavedScenarioPresets = () =>
    normalizeScenarioPresets(uiState.data?.config?.routing?.scenarioPresets, []);
  const openScenarioDraft = (preset, editingId) => {
    uiState.scenarioPresetEditingId = editingId;
    uiState.scenarioPresetDraft = {
      id: preset.id,
      name: preset.name || '',
      enabled: preset.enabled !== false,
      matchMode: preset.matchMode === 'keyword_only' ? 'keyword_only' : 'keyword_or_intent',
      keywordsText: Array.isArray(preset.keywords) ? preset.keywords.join(', ') : '',
      whenToUse: preset.whenToUse || '',
      routingOverride: normalizeRoutingOverride(preset.routingOverride),
      stagePrompts: structuredClone(preset.stagePrompts || {}),
      compatibility: structuredClone(preset.compatibility || { requiresPlanFileTools: false, authoredModels: [] }),
    };
    uiState.scenarioPresetExportText = '';
    uiState.scenarioPresetImportOpen = false;
    render({ preserveView: true });
  };

  byId('btn-scenario-add')?.addEventListener('click', () => {
    if (isConfigLockedByActiveRun()) return;
    openScenarioDraft(createEmptyScenarioPreset(), '__new__');
  });

  byId('btn-scenario-copy-ai-template')?.addEventListener('click', async () => {
    const tpl = buildScenarioPresetsAiTemplate(
      uiState.lang,
      getSavedScenarioPresets(),
      getLiveRoutingContextForScenario(),
    );
    const ok = await copyTextToClipboard(tpl);
    showToast(ok ? tr('toastScenarioAiTemplateCopied') : selectCopyShortcutToast());
  });

  byId('btn-scenario-export-all')?.addEventListener('click', () => {
    try {
      const payload = exportScenarioPresetsPayload(getSavedScenarioPresets());
      uiState.scenarioPresetExportText = JSON.stringify(payload, null, 2);
      uiState.scenarioPresetImportOpen = false;
      render({ preserveView: true });
    } catch (err) {
      showToast(err?.message || tr('actionFailed'));
    }
  });

  byId('btn-scenario-export-copy')?.addEventListener('click', async () => {
    if (!uiState.scenarioPresetExportText) return;
    const ok = await copyTextToClipboard(uiState.scenarioPresetExportText);
    if (ok) {
      showToast(tr('toastCopied'));
      return;
    }
    const box = byId('scenario-export-box');
    if (box) {
      box.focus?.();
      box.select?.();
    }
    showToast(selectCopyShortcutToast());
  });

  byId('btn-scenario-export-download')?.addEventListener('click', async () => {
    if (!uiState.scenarioPresetExportText) return;
    try {
      const hostRes = await hostBridge?.downloadFile?.({
        fileName: 'scenario-presets.json',
        mimeType: 'application/json;charset=utf-8',
        text: uiState.scenarioPresetExportText,
      });
      if (hostRes) return;
    } catch {
      // fall through
    }
    try {
      const blob = new Blob([uiState.scenarioPresetExportText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'scenario-presets.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      showToast(selectCopyShortcutToast());
    }
  });

  byId('btn-scenario-export-close')?.addEventListener('click', () => {
    uiState.scenarioPresetExportText = '';
    render({ preserveView: true });
  });

  byId('btn-scenario-import-toggle')?.addEventListener('click', () => {
    uiState.scenarioPresetImportOpen = !uiState.scenarioPresetImportOpen;
    if (uiState.scenarioPresetImportOpen) uiState.scenarioPresetExportText = '';
    render({ preserveView: true });
  });

  byId('btn-scenario-import-cancel')?.addEventListener('click', () => {
    uiState.scenarioPresetImportOpen = false;
    render({ preserveView: true });
  });

  byId('scenario-import-mode')?.addEventListener('change', (ev) => {
    uiState.scenarioPresetImportMode = ev.currentTarget.value === 'replace' ? 'replace' : 'merge';
  });

  byId('scenario-import-box')?.addEventListener('input', (ev) => {
    uiState.scenarioPresetImportText = ev.currentTarget.value;
  });

  byId('scenario-import-file')?.addEventListener('change', async (ev) => {
    const inputEl = ev.currentTarget;
    if (isConfigLockedByActiveRun()) {
      if (inputEl) inputEl.value = '';
      return;
    }
    const file = inputEl?.files?.[0];
    if (!file) return;
    try {
      uiState.scenarioPresetImportText = await file.text();
      render({ preserveView: true });
    } catch {
      showToast(tr('actionFailed'));
    } finally {
      if (inputEl) inputEl.value = '';
    }
  });

  byId('btn-scenario-import-confirm')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const rawText = String(byId('scenario-import-box')?.value ?? uiState.scenarioPresetImportText ?? '').trim();
    if (!rawText) {
      showToast(tr('errScenarioImportInvalid'));
      return;
    }
    const mode = byId('scenario-import-mode')?.value === 'replace' ? 'replace' : 'merge';
    let parsed;
    try {
      parsed = parseScenarioPresetsImportJson(rawText, {
        mode,
        existing: getSavedScenarioPresets(),
      });
    } catch (err) {
      const msg = String(err?.message || '').trim();
      const translated = msg ? translateServerMessage(uiState.lang, msg) : '';
      showToast(
        translated && translated !== '配置参数错误' && msg !== '配置参数错误'
          ? translated
          : tr('errScenarioImportInvalid'),
      );
      return;
    }
    const ok = await saveRoutingLocked(
      { routing: { scenarioPresets: parsed.presets } },
      'toastScenarioImported',
      btn,
      { count: parsed.totalCount },
      { preserveView: true },
    );
    if (ok) {
      uiState.scenarioPresetImportOpen = false;
      uiState.scenarioPresetImportText = '';
      uiState.scenarioPresetEditingId = null;
      uiState.scenarioPresetDraft = null;
      render({ preserveView: true });
    }
  });

  byId('btn-scenario-calibrate-all')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (isConfigLockedByActiveRun() || uiState.routingSaving) return;
    const list = getSavedScenarioPresets();
    if (list.length === 0) return;
    const rc = getLiveRoutingContextForScenario();
    const res = calibrateScenarioPresetsList(list, rc);
    if (!res.changed) {
      showToast(tr('toastScenarioAllAlreadyCalibrated'));
      return;
    }
    let validatedList;
    try {
      validatedList = res.presets.map((p) => validateStrictScenarioPresetInput(p, { requireId: true }));
    } catch (err) {
      showToast(translateServerMessage(uiState.lang, err?.message || '') || err?.message || tr('actionFailed'));
      return;
    }
    const ok = await saveRoutingLocked(
      { routing: { scenarioPresets: validatedList } },
      'toastScenarioCalibratedAll',
      btn,
      { count: res.calibratedCount },
      { preserveView: true },
    );
    if (ok && uiState.scenarioPresetEditingId && uiState.scenarioPresetDraft && res.calibratedIds.includes(uiState.scenarioPresetEditingId)) {
      const updated = validatedList.find((p) => p.id === uiState.scenarioPresetEditingId);
      if (updated) {
        uiState.scenarioPresetDraft.routingOverride = normalizeRoutingOverride(updated.routingOverride);
        uiState.scenarioPresetDraft.compatibility = structuredClone(updated.compatibility);
        render({ preserveView: true });
      }
    }
  });

  panelRoot.querySelectorAll('[data-scenario-toggle]').forEach((chk) => {
    chk.addEventListener('change', async () => {
      const id = chk.dataset.scenarioToggle;
      const list = getSavedScenarioPresets();
      const target = list.find((p) => p.id === id);
      if (!target) return;
      const nextEnabled = Boolean(chk.checked);
      target.enabled = nextEnabled;
      const ok = await saveRoutingLocked({ routing: { scenarioPresets: list } }, 'toastScenarioSaved', chk, null, { preserveView: true });
      if (!ok && chk.isConnected) chk.checked = !nextEnabled;
    });
  });

  panelRoot.querySelectorAll('[data-scenario-calibrate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (isConfigLockedByActiveRun() || uiState.routingSaving) return;
      const id = btn.dataset.scenarioCalibrate;
      const list = getSavedScenarioPresets();
      const idx = list.findIndex((p) => p.id === id);
      if (idx < 0) return;
      const rc = getLiveRoutingContextForScenario();
      const result = calibrateScenarioPreset(list[idx], rc);
      if (!result.preset || !result.changed) {
        showToast(tr('toastScenarioAlreadyCalibrated', { name: list[idx].name || id }));
        return;
      }
      let validated;
      try {
        validated = validateStrictScenarioPresetInput(result.preset, { requireId: true });
      } catch (err) {
        showToast(translateServerMessage(uiState.lang, err?.message || '') || err?.message || tr('actionFailed'));
        return;
      }
      const nextList = [...list];
      nextList[idx] = validated;
      const ok = await saveRoutingLocked(
        { routing: { scenarioPresets: nextList } },
        'toastScenarioCalibrated',
        btn,
        { name: validated.name },
        { preserveView: true },
      );
      if (ok && uiState.scenarioPresetEditingId === id && uiState.scenarioPresetDraft) {
        uiState.scenarioPresetDraft.routingOverride = normalizeRoutingOverride(validated.routingOverride);
        uiState.scenarioPresetDraft.compatibility = structuredClone(validated.compatibility);
        render({ preserveView: true });
      }
    });
  });

  panelRoot.querySelectorAll('[data-scenario-export-one]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.scenarioExportOne;
      try {
        const payload = exportScenarioPresetsPayload(getSavedScenarioPresets(), { presetId: id });
        uiState.scenarioPresetExportText = JSON.stringify(payload, null, 2);
        uiState.scenarioPresetImportOpen = false;
        render({ preserveView: true });
      } catch (err) {
        showToast(err?.message || tr('actionFailed'));
      }
    });
  });

  panelRoot.querySelectorAll('[data-scenario-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isConfigLockedByActiveRun()) return;
      const id = btn.dataset.scenarioEdit;
      const preset = getSavedScenarioPresets().find((p) => p.id === id);
      if (!preset) return;
      openScenarioDraft(preset, id);
    });
  });

  panelRoot.querySelectorAll('[data-scenario-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (isConfigLockedByActiveRun()) return;
      const id = btn.dataset.scenarioDel;
      const next = getSavedScenarioPresets().filter((p) => p.id !== id);
      const ok = await saveRoutingLocked({ routing: { scenarioPresets: next } }, 'toastScenarioDeleted', btn, null, { preserveView: true });
      if (ok && uiState.scenarioPresetEditingId === id) {
        uiState.scenarioPresetEditingId = null;
        uiState.scenarioPresetDraft = null;
        render({ preserveView: true });
      }
    });
  });

  // Scenario draft editor bindings
  const draft = uiState.scenarioPresetDraft;
  if (draft) {
    byId('scn-name')?.addEventListener('input', (ev) => { draft.name = ev.currentTarget.value; });
    byId('scn-id')?.addEventListener('input', (ev) => { draft.id = ev.currentTarget.value; });
    byId('scn-match-mode')?.addEventListener('change', (ev) => {
      draft.matchMode = ev.currentTarget.value === 'keyword_only' ? 'keyword_only' : 'keyword_or_intent';
    });
    byId('scn-keywords')?.addEventListener('input', (ev) => { draft.keywordsText = ev.currentTarget.value; });
    byId('scn-when')?.addEventListener('input', (ev) => { draft.whenToUse = ev.currentTarget.value; });
    byId('scn-plan-mode')?.addEventListener('change', (ev) => {
      draft.routingOverride = normalizeRoutingOverride({ ...draft.routingOverride, planMode: ev.currentTarget.value });
    });
    byId('scn-impl-mode')?.addEventListener('change', (ev) => {
      draft.routingOverride = normalizeRoutingOverride({ ...draft.routingOverride, implementMode: ev.currentTarget.value });
    });
    byId('scn-requires-file-tools')?.addEventListener('change', (ev) => {
      draft.compatibility = { ...(draft.compatibility || {}), requiresPlanFileTools: Boolean(ev.currentTarget.checked) };
    });
    const syncScenarioStageUi = (k) => {
      const entry = draft.stagePrompts?.[k] || { enabled: false, text: '' };
      const panel = panelRoot.querySelector(`[data-scenario-stage-panel="${k}"]`);
      if (panel) panel.classList.toggle('is-active', Boolean(entry.enabled));
      const emptyEl = panelRoot.querySelector(`[data-scenario-stage-empty="${k}"]`);
      if (emptyEl) emptyEl.hidden = !(entry.enabled && String(entry.text || '').trim().length === 0);
      const countEl = panelRoot.querySelector(`[data-scenario-stage-count="${k}"]`);
      if (countEl) {
        const len = String(entry.text || '').length;
        countEl.textContent = `${len} / ${MAX_PROMPT_CHARS}`;
        countEl.classList.toggle('is-limit', len >= MAX_PROMPT_CHARS);
      }
      const clearBtn = panelRoot.querySelector(`[data-scenario-stage-clear="${k}"]`);
      if (clearBtn) clearBtn.disabled = isConfigLockedByActiveRun() || !entry.text;
    };
    panelRoot.querySelectorAll('[data-scenario-stage-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const k = chk.dataset.scenarioStageToggle;
        if (!STAGE_PROMPT_KEYS.includes(k)) return;
        draft.stagePrompts[k] = { ...(draft.stagePrompts[k] || { text: '' }), enabled: Boolean(chk.checked) };
        syncScenarioStageUi(k);
      });
    });
    panelRoot.querySelectorAll('[data-scenario-stage-text]').forEach((ta) => {
      ta.addEventListener('input', () => {
        const k = ta.dataset.scenarioStageText;
        if (!STAGE_PROMPT_KEYS.includes(k)) return;
        draft.stagePrompts[k] = { ...(draft.stagePrompts[k] || { enabled: false }), text: ta.value };
        syncScenarioStageUi(k);
      });
    });
    panelRoot.querySelectorAll('[data-scenario-stage-example]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.scenarioStageExample;
        if (!STAGE_PROMPT_KEYS.includes(k) || isConfigLockedByActiveRun()) return;
        const example = tr(EXAMPLE_KEYS[k]);
        draft.stagePrompts[k] = { ...(draft.stagePrompts[k] || { enabled: false }), text: example };
        const ta = panelRoot.querySelector(`[data-scenario-stage-text="${k}"]`);
        if (ta) {
          ta.value = example;
          ta.focus();
        }
        syncScenarioStageUi(k);
      });
    });
    panelRoot.querySelectorAll('[data-scenario-stage-clear]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.scenarioStageClear;
        if (!STAGE_PROMPT_KEYS.includes(k) || isConfigLockedByActiveRun()) return;
        draft.stagePrompts[k] = { ...(draft.stagePrompts[k] || { enabled: false }), text: '' };
        const ta = panelRoot.querySelector(`[data-scenario-stage-text="${k}"]`);
        if (ta) {
          ta.value = '';
          ta.focus();
        }
        syncScenarioStageUi(k);
      });
    });
    const prefKeyOf = (item) =>
      `${String(item?.providerId || '').trim().toLowerCase()}|${String(item?.model || '').trim().toLowerCase()}|${String(item?.tokenGroup || '').trim().toLowerCase()}`;
    panelRoot.querySelectorAll('[data-scenario-pref-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const stg = chk.dataset.scenarioPrefToggle;
        const field = stg === 'plan' ? 'preferredPlanModels' : 'preferredImplementModels';
        const entry = {
          providerId: chk.dataset.prefProvider || '',
          model: chk.dataset.prefModel || '',
          ...(chk.dataset.prefGroup ? { tokenGroup: chk.dataset.prefGroup } : {}),
        };
        const cur = Array.isArray(draft.routingOverride?.[field]) ? [...draft.routingOverride[field]] : [];
        const key = prefKeyOf(entry);
        const next = chk.checked
          ? cur.some((x) => prefKeyOf(x) === key)
            ? cur
            : [...cur, entry].slice(0, MAX_SCENARIO_PREFERRED_MODELS)
          : cur.filter((x) => prefKeyOf(x) !== key);
        draft.routingOverride = normalizeRoutingOverride({ ...draft.routingOverride, [field]: next });
      });
    });
    panelRoot.querySelectorAll('[data-scenario-pref-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const stg = btn.dataset.scenarioPrefRemove;
        const field = stg === 'plan' ? 'preferredPlanModels' : 'preferredImplementModels';
        const key = prefKeyOf({
          providerId: btn.dataset.prefProvider || '',
          model: btn.dataset.prefModel || '',
          tokenGroup: btn.dataset.prefGroup || '',
        });
        const cur = Array.isArray(draft.routingOverride?.[field]) ? draft.routingOverride[field] : [];
        draft.routingOverride = normalizeRoutingOverride({
          ...draft.routingOverride,
          [field]: cur.filter((x) => prefKeyOf(x) !== key),
        });
        render({ preserveView: true });
      });
    });
    byId('btn-scenario-copy-calibrate-ai')?.addEventListener('click', async () => {
      const id = uiState.scenarioPresetEditingId;
      if (!id || id === '__new__') return;
      const preset = getSavedScenarioPresets().find((p) => p.id === id);
      if (!preset) return;
      const rc = getLiveRoutingContextForScenario();
      const compat = evaluateScenarioPresetCompatibility(preset, rc);
      const tpl = buildScenarioPresetCalibrateAiTemplate(uiState.lang, preset, rc, compat);
      const ok = await copyTextToClipboard(tpl);
      showToast(ok ? tr('toastScenarioCalibrateCopied') : selectCopyShortcutToast());
    });
    byId('btn-scenario-cancel')?.addEventListener('click', () => {
      uiState.scenarioPresetEditingId = null;
      uiState.scenarioPresetDraft = null;
      render({ preserveView: true });
    });
    byId('btn-scenario-save')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const rc = getLiveRoutingContextForScenario();
      const activeModels = collectScenarioActiveModels(rc);
      const rawCandidate = {
        id: String(byId('scn-id')?.value ?? draft.id ?? '').trim(),
        name: String(byId('scn-name')?.value ?? draft.name ?? '').trim(),
        enabled: draft.enabled !== false,
        matchMode: draft.matchMode,
        keywords: String(byId('scn-keywords')?.value ?? draft.keywordsText ?? '')
          .split(/[,，\n]/u)
          .map((s) => s.trim())
          .filter(Boolean),
        whenToUse: String(byId('scn-when')?.value ?? draft.whenToUse ?? '').trim(),
        routingOverride: normalizeRoutingOverride(draft.routingOverride),
        stagePrompts: draft.stagePrompts,
        compatibility: {
          requiresPlanFileTools: Boolean(draft.compatibility?.requiresPlanFileTools),
          authoredModels: safeAuthoredModels(activeModels),
        },
      };
      let validated;
      try {
        validated = validateStrictScenarioPresetInput(rawCandidate, { requireId: false });
      } catch (err) {
        showToast(translateServerMessage(uiState.lang, err?.message || '') || err?.message || tr('actionFailed'));
        return;
      }
      const existingList = getSavedScenarioPresets();
      const editId = uiState.scenarioPresetEditingId;
      let nextList;
      if (editId && editId !== '__new__') {
        const idx = existingList.findIndex((p) => p.id === editId);
        if (idx >= 0) {
          nextList = [...existingList];
          nextList[idx] = validated;
        } else {
          nextList = [...existingList, validated];
        }
      } else {
        if (existingList.length >= MAX_SCENARIO_PRESETS) {
          showToast(tr('errScenarioMaxPresets'));
          return;
        }
        if (existingList.some((p) => p.id === validated.id)) {
          showToast(tr('errScenarioDuplicateId'));
          return;
        }
        nextList = [...existingList, validated];
      }
      const conflict = findScenarioPresetKeywordConflict(nextList);
      if (conflict) {
        showToast(formatScenarioKeywordConflictError(conflict));
        return;
      }
      const ok = await saveRoutingLocked({ routing: { scenarioPresets: nextList } }, 'toastScenarioSaved', btn, null, { preserveView: true });
      if (ok) {
        uiState.scenarioPresetEditingId = null;
        uiState.scenarioPresetDraft = null;
        render({ preserveView: true });
      }
    });
  }

  // Scenario preset drag & keyboard priority reorder
  panelRoot.querySelectorAll('[data-scenario-drag-idx]').forEach((handle) => {
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || uiState.dragging || uiState.routingSaving || isConfigLockedByActiveRun()) return;
      const fromIdx = Number(handle.dataset.scenarioDragIdx);
      const listEl = panelRoot.querySelector('[data-scenario-list="1"]');
      if (!listEl) return;
      const rowEls = [...listEl.querySelectorAll('[data-scenario-row]')];
      if (rowEls.length <= 1 || !Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= rowEls.length) return;
      ev.preventDefault();
      let captured = false;
      try {
        handle.setPointerCapture(ev.pointerId);
        captured = Boolean(handle.hasPointerCapture?.(ev.pointerId));
      } catch {
        // fallback to window
      }
      const moveTarget = captured ? handle : window;
      uiState.dragging = true;
      const sourceRow = rowEls[fromIdx];
      sourceRow?.classList.add('is-dragging');
      const rowRects = rowEls.map((r) => r.getBoundingClientRect());
      const ghost = createDragGhost(sourceRow, ev);
      let insertIdx = fromIdx;
      const clearMarkers = () => rowEls.forEach((r) => r.classList.remove('drop-before', 'drop-after'));
      const onMove = (moveEv) => {
        if (moveEv.pointerId !== ev.pointerId) return;
        clearMarkers();
        const ghostRect = ghost.update(moveEv.clientX, moveEv.clientY);
        const res = computeVerticalDropIndex(rowRects, fromIdx, ghostRect.top, ghostRect.height);
        insertIdx = res.insertIdx;
        if (res.indicatorIdx >= 0 && rowEls[res.indicatorIdx]) {
          rowEls[res.indicatorIdx].classList.add(res.indicatorSide === 'after' ? 'drop-after' : 'drop-before');
        }
      };
      let cleaned = false;
      const cleanup = ({ flush = true } = {}) => {
        if (cleaned) return;
        cleaned = true;
        clearActivePointerDragCleanup(abortDrag);
        uiState.dragging = false;
        clearMarkers();
        ghost.destroy();
        sourceRow?.classList.remove('is-dragging');
        moveTarget.removeEventListener('pointermove', onMove);
        moveTarget.removeEventListener('pointerup', onUp);
        moveTarget.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onEscape);
        if (captured) handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (captured && handle.hasPointerCapture?.(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        if (flush) flushDeferredDragUpdates();
      };
      const abortDrag = () => cleanup({ flush: false });
      setActivePointerDragCleanup(abortDrag);
      const onCancel = (cancelEv) => {
        if (cancelEv?.pointerId !== undefined && cancelEv.pointerId !== ev.pointerId) return;
        cleanup();
      };
      const onEscape = (keyEv) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          cleanup();
        }
      };
      const onUp = async (upEv) => {
        if (upEv?.pointerId !== undefined && upEv.pointerId !== ev.pointerId) return;
        const didMove = insertIdx !== fromIdx && insertIdx >= 0 && insertIdx < rowEls.length;
        if (didMove) {
          uiState.pendingToolResult = null;
          uiState.pendingRenderAfterDrag = false;
        }
        cleanup({ flush: !didMove });
        if (!didMove) return;
        const nextList = getSavedScenarioPresets();
        if (fromIdx >= nextList.length || insertIdx >= nextList.length) return;
        const [moved] = nextList.splice(fromIdx, 1);
        nextList.splice(insertIdx, 0, moved);
        await saveRoutingLocked({ routing: { scenarioPresets: nextList } }, 'toastPrioritySaved', null, null, { preserveView: true });
      };
      moveTarget.addEventListener('pointermove', onMove);
      moveTarget.addEventListener('pointerup', onUp);
      moveTarget.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onEscape);
      if (captured) handle.addEventListener('lostpointercapture', onCancel);
    });
    handle.addEventListener('keydown', async (ev) => {
      if (uiState.routingSaving || isConfigLockedByActiveRun() || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
      const idx = Number(handle.dataset.scenarioDragIdx);
      const nextList = getSavedScenarioPresets();
      if (!Number.isInteger(idx) || idx < 0 || idx >= nextList.length) return;
      const target = ev.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (target < 0 || target >= nextList.length) return;
      ev.preventDefault();
      [nextList[idx], nextList[target]] = [nextList[target], nextList[idx]];
      const ok = await saveRoutingLocked({ routing: { scenarioPresets: nextList } }, 'toastPrioritySaved', null, null, { preserveView: true });
      if (ok) {
        panelRoot.querySelector(`[data-scenario-drag-idx="${target}"]`)?.focus();
      }
    });
  });

  routingExt?.bindEvents?.(extCtx, { saveRoutingLocked });
  }

  return { renderQuotasTab, renderRoutingTab, bindQuotasTabEvents, bindRoutingTabEvents };
}
