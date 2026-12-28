/**
 * dsh-dcp, browser half (serves both Web and Desktop via dsh-client-modules).
 *
 * Registers the configuration UI on both the Plugin Detail Settings tab and
 * the left sidebar navigation entry:
 * - `plugins.bundle.config` keyed `@aiwayds/dsh-dcp` (embedded view without
 *   a duplicate title header or standalone scroll container)
 * - `main` keyed `dsh-dcp` (standalone panel opened from the sidebar entry)
 * - `sidebar.panellist` id `dsh-dcp` (navigation row, reactively mounted when
 *   `showInSidebar !== false`)
 *
 * The page is split into three tabs (status / compaction strategy / protection &
 * advanced) with a shared sticky save bar. All editable keys are `.volatile()` on
 * the host `DcpEngine.Config`, so saving submits a single revision-fenced
 * `form.mutate(ops, revision)` and takes effect immediately without remounting
 * the engine or restarting dsh.
 *
 * Plain lazy-CJS module-loader artifact: no build step required.
 */
window.__ModuleLoader__.load({
  id: '@aiwayds/dsh-dcp',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PACKAGE_NAME = '@aiwayds/dsh-dcp'
    const ENTRY_ID = 'dsh-dcp'
    const PANEL_ID = 'dsh-dcp'
    const NS = 'dshDcp'
    const STATS_RPC_METHOD = 'dsh-dcp/stats'
    const STYLE_ATTR = 'data-plugin'
    const STATS_RPC_TIMEOUT_MS = 10000
    const FORM_LOAD_TIMEOUT_MS = 3000

    const DEFAULT_PROTECTED_TOOLS = ['write', 'edit', 'apply_patch']
    const TAB_KEYS = ['status', 'strategy', 'protect']

    const DEFAULTS = Object.freeze({
      thresholdRatio: 0.9,
      headroomTokens: 32768,
      retainRatio: 0.16,
      retainTokens: undefined,
      maxOverflowRetries: 1,
      dedup: true,
      purgeErrors: true,
      pruneBeforeCompact: true,
      purgeErrorTurns: 4,
      maxItems: 10,
      maxItemChars: 200,
      maxSummaryTokens: 2048,
      language: 'en',
      uiLanguage: 'auto',
      tokenEstimate: 'cjk',
      protectedTools: DEFAULT_PROTECTED_TOOLS,
      protectedFilePatterns: [],
      roundInterval: 50,
      notice: false,
      onModelSwitch: 'notice',
      modelSwitchMinTokens: 32768,
      mode: 'auto',
      showInSidebar: true,
    })

    const PRESETS = Object.freeze({
      recommended: Object.freeze({
        thresholdRatio: 0.7,
        retainRatio: 0.16,
        roundInterval: 50,
        pruneBeforeCompact: true,
        dedup: true,
        purgeErrors: true,
        purgeErrorTurns: 4,
        maxItems: 10,
        maxItemChars: 200,
        maxSummaryTokens: 2048,
        onModelSwitch: 'notice',
        modelSwitchMinTokens: 32768,
        notice: false,
        mode: 'auto',
      }),
      aggressive: Object.freeze({
        thresholdRatio: 0.55,
        retainRatio: 0.1,
        roundInterval: 25,
        pruneBeforeCompact: true,
        dedup: true,
        purgeErrors: true,
        purgeErrorTurns: 2,
        maxItems: 6,
        maxItemChars: 140,
        maxSummaryTokens: 1024,
        onModelSwitch: 'auto',
        modelSwitchMinTokens: 16384,
        notice: false,
        mode: 'auto',
      }),
      conservative: Object.freeze({
        thresholdRatio: 0.85,
        retainRatio: 0.25,
        roundInterval: 0,
        pruneBeforeCompact: true,
        dedup: true,
        purgeErrors: true,
        purgeErrorTurns: 8,
        maxItems: 16,
        maxItemChars: 300,
        maxSummaryTokens: 3072,
        onModelSwitch: 'notice',
        modelSwitchMinTokens: 65536,
        notice: true,
        mode: 'auto',
      }),
    })

    const ARRAY_KEYS = new Set(['protectedTools', 'protectedFilePatterns'])
    const BOOLEAN_KEYS = new Set(['dedup', 'purgeErrors', 'pruneBeforeCompact', 'notice', 'showInSidebar'])
    const ENUM_KEYS = new Set(['language', 'uiLanguage', 'tokenEstimate', 'onModelSwitch', 'mode'])
    const NUMBER_KEYS = [
      'thresholdRatio',
      'headroomTokens',
      'retainRatio',
      'retainTokens',
      'maxOverflowRetries',
      'purgeErrorTurns',
      'maxItems',
      'maxItemChars',
      'maxSummaryTokens',
      'roundInterval',
      'modelSwitchMinTokens',
    ]

    const dictionaries = {
      zh: {
        panelLabel: 'DCP 压缩',
        panelTitle: 'dsh-dcp 上下文压缩',
        panelDesc: '零 LLM 确定性压缩与表面剪枝；保存后立即生效，无需重启。',
        showInSidebar: '显示在左侧导航栏',
        showInSidebarHint: '控制是否在左侧栏显示「DCP 压缩」入口；关闭后仍可在插件详情的「设置」页调整。',
        statsTitle: '运行统计',
        statsRefresh: '刷新',
        statsRefreshing: '刷新中…',
        statsUnavailable: '当前环境未连接实时统计接口（配置仍可正常保存）。',
        statsCompactions: '压缩次数',
        statsShadowed: '已压历史 Tokens',
        statsPruned: '已剪枝工具 / Tokens',
        statsSessions: '活跃会话明细',
        statsLastAt: '上次操作',
        statsNever: '暂无记录',
        presetsTitle: '快捷预设',
        presetRecommended: '推荐默认',
        presetRecommendedHint: '阈值 70% · 50 轮 · 开启剪枝',
        presetAggressive: '激进省流',
        presetAggressiveHint: '阈值 55% · 25 轮 · 切模型自动压',
        presetConservative: '保守保留',
        presetConservativeHint: '阈值 85% · 关闭轮数 · 更多细节',
        sectionTriggers: '触发策略',
        sectionTriggersDesc: '控制压力触发、保留尾巴、轮数触发以及切换模型时的行为。',
        mode: '自动压缩模式 (mode)',
        modeHint: 'manual 关闭全部自动触发，只保留手动 /dcp compact；/compact 不受影响。',
        modeAuto: '自动 (auto)',
        modeManual: '手动 (manual)',
        modeManualNotice: '当前为手动模式（manual）：压力触发、轮数触发与模型切换自动触发已暂停，仅响应手动 /dcp compact；下方保留尾巴参数仍对手动压缩生效。',
        coexistTitle: '运行与共存状态',
        coexistAutoLabel: '自动压缩',
        coexistAutoBadgeOn: '自动压缩：开',
        coexistAutoBadgePaused: '自动压缩：暂停',
        coexistAutoBadgeOff: '自动压缩：关',
        coexistAutoOn: '自动压缩：开',
        coexistAutoPausedEngine: '自动压缩：暂停（另一个压缩引擎在运行）',
        coexistAutoPausedUnreadable: '自动压缩：暂停（读不到其他压缩引擎的状态）',
        coexistAutoOff: '自动压缩：关',
        coexistAutoOffManual: '自动压缩：关（手动模式，仅响应 /dcp compact）',
        coexistAutoOffConfig: '自动压缩：关（配置 auto 已关闭）',
        coexistGoStrategy: '前往触发策略',
        coexistCompactLabel: '/compact 归属',
        coexistCompactOfficial: '官方引擎（compaction-basic）',
        coexistCompactOwnerMine: 'dsh-dcp',
        coexistCompactOwnerOther: '其他压缩引擎',
        coexistCompactOwnerNone: '不可用（根作用域没有压缩引擎）',
        coexistUnknown: '未知',
        coexistOfficialAutoLabel: '官方引擎自动压缩',
        coexistOfficialAutoOn: '开启',
        coexistOfficialAutoOff: '关闭',
        coexistOfficialAutoAbsent: '未加载',
        coexistMountLabel: '挂载方式',
        coexistMountIsolated: '隔离挂载（与官方引擎共存）',
        coexistMountReplacement: '替换挂载（接管官方槽位）',
        coexistMountRoot: '根作用域挂载',
        coexistCompactMine: '/compact：dsh-dcp',
        coexistCompactOther: '/compact：其他压缩引擎',
        coexistCompactNone: '/compact：不可用（根作用域没有压缩引擎）',
        thresholdRatio: '压力触发阈值 (thresholdRatio)',
        thresholdRatioHint: '上下文占用达到此比例时触发压缩（0.05 – 1.0）。中文场景推荐 0.7。',
        headroomTokens: '压力预算余量 (headroomTokens)',
        headroomTokensHint: '额外扣除的安全余量（非负整数）。小窗口模型可适当下调。',
        retainRatio: '保留尾巴比例 (retainRatio)',
        retainRatioHint: '压缩时保留最近上下文的比例（0 – 0.95），必须小于 thresholdRatio。',
        retainTokens: '固定保留 Tokens (retainTokens)',
        retainTokensHint: '留空则使用 retainRatio；填写非负整数后按固定 token 数保留尾巴。',
        retainTokensPlaceholder: '未设置（跟随 retainRatio）',
        roundInterval: '轮数触发间隔 (roundInterval)',
        roundIntervalHint: '每 N 条 assistant 消息在空闲点自动压缩；设为 0 关闭。',
        onModelSwitch: '模型切换策略 (onModelSwitch)',
        onModelSwitchHint: '切换 provider/model 时：提醒执行压缩、自动压缩，或保持静默。',
        switchNotice: '仅提醒',
        switchAuto: '自动压缩',
        switchOff: '关闭',
        modelSwitchMinTokens: '切换触发下限 (modelSwitchMinTokens)',
        modelSwitchMinTokensHint: '上下文低于此 token 数时忽略切换；设为 0 关闭此门控。',
        sectionPruning: '剪枝与摘要',
        sectionPruningDesc: '零 LLM 去重和陈旧报错清理；先剪枝再压缩，常常能直接免掉整段摘要。',
        pruneBeforeCompact: '压缩前先剪枝 (pruneBeforeCompact)',
        pruneBeforeCompactHint: '触发压力或溢出时先就地剪掉重复/陈旧报错输出；降到阈值以下即跳过摘要。',
        dedup: '重复调用去重 (dedup)',
        dedupHint: '相同工具与规范化参数的旧输出会被标记/剪枝，只保留最近一次完整结果。',
        purgeErrors: '陈旧报错折叠 (purgeErrors)',
        purgeErrorsHint: '保留关键报错行，折叠过长或过旧的工具错误输出。',
        purgeErrorTurns: '报错保留轮数 (purgeErrorTurns)',
        purgeErrorTurnsHint: '报错至少经过 N 个 assistant 轮次后才会被剪枝（0 表示立即允许）。',
        language: '摘要语言 (language)',
        languageHint: 'zh 额外启用中文报错关键词和“待办：”识别。',
        langZh: '中文 (zh)',
        langEn: 'English (en)',
        tokenEstimate: 'Token 计价模式 (tokenEstimate)',
        tokenEstimateHint: 'cjk 按中/日/韩 ~2 字符/token 估算；ascii 与宿主 4 字符/token 一致。',
        estimateCjk: 'CJK 真实密度',
        estimateAscii: 'ASCII (4字/token)',
        notice: '写入压缩通知行 (notice)',
        noticeHint: '每次压缩或剪枝后在会话里追加一行折叠通知（每次约占 15–25 tokens）。',
        sectionDensity: '密度与保护规则',
        sectionDensityDesc: '限制检查点体积，保护关键写工具或重要文件不被去重/剪枝。',
        maxItems: '每节最大条目数 (maxItems)',
        maxItemsHint: '正整数，默认 10。',
        maxItemChars: '单条字符上限 (maxItemChars)',
        maxItemCharsHint: '正整数，默认 200。',
        maxSummaryTokens: '摘要 Token 预算 (maxSummaryTokens)',
        maxSummaryTokensHint: '正整数，默认 2048。',
        protectedTools: '受保护工具 (protectedTools)',
        protectedToolsHint: '支持精确名、子串或 glob（如 mcp__*）。留空表示不保护任何工具。',
        protectedToolsPlaceholder: '输入工具名或 glob 后回车，如 mcp__*',
        protectedFilePatterns: '受保护文件模式 (protectedFilePatterns)',
        protectedFilePatternsHint: '命中的文件跳过剪枝，并在检查点文件列表中置顶（如 **/AGENTS.md、*.env）。',
        protectedFilePlaceholder: '输入 glob 后回车，如 **/AGENTS.md',
        addTag: '添加',
        restoreDefaultTools: '恢复默认工具',
        emptyTags: '（当前为空）',
        removeTag: '移除 {tag}',
        sectionAdvanced: '高级重试',
        sectionAdvancedDesc: '继承自 compaction-basic 的溢出恢复重试参数。',
        maxOverflowRetries: '溢出恢复重试次数 (maxOverflowRetries)',
        save: '保存配置',
        saving: '保存中…',
        discard: '放弃修改',
        resetDefaults: '恢复默认',
        saved: '已保存，立即生效，无需重启。',
        saveFailed: '保存失败，请检查配置权限或稍后重试。',
        readOnly: '当前配置为只读，无法从界面修改。',
        unavailable: '当前 Host 未提供 dsh-dcp 的可编辑配置表单。',
        dirtyHint: '有 {count} 项未保存更改',
        cleanHint: '配置已同步，改动保存后立即生效。',
        errRatioThreshold: 'thresholdRatio 必须在 (0.05, 1] 或 [0.05, 1] 范围内。',
        errRatioRetain: 'retainRatio 必须在 [0, 0.95] 范围内。',
        errRetainGteThreshold: 'retainRatio ({retain}) 必须严格小于 thresholdRatio ({threshold})。',
        errNonNegInt: '请输入 0 或正整数。',
        errPosInt: '请输入大于 0 的整数。',
        errFixValidation: '请先修正上方标红的配置项。',
        tabStatus: '状态',
        tabStrategy: '压缩策略',
        tabProtect: '保护与高级',
        statsLoading: '读取中…',
        statsLoadFailed: '读取运行状态失败：{msg}',
        statsStaleNotice: '刷新失败，当前显示的是上次成功读取的数据。',
        statsLoadFailedHint: '请检查连接后重试。',
        statsUnknownError: '未知错误',
        statsRetry: '重试',
        statsReload: '重新读取',
        statsEmptyTitle: '暂无状态数据',
        statsEmptyDesc: '暂时没有可显示的运行状态，可重新读取或检查连接。',
        statsSessionsEmpty: '暂无活跃会话',
        statsSessionsOverflow: '另有 {count} 个会话未显示',
        formLoading: '正在读取配置…',
        toggleOn: '开',
        toggleOff: '关',
        uiLanguage: '界面语言 (uiLanguage)',
        uiLanguageHint: '插件界面文字使用的语言。不影响摘要和通知的输出语言。',
        uiLanguageAuto: '跟随 dsh',
        langRu: 'Русский (ru)',
        errUiLanguage: '界面语言取值无效，请选择 auto、zh、en 或 ru。',
      },
      en: {
        panelLabel: 'DCP',
        panelTitle: 'dsh-dcp Context Pruning',
        panelDesc: 'Deterministic zero-LLM compaction & surface pruning; saved edits apply immediately without restart.',
        showInSidebar: 'Show in left sidebar',
        showInSidebarHint: 'Show the "DCP" entry in the left sidebar. You can still configure dsh-dcp from the plugin detail Settings tab when hidden.',
        statsTitle: 'Live stats',
        statsRefresh: 'Refresh',
        statsRefreshing: 'Refreshing…',
        statsUnavailable: 'Live stats RPC is unavailable in this environment (settings can still be saved).',
        statsCompactions: 'Compactions',
        statsShadowed: 'Shadowed tokens',
        statsPruned: 'Pruned tools / tokens',
        statsSessions: 'Active sessions',
        statsLastAt: 'Last activity',
        statsNever: 'No activity yet',
        presetsTitle: 'Quick presets',
        presetRecommended: 'Recommended',
        presetRecommendedHint: '70% threshold · 50 rounds · pre-prune on',
        presetAggressive: 'Aggressive savings',
        presetAggressiveHint: '55% threshold · 25 rounds · auto on switch',
        presetConservative: 'Conservative',
        presetConservativeHint: '85% threshold · no round trigger · richer detail',
        sectionTriggers: 'Triggers',
        sectionTriggersDesc: 'Control pressure threshold, retained tail, round interval, and model-switch behavior.',
        mode: 'Automatic compaction mode (mode)',
        modeHint: 'manual turns off every automatic trigger and keeps manual /dcp compact; /compact is unaffected.',
        modeAuto: 'Auto (auto)',
        modeManual: 'Manual (manual)',
        modeManualNotice: 'Manual mode is active: pressure, round-interval, and model-switch automatic triggers are paused (only manual /dcp compact runs). Retained-tail settings below still apply to manual compaction.',
        coexistTitle: 'Runtime & Coexistence',
        coexistAutoLabel: 'Auto compaction',
        coexistAutoBadgeOn: 'Auto: On',
        coexistAutoBadgePaused: 'Auto: Paused',
        coexistAutoBadgeOff: 'Auto: Off',
        coexistAutoOn: 'auto: on',
        coexistAutoPausedEngine: 'auto: paused (another compaction engine is active)',
        coexistAutoPausedUnreadable: 'auto: paused (other compaction providers are unreadable)',
        coexistAutoOff: 'auto: off',
        coexistAutoOffManual: 'auto: off (manual mode; /dcp compact only)',
        coexistAutoOffConfig: 'auto: off (auto config is disabled)',
        coexistGoStrategy: 'Adjust in Strategy',
        coexistCompactLabel: '/compact handler',
        coexistCompactOfficial: 'Official engine (compaction-basic)',
        coexistCompactOwnerMine: 'dsh-dcp',
        coexistCompactOwnerOther: 'Another compaction engine',
        coexistCompactOwnerNone: 'Unavailable (no compaction engine at the root scope)',
        coexistUnknown: 'Unknown',
        coexistOfficialAutoLabel: 'Official auto compaction',
        coexistOfficialAutoOn: 'Enabled',
        coexistOfficialAutoOff: 'Disabled',
        coexistOfficialAutoAbsent: 'Not loaded',
        coexistMountLabel: 'Mount mode',
        coexistMountIsolated: 'Isolated (coexists with official engine)',
        coexistMountReplacement: 'Replacement (replaces official slot)',
        coexistMountRoot: 'Root scope',
        coexistCompactMine: '/compact: dsh-dcp',
        coexistCompactOther: '/compact: another compaction engine',
        coexistCompactNone: '/compact: unavailable (no compaction engine at the root scope)',
        thresholdRatio: 'Pressure threshold (thresholdRatio)',
        thresholdRatioHint: 'Fraction of context window that triggers compaction (0.05 – 1.0). 0.7 works well for CJK.',
        headroomTokens: 'Pressure headroom (headroomTokens)',
        headroomTokensHint: 'Extra safety margin subtracted from the window (non-negative integer). Lower for small windows.',
        retainRatio: 'Retained tail ratio (retainRatio)',
        retainRatioHint: 'Fraction of history kept verbatim (0 – 0.95). Must stay below thresholdRatio.',
        retainTokens: 'Fixed retained tokens (retainTokens)',
        retainTokensHint: 'Leave blank to use retainRatio; set a non-negative integer to keep a fixed token tail.',
        retainTokensPlaceholder: 'Unset (uses retainRatio)',
        roundInterval: 'Round trigger interval (roundInterval)',
        roundIntervalHint: 'Auto-compact every N assistant messages at the next idle boundary; 0 disables.',
        onModelSwitch: 'Model switch behavior (onModelSwitch)',
        onModelSwitchHint: 'When provider/model changes: show a notice, auto-compact, or stay silent.',
        switchNotice: 'Notice',
        switchAuto: 'Auto-compact',
        switchOff: 'Off',
        modelSwitchMinTokens: 'Switch size gate (modelSwitchMinTokens)',
        modelSwitchMinTokensHint: 'Ignore switches below this token count; 0 disables the gate.',
        sectionPruning: 'Pruning & Summarizer',
        sectionPruningDesc: 'Zero-LLM deduplication and stale-error cleanup; pruning first often skips full summarization.',
        pruneBeforeCompact: 'Prune before compact (pruneBeforeCompact)',
        pruneBeforeCompactHint: 'Prune duplicate and stale error outputs first on pressure/overflow; skip summarizing if pressure drops.',
        dedup: 'Deduplicate tool calls (dedup)',
        dedupHint: 'Older identical tool calls (canonical JSON signature) are pruned/folded, keeping only the latest result.',
        purgeErrors: 'Purge stale errors (purgeErrors)',
        purgeErrorsHint: 'Keep the key error line while collapsing verbose old error bodies.',
        purgeErrorTurns: 'Error grace turns (purgeErrorTurns)',
        purgeErrorTurnsHint: 'Wait at least N assistant turns before pruning an error output (0 prunes immediately).',
        language: 'Summary language (language)',
        languageHint: 'zh also enables Chinese error keywords and "待办：" todo detection.',
        langZh: '中文 (zh)',
        langEn: 'English (en)',
        tokenEstimate: 'Token estimator (tokenEstimate)',
        tokenEstimateHint: 'cjk prices CJK chars at ~2 chars/token; ascii matches the host 4 chars/token heuristic.',
        estimateCjk: 'CJK-aware',
        estimateAscii: 'ASCII (4 chars/tok)',
        notice: 'Append notice rows (notice)',
        noticeHint: 'Append a collapsed transcript row after each compaction/prune (~15–25 tokens each).',
        sectionDensity: 'Density & Protection',
        sectionDensityDesc: 'Cap checkpoint size and shield mutating tools or critical files from dedup/pruning.',
        maxItems: 'Max items per section (maxItems)',
        maxItemsHint: 'Positive integer (default 10).',
        maxItemChars: 'Max chars per item (maxItemChars)',
        maxItemCharsHint: 'Positive integer (default 200).',
        maxSummaryTokens: 'Summary token budget (maxSummaryTokens)',
        maxSummaryTokensHint: 'Positive integer (default 2048).',
        protectedTools: 'Protected tools (protectedTools)',
        protectedToolsHint: 'Exact names, substrings, or globs (e.g. mcp__*). Empty list protects nothing.',
        protectedToolsPlaceholder: 'Add tool name or glob (e.g. mcp__*) and press Enter',
        protectedFilePatterns: 'Protected file patterns (protectedFilePatterns)',
        protectedFilePatternsHint: 'Matched files skip pruning and sort first in checkpoints (e.g. **/AGENTS.md, *.env).',
        protectedFilePlaceholder: 'Add glob pattern (e.g. **/AGENTS.md) and press Enter',
        addTag: 'Add',
        restoreDefaultTools: 'Restore defaults',
        emptyTags: '(none)',
        removeTag: 'Remove {tag}',
        sectionAdvanced: 'Advanced Retries',
        sectionAdvancedDesc: 'Overflow retry limit inherited from compaction-basic.',
        maxOverflowRetries: 'Overflow retries (maxOverflowRetries)',
        save: 'Save changes',
        saving: 'Saving…',
        discard: 'Discard',
        resetDefaults: 'Reset defaults',
        saved: 'Saved — active immediately without restart.',
        saveFailed: 'Save failed. Check write permissions or try again.',
        readOnly: 'Configuration is read-only in this host.',
        unavailable: 'No editable dsh-dcp configuration form is served by this host.',
        dirtyHint: '{count} unsaved change(s)',
        cleanHint: 'All changes synced. Edits apply immediately on save.',
        errRatioThreshold: 'thresholdRatio must be between 0.05 and 1.',
        errRatioRetain: 'retainRatio must be between 0 and 0.95.',
        errRetainGteThreshold: 'retainRatio ({retain}) must be strictly less than thresholdRatio ({threshold}).',
        errNonNegInt: 'Must be 0 or a positive integer.',
        errPosInt: 'Must be a positive integer.',
        errFixValidation: 'Fix the highlighted validation errors before saving.',
        tabStatus: 'Status',
        tabStrategy: 'Compaction strategy',
        tabProtect: 'Protection & advanced',
        statsLoading: 'Reading…',
        statsLoadFailed: 'Failed to read runtime status: {msg}',
        statsStaleNotice: 'Refresh failed. Showing data from the last successful fetch.',
        statsLoadFailedHint: 'Check the connection and try again.',
        statsUnknownError: 'Unknown error',
        statsRetry: 'Retry',
        statsReload: 'Reload',
        statsEmptyTitle: 'No status data yet',
        statsEmptyDesc: 'No runtime status to show yet. Try reading again or check your connection.',
        statsSessionsEmpty: 'No active sessions',
        statsSessionsOverflow: '{count} more sessions not shown',
        formLoading: 'Loading configuration…',
        toggleOn: 'On',
        toggleOff: 'Off',
        uiLanguage: 'Interface language (uiLanguage)',
        uiLanguageHint: "Language of this plugin's interface text. Does not affect the output language of summaries and notices.",
        uiLanguageAuto: 'Auto (follow dsh)',
        langRu: 'Русский (ru)',
        errUiLanguage: 'Invalid interface language. Choose auto, zh, en, or ru.',
      },
      ru: {
        panelLabel: 'DCP-сжатие',
        panelTitle: 'Сжатие контекста dsh-dcp',
        panelDesc: 'Детерминированное сжатие без вызова LLM и очистка лишних данных; сохранённые изменения действуют сразу, без перезапуска.',
        showInSidebar: 'Показывать в левой панели',
        showInSidebarHint: 'Показывать пункт «DCP-сжатие» в левой панели. Если скрыть, dsh-dcp по-прежнему можно настроить на вкладке «Настройки» в карточке плагина.',
        statsTitle: 'Статистика',
        statsRefresh: 'Обновить',
        statsRefreshing: 'Обновление…',
        statsUnavailable: 'В этом окружении интерфейс статистики недоступен (настройки всё равно можно сохранять).',
        statsCompactions: 'Сжатий',
        statsShadowed: 'Сжато токенов истории',
        statsPruned: 'Очищено инструментов / токенов',
        statsSessions: 'Активные сеансы',
        statsLastAt: 'Последнее действие',
        statsNever: 'Пока нет записей',
        presetsTitle: 'Быстрые пресеты',
        presetRecommended: 'Рекомендуемый',
        presetRecommendedHint: 'Порог 70% · 50 раундов · очистка включена',
        presetAggressive: 'Агрессивная экономия',
        presetAggressiveHint: 'Порог 55% · 25 раундов · авто при смене модели',
        presetConservative: 'Осторожный',
        presetConservativeHint: 'Порог 85% · без сжатия по раундам · больше деталей',
        sectionTriggers: 'Срабатывания',
        sectionTriggersDesc: 'Порог заполнения, сохраняемый хвост, интервал в раундах и поведение при смене модели.',
        mode: 'Режим автосжатия (mode)',
        modeHint: 'manual отключает все автоматические срабатывания и оставляет только ручную команду /dcp compact; /compact не затрагивается.',
        modeAuto: 'Авто (auto)',
        modeManual: 'Ручной (manual)',
        modeManualNotice: 'Включён ручной режим (manual): срабатывания по порогу, по числу раундов и при смене модели приостановлены — выполняется только ручная команда /dcp compact. Настройки сохраняемого хвоста ниже по-прежнему действуют при ручном сжатии.',
        coexistTitle: 'Работа и сосуществование',
        coexistAutoLabel: 'Автосжатие',
        coexistAutoBadgeOn: 'Авто: вкл.',
        coexistAutoBadgePaused: 'Автосжатие: пауза',
        coexistAutoBadgeOff: 'Авто: выкл.',
        coexistAutoOn: 'авто: вкл.',
        coexistAutoPausedEngine: 'автосжатие: пауза (работает другой механизм сжатия)',
        coexistAutoPausedUnreadable: 'автосжатие: пауза (состояние другого механизма сжатия недоступно)',
        coexistAutoOff: 'авто: выкл.',
        coexistAutoOffManual: 'автосжатие: выкл. (ручной режим, только /dcp compact)',
        coexistAutoOffConfig: 'автосжатие: выкл. (автосжатие отключено в настройках)',
        coexistGoStrategy: 'Перейти к правилам срабатывания',
        coexistCompactLabel: 'Обработчик /compact',
        coexistCompactOfficial: 'Штатный механизм (compaction-basic)',
        coexistCompactOwnerMine: 'dsh-dcp',
        coexistCompactOwnerOther: 'Другой механизм сжатия',
        coexistCompactOwnerNone: 'Недоступно (в корневой области нет механизма сжатия)',
        coexistUnknown: 'Неизвестно',
        coexistOfficialAutoLabel: 'Автосжатие штатного механизма',
        coexistOfficialAutoOn: 'Включено',
        coexistOfficialAutoOff: 'Выключено',
        coexistOfficialAutoAbsent: 'Не загружено',
        coexistMountLabel: 'Способ подключения',
        coexistMountIsolated: 'Изолированно (работает вместе со штатным механизмом)',
        coexistMountReplacement: 'С заменой (занимает штатный слот)',
        coexistMountRoot: 'В корневой области',
        coexistCompactMine: '/compact: dsh-dcp',
        coexistCompactOther: '/compact: другой механизм сжатия',
        coexistCompactNone: '/compact: недоступно (в корневой области нет механизма сжатия)',
        thresholdRatio: 'Порог заполнения (thresholdRatio)',
        thresholdRatioHint: 'Доля окна контекста, при которой запускается сжатие (0.05 – 1.0). Для текста на CJK хорошо подходит 0.7.',
        headroomTokens: 'Запас до порога (headroomTokens)',
        headroomTokensHint: 'Дополнительный запас, вычитаемый из размера окна (целое неотрицательное число). Для небольших окон его можно уменьшить.',
        retainRatio: 'Доля сохраняемого хвоста (retainRatio)',
        retainRatioHint: 'Доля последних сообщений, сохраняемых без изменений (0 – 0.95). Должна быть меньше thresholdRatio.',
        retainTokens: 'Фиксированный хвост в токенах (retainTokens)',
        retainTokensHint: 'Оставьте пустым, чтобы использовать retainRatio; целое неотрицательное число задаёт фиксированное число токенов в хвосте.',
        retainTokensPlaceholder: 'Не задано (используется retainRatio)',
        roundInterval: 'Интервал сжатия по раундам (roundInterval)',
        roundIntervalHint: 'Автоматически сжимать каждые N сообщений ассистента на следующей паузе; 0 отключает.',
        onModelSwitch: 'Поведение при смене модели (onModelSwitch)',
        onModelSwitchHint: 'При смене provider/model: показать напоминание, выполнить автосжатие или ничего не делать.',
        switchNotice: 'Напомнить',
        switchAuto: 'Автосжатие',
        switchOff: 'Выкл.',
        modelSwitchMinTokens: 'Минимум токенов для смены модели (modelSwitchMinTokens)',
        modelSwitchMinTokensHint: 'Не учитывать смену модели, если контекст меньше этого числа токенов; 0 отключает проверку.',
        sectionPruning: 'Очистка и сводка',
        sectionPruningDesc: 'Дедупликация без вызова LLM и удаление устаревших ошибок; очистка перед сжатием часто позволяет обойтись без полной сводки.',
        pruneBeforeCompact: 'Сначала очистка, затем сжатие (pruneBeforeCompact)',
        pruneBeforeCompactHint: 'При заполнении или переполнении сначала очистить повторяющиеся и устаревшие результаты с ошибками; если нагрузка упала ниже порога, сводка не нужна.',
        dedup: 'Дедупликация вызовов инструментов (dedup)',
        dedupHint: 'Старые одинаковые вызовы инструментов (по канонической подписи JSON) очищаются или объединяются, остаётся только последний результат.',
        purgeErrors: 'Очищать устаревшие ошибки (purgeErrors)',
        purgeErrorsHint: 'Сохранять ключевую строку ошибки, укорачивая длинные устаревшие описания ошибок инструментов.',
        purgeErrorTurns: 'Сколько раундов хранить ошибки (purgeErrorTurns)',
        purgeErrorTurnsHint: 'Не очищать вывод с ошибкой раньше чем через N раундов ассистента (0 — сразу).',
        language: 'Язык сводок (language)',
        languageHint: 'zh дополнительно включает китайские ключевые слова ошибок и распознавание списков «待办：».',
        langZh: '中文 (zh)',
        langEn: 'English (en)',
        tokenEstimate: 'Оценка токенов (tokenEstimate)',
        tokenEstimateHint: 'cjk оценивает китайские, японские и корейские символы примерно в 2 символа на токен; ascii совпадает с оценкой хоста 4 символа на токен.',
        estimateCjk: 'С учётом CJK',
        estimateAscii: 'ASCII (4 симв./токен)',
        notice: 'Добавлять строку уведомления (notice)',
        noticeHint: 'Добавлять в диалог свёрнутую строку уведомления после каждого сжатия или очистки (примерно 15–25 токенов каждый раз).',
        sectionDensity: 'Объём и защита',
        sectionDensityDesc: 'Ограничения размера контрольной точки и защита изменяющих инструментов и важных файлов от дедупликации и очистки.',
        maxItems: 'Максимум пунктов в разделе (maxItems)',
        maxItemsHint: 'Целое положительное число (по умолчанию 10).',
        maxItemChars: 'Максимум символов в пункте (maxItemChars)',
        maxItemCharsHint: 'Целое положительное число (по умолчанию 200).',
        maxSummaryTokens: 'Бюджет токенов сводки (maxSummaryTokens)',
        maxSummaryTokensHint: 'Целое положительное число (по умолчанию 2048).',
        protectedTools: 'Защищённые инструменты (protectedTools)',
        protectedToolsHint: 'Точные имена, подстроки или шаблоны glob (например, mcp__*). Пустой список ничего не защищает.',
        protectedToolsPlaceholder: 'Введите имя инструмента или glob (например, mcp__*) и нажмите Enter',
        protectedFilePatterns: 'Защищённые шаблоны файлов (protectedFilePatterns)',
        protectedFilePatternsHint: 'Файлы, подходящие под шаблон, не очищаются и показываются первыми в контрольных точках (например, **/AGENTS.md, *.env).',
        protectedFilePlaceholder: 'Введите шаблон glob (например, **/AGENTS.md) и нажмите Enter',
        addTag: 'Добавить',
        restoreDefaultTools: 'Вернуть по умолчанию',
        emptyTags: '(пусто)',
        removeTag: 'Удалить {tag}',
        sectionAdvanced: 'Расширенные повторы',
        sectionAdvancedDesc: 'Лимит повторов при переполнении, унаследованный от compaction-basic.',
        maxOverflowRetries: 'Повторы при переполнении (maxOverflowRetries)',
        save: 'Сохранить настройки',
        saving: 'Сохранение…',
        discard: 'Сбросить правки',
        resetDefaults: 'Сбросить настройки',
        saved: 'Сохранено — изменения действуют сразу, без перезапуска.',
        saveFailed: 'Не удалось сохранить. Проверьте права на запись или повторите попытку позже.',
        readOnly: 'В этом хосте настройки доступны только для чтения.',
        unavailable: 'Этот хост не предоставляет редактируемую форму настроек dsh-dcp.',
        dirtyHint: 'Несохранённых изменений: {count}',
        cleanHint: 'Все изменения сохранены. Правки применяются сразу.',
        errRatioThreshold: 'thresholdRatio должен быть в диапазоне от 0.05 до 1.',
        errRatioRetain: 'retainRatio должен быть в диапазоне от 0 до 0.95.',
        errRetainGteThreshold: 'retainRatio ({retain}) должен быть строго меньше thresholdRatio ({threshold}).',
        errNonNegInt: 'Введите 0 или целое положительное число.',
        errPosInt: 'Введите целое число больше 0.',
        errFixValidation: 'Сначала исправьте выделенные красным ошибки в настройках.',
        tabStatus: 'Статус',
        tabStrategy: 'Стратегия сжатия',
        tabProtect: 'Защита и дополнительные настройки',
        statsLoading: 'Загрузка…',
        statsLoadFailed: 'Не удалось прочитать статус: {msg}',
        statsStaleNotice: 'Не удалось обновить данные. Показаны результаты последнего успешного чтения.',
        statsLoadFailedHint: 'Проверьте подключение и повторите попытку.',
        statsUnknownError: 'Неизвестная ошибка',
        statsRetry: 'Повторить',
        statsReload: 'Перечитать',
        statsEmptyTitle: 'Данных пока нет',
        statsEmptyDesc: 'Пока нет состояния для отображения. Попробуйте перечитать данные или проверить подключение.',
        statsSessionsEmpty: 'Нет активных сеансов',
        statsSessionsOverflow: 'Ещё не показано сеансов: {count}',
        formLoading: 'Загрузка настроек…',
        toggleOn: 'Вкл.',
        toggleOff: 'Выкл.',
        uiLanguage: 'Язык интерфейса (uiLanguage)',
        uiLanguageHint: 'Язык текста интерфейса плагина. Не влияет на язык сводок и уведомлений.',
        uiLanguageAuto: 'Авто (как в dsh)',
        langRu: 'Русский (ru)',
        errUiLanguage: 'Недопустимый язык интерфейса. Выберите auto, zh, en или ru.',
      },
    }

    const UI_LANGUAGES = ['zh', 'en', 'ru']
    const fallbackT = (key) => key
    const translatorOf = (t) => (typeof t === 'function' ? t : fallbackT)

    // One translator per explicit language, built once so repeated resolves keep the same reference.
    const uiTranslators = {}
    for (const lang of UI_LANGUAGES) {
      const table = dictionaries[lang]
      uiTranslators[lang] = (key) => {
        const localized = table[key]
        if (typeof localized === 'string') return localized
        const english = dictionaries.en[key]
        if (typeof english === 'string') return english
        return key
      }
    }

    /**
     * Resolve the translator used for this plugin's interface text.
     * `auto` (and any missing/unrecognized value) returns the host translator
     * as-is; an explicit language reads our dictionary, falling back to English
     * and then to the key itself.
     */
    function resolveUiTranslator(uiLanguage, hostT) {
      if (UI_LANGUAGES.includes(uiLanguage)) return uiTranslators[uiLanguage]
      return hostT
    }

    /** Effective interface language from a configForms snapshot; loading/error/invalid fall back to auto. */
    function uiLanguageOfSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return DEFAULTS.uiLanguage
      if (snapshot.status === 'loading' || snapshot.status === 'error') return DEFAULTS.uiLanguage
      const value = snapshot.value
      if (!value || typeof value !== 'object') return DEFAULTS.uiLanguage
      return UI_LANGUAGES.includes(value.uiLanguage) ? value.uiLanguage : DEFAULTS.uiLanguage
    }

    const CSS = `
.dsh-dcp-panel,
.dsh-dcp-cfg {
  --dcp-bg: #F4F6F8;
  --dcp-surface: #FFFFFF;
  --dcp-surface-2: #EAEFF3;
  --dcp-ink: #14212B;
  --dcp-ink-2: #3E4E5B;
  --dcp-ink-3: #566673;
  --dcp-line: #D5DDE4;
  --dcp-line-strong: #7F8F9C;
  --dcp-accent: #0C5B66;
  --dcp-accent-hover: #094A53;
  --dcp-accent-ink: #FFFFFF;
  --dcp-accent-soft: #DDEEF0;
  --dcp-ok: #196A43;
  --dcp-ok-bg: #E2F1E9;
  --dcp-warn: #7E4A0D;
  --dcp-warn-bg: #FBF0DC;
  --dcp-danger: #A1242E;
  --dcp-danger-bg: #F8E5E7;
  --dcp-focus: #0C5B66;
  --dcp-font-sans: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  --dcp-font-mono: "SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace;
  --dcp-fs-xs: 12px;
  --dcp-fs-sm: 13px;
  --dcp-fs-md: 14px;
  --dcp-fs-lg: 15px;
  --dcp-radius-sm: 4px;
  --dcp-radius-md: 6px;
  --dcp-radius-lg: 8px;
  --dcp-pad-x: clamp(16px, 3.5%, 24px);
  --dcp-motion: 150ms;
  --dcp-ease: cubic-bezier(0.2, 0, 0, 1);
  --dsh-dcp-bar-h: 56px;
  --dsh-dcp-savebar-h: 56px;
}
body[data-ds-dark-theme] .dsh-dcp-panel,
body[data-ds-dark-theme] .dsh-dcp-cfg {
  --dcp-bg: #121417;
  --dcp-surface: #181C20;
  --dcp-surface-2: #1E2429;
  --dcp-ink: #E8EEF2;
  --dcp-ink-2: #B7C3CB;
  --dcp-ink-3: #93A2AD;
  --dcp-line: #2A3238;
  --dcp-line-strong: #5F6E79;
  --dcp-accent: #74C7D0;
  --dcp-accent-hover: #8ED4DB;
  --dcp-accent-ink: #0A1B1E;
  --dcp-accent-soft: #1B2E33;
  --dcp-ok: #6FCB95;
  --dcp-ok-bg: #14261C;
  --dcp-warn: #E3AD63;
  --dcp-warn-bg: #2A2115;
  --dcp-danger: #F08A92;
  --dcp-danger-bg: #2F1A1E;
  --dcp-focus: #74C7D0;
}
.dsh-dcp-panel,
.dsh-dcp-panel *,
.dsh-dcp-panel *::before,
.dsh-dcp-panel *::after,
.dsh-dcp-cfg,
.dsh-dcp-cfg *,
.dsh-dcp-cfg *::before,
.dsh-dcp-cfg *::after {
  box-sizing: border-box;
}
.dsh-dcp-panel :where(button, input, select, textarea),
.dsh-dcp-cfg :where(button, input, select, textarea) {
  font: inherit;
  color: inherit;
}
.dsh-dcp-panel :focus-visible,
.dsh-dcp-cfg :focus-visible {
  outline: 2px solid var(--dcp-focus);
  outline-offset: 2px;
  border-radius: var(--dcp-radius-sm);
}
.dsh-dcp-panel {
  flex: 1 1 0%;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  background: var(--dcp-bg);
  color: var(--dcp-ink);
  font-family: var(--dcp-font-sans);
  font-size: var(--dcp-fs-md);
  line-height: 1.6;
  letter-spacing: 0.01em;
  -webkit-font-smoothing: antialiased;
  scroll-padding-top: calc(var(--dsh-frame-top-clearance, 0px) + var(--dsh-dcp-bar-h) + 8px);
  scroll-padding-bottom: calc(var(--dsh-dcp-savebar-h, 56px) + 8px);
}
.dsh-dcp-panel > * {
  flex-shrink: 0;
}
.dsh-dcp-cfg {
  flex: 1 0 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  color: var(--dcp-ink);
  font-family: var(--dcp-font-sans);
  font-size: var(--dcp-fs-md);
  line-height: 1.6;
  letter-spacing: 0.01em;
  -webkit-font-smoothing: antialiased;
}
.dsh-dcp-embedded {
  width: 100%;
  min-width: 0;
  overflow-x: hidden;
}
.dsh-dcp-embedded .dsh-dcp-tabsbar {
  padding-top: 0;
  background: var(--dcp-surface);
  border-bottom: 1px solid var(--dcp-line);
}
.dsh-dcp-embedded .dsh-dcp-tabsbar-inner {
  padding: 8px 0;
}
.dsh-dcp-embedded .dsh-dcp-content {
  padding: 12px 0 16px;
}
.dsh-dcp-embedded .dsh-dcp-savebar {
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-md);
}
.dsh-dcp-embedded .dsh-dcp-savebar-inner {
  padding: 10px 12px;
}
.dsh-dcp-embedded .dsh-dcp-unavailable {
  padding: 12px 0;
}
.dsh-dcp-display-card {
  padding: 12px 16px;
}
.dsh-dcp-display-card .dsh-dcp-field-row {
  padding: 0;
  border-bottom: 0;
}
.dsh-dcp-panel [hidden],
.dsh-dcp-cfg [hidden] {
  display: none !important;
}
.dsh-dcp-panel-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dsh-dcp-panel-title {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.005em;
  color: var(--dcp-ink);
}
.dsh-dcp-panel-desc {
  margin: 0;
  font-size: var(--dcp-fs-sm);
  line-height: 1.55;
  color: var(--dcp-ink-3);
}
.dsh-dcp-tabsbar {
  position: sticky;
  top: 0;
  z-index: 20;
  padding-top: var(--dsh-frame-top-clearance, 0px);
  background: var(--dcp-bg);
  border-bottom: 1px solid var(--dcp-line);
  container-type: inline-size;
  container-name: dsh-dcp-topbar;
}
.dsh-dcp-tabsbar-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 8px var(--dcp-pad-x);
  min-width: 0;
}
.dsh-dcp-tabs {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  background: var(--dcp-surface-2);
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-md);
  max-width: 100%;
}
.dsh-dcp-tab {
  appearance: none;
  white-space: nowrap;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dcp-ink-2);
  font-size: var(--dcp-fs-sm);
  font-weight: 550;
  line-height: 1.45;
  padding: 4px 14px;
  border-radius: var(--dcp-radius-sm);
  cursor: pointer;
  min-height: 28px;
  transition: background-color var(--dcp-motion) var(--dcp-ease), color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-tab:hover {
  color: var(--dcp-ink);
}
.dsh-dcp-tab.is-active {
  background: var(--dcp-surface);
  color: var(--dcp-ink);
  border-color: var(--dcp-line);
  font-weight: 650;
}
.dsh-dcp-content {
  container-type: inline-size;
  container-name: dsh-dcp-panel;
  width: 100%;
  max-width: 1040px;
  margin: 0 auto;
  padding: 16px var(--dcp-pad-x) 24px;
  min-width: 0;
}
.dsh-dcp-tabpanel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.dsh-dcp-card {
  background: var(--dcp-surface);
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-lg);
  padding: 16px;
  min-width: 0;
}
.dsh-dcp-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin-bottom: 12px;
}
.dsh-dcp-card-title {
  margin: 0;
  font-size: var(--dcp-fs-lg);
  font-weight: 650;
  line-height: 1.4;
  letter-spacing: 0.02em;
}
.dsh-dcp-card-desc {
  margin: -6px 0 10px;
  font-size: var(--dcp-fs-sm);
  color: var(--dcp-ink-3);
  line-height: 1.6;
}
.dsh-dcp-status-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.dsh-dcp-status-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-dcp-stale-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dcp-radius-md);
  background: var(--dcp-danger-bg);
  color: var(--dcp-danger);
  font-size: var(--dcp-fs-sm);
}
.dsh-dcp-stale-banner svg {
  width: 15px;
  height: 15px;
  flex: none;
}
.dsh-dcp-stale-banner span {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-dcp-status-ready {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.dsh-dcp-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.dsh-dcp-coexist-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-dcp-state-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--dcp-fs-xs);
  font-weight: 600;
  line-height: 1.5;
  padding: 2px 8px;
  border-radius: var(--dcp-radius-sm);
  white-space: nowrap;
}
.dsh-dcp-state-badge.is-ok {
  background: var(--dcp-ok-bg);
  color: var(--dcp-ok);
}
.dsh-dcp-state-badge.is-warn {
  background: var(--dcp-warn-bg);
  color: var(--dcp-warn);
}
.dsh-dcp-state-badge.is-muted {
  background: var(--dcp-surface-2);
  color: var(--dcp-ink-2);
}
.dsh-dcp-state {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  font-size: var(--dcp-fs-sm);
  font-weight: 600;
  line-height: 1.5;
}
.dsh-dcp-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.dsh-dcp-state .dsh-dcp-dot {
  margin-top: 6px;
}
.dsh-dcp-state.is-ok {
  color: var(--dcp-ok);
}
.dsh-dcp-state.is-warn {
  color: var(--dcp-warn);
}
.dsh-dcp-state.is-danger {
  color: var(--dcp-danger);
}
.dsh-dcp-state.is-muted {
  color: var(--dcp-ink-2);
}
.dsh-dcp-kv-coexist .dsh-dcp-kv-row {
  grid-template-columns: 132px minmax(0, 1fr);
}
.dsh-dcp-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 4px 0 12px;
  padding: 10px 12px;
  border-radius: var(--dcp-radius-md);
  border: 1px solid var(--dcp-line);
  background: var(--dcp-surface-2);
  color: var(--dcp-ink-2);
  font-size: var(--dcp-fs-sm);
  line-height: 1.6;
}
.dsh-dcp-notice svg {
  width: 15px;
  height: 15px;
  flex: none;
  margin-top: 3px;
}
.dsh-dcp-notice.is-warn {
  background: var(--dcp-warn-bg);
  border-color: transparent;
  color: var(--dcp-warn);
}
.dsh-dcp-metric-card {
  background: var(--dcp-surface);
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-lg);
  padding: 12px 14px;
  min-width: 0;
}
.dsh-dcp-metric-label {
  margin: 0 0 4px;
  font-size: var(--dcp-fs-xs);
  color: var(--dcp-ink-3);
  letter-spacing: 0.04em;
}
.dsh-dcp-metric-value {
  margin: 0;
  font-size: var(--dcp-fs-lg);
  font-weight: 650;
  line-height: 1.5;
  min-width: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.dsh-dcp-session-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}
.dsh-dcp-session-badge {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  font-family: var(--dcp-font-mono);
  font-size: var(--dcp-fs-xs);
  letter-spacing: 0;
  line-height: 1.5;
  padding: 2px 8px;
  background: var(--dcp-bg);
  border: 1px solid var(--dcp-line);
  color: var(--dcp-ink-2);
  border-radius: var(--dcp-radius-sm);
  font-weight: 500;
}
.dsh-dcp-session-overflow {
  margin: 8px 0 0;
}
.dsh-dcp-detail-kv {
  margin-top: 12px;
}
.dsh-dcp-kv {
  display: grid;
}
.dsh-dcp-kv-row {
  display: grid;
  grid-template-columns: 104px minmax(0, 1fr);
  gap: 12px;
  padding: 7px 0;
  border-top: 1px solid var(--dcp-line);
  align-items: baseline;
}
.dsh-dcp-kv-row:first-child {
  border-top: 0;
  padding-top: 0;
}
.dsh-dcp-kv-row:last-child {
  padding-bottom: 0;
}
.dsh-dcp-kv dt {
  margin: 0;
  color: var(--dcp-ink-2);
  font-size: var(--dcp-fs-sm);
}
.dsh-dcp-kv dd {
  margin: 0;
  font-size: var(--dcp-fs-sm);
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-dcp-state-card {
  padding: 24px 16px;
}
.dsh-dcp-state-title {
  margin: 0 0 6px;
  font-size: var(--dcp-fs-md);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dsh-dcp-state-msg {
  margin: 0;
  font-size: var(--dcp-fs-sm);
  color: var(--dcp-ink-2);
  overflow-wrap: anywhere;
}
.dsh-dcp-state-actions {
  margin-top: 12px;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-dcp-skeleton {
  margin-top: 14px;
  display: grid;
  gap: 8px;
  max-width: 420px;
}
.dsh-dcp-skeleton span {
  display: block;
  height: 10px;
  border-radius: 3px;
  background: var(--dcp-surface-2);
}
.dsh-dcp-hint {
  margin: 0;
  font-size: var(--dcp-fs-xs);
  color: var(--dcp-ink-3);
  line-height: 1.6;
}
.dsh-dcp-muted {
  color: var(--dcp-ink-3);
}
.dsh-dcp-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 12px;
  border: 1px solid var(--dcp-line-strong);
  border-radius: var(--dcp-radius-md);
  background: var(--dcp-surface);
  color: var(--dcp-ink);
  font-size: var(--dcp-fs-sm);
  font-weight: 550;
  line-height: 1.45;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease), color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-btn:hover:not(:disabled) {
  background: var(--dcp-surface-2);
}
.dsh-dcp-btn:disabled,
.dsh-dcp-btn[aria-disabled="true"] {
  background: var(--dcp-surface-2);
  color: var(--dcp-ink-3);
  border-color: var(--dcp-line);
  cursor: not-allowed;
}
.dsh-dcp-btn-primary {
  background: var(--dcp-accent);
  border-color: var(--dcp-accent);
  color: var(--dcp-accent-ink);
}
.dsh-dcp-btn-primary:hover:not(:disabled) {
  background: var(--dcp-accent-hover);
  border-color: var(--dcp-accent-hover);
}
.dsh-dcp-btn-primary:disabled {
  background: var(--dcp-surface-2);
  border-color: var(--dcp-line);
  color: var(--dcp-ink-3);
}
.dsh-dcp-btn-quiet {
  border-color: transparent;
  background: transparent;
  color: var(--dcp-ink-2);
}
.dsh-dcp-btn-quiet:hover:not(:disabled) {
  background: var(--dcp-surface-2);
  color: var(--dcp-ink);
}
.dsh-dcp-btn-quiet:disabled {
  background: transparent;
  border-color: transparent;
  color: var(--dcp-ink-3);
}
.dsh-dcp-btn-sm {
  min-height: 28px;
  padding: 3px 10px;
  font-size: var(--dcp-fs-xs);
}
.dsh-dcp-presets {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.dsh-dcp-preset-btn {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  text-align: left;
  min-width: 0;
  padding: 9px 12px;
  background: var(--dcp-surface);
  border: 1px solid var(--dcp-line-strong);
  border-radius: var(--dcp-radius-md);
  color: var(--dcp-ink);
  cursor: pointer;
  transition: background-color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease), color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-preset-btn:hover:not(:disabled) {
  background: var(--dcp-surface-2);
}
.dsh-dcp-preset-btn:disabled {
  background: var(--dcp-surface-2);
  border-color: var(--dcp-line);
  color: var(--dcp-ink-3);
  cursor: not-allowed;
}
.dsh-dcp-preset-name {
  font-size: var(--dcp-fs-sm);
  font-weight: 600;
  line-height: 1.45;
}
.dsh-dcp-preset-hint {
  font-size: var(--dcp-fs-xs);
  color: var(--dcp-ink-3);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dsh-dcp-field-list {
  display: grid;
}
.dsh-dcp-field-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(180px, 250px) minmax(130px, 170px);
  gap: 4px 16px;
  padding: 12px 0;
  border-top: 1px solid var(--dcp-line);
  align-items: start;
  min-width: 0;
}
.dsh-dcp-field-row:first-child {
  border-top: 0;
  padding-top: 4px;
}
.dsh-dcp-field-row:last-child {
  padding-bottom: 2px;
}
.dsh-dcp-field-info {
  min-width: 0;
}
.dsh-dcp-field-name {
  display: block;
  font-size: var(--dcp-fs-sm);
  font-weight: 600;
  line-height: 1.55;
  color: var(--dcp-ink);
  letter-spacing: 0.02em;
  margin-bottom: 2px;
  overflow-wrap: anywhere;
}
.dsh-dcp-field-desc {
  margin: 0;
  font-size: var(--dcp-fs-sm);
  color: var(--dcp-ink-3);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.dsh-dcp-field-control {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-dcp-field-control .dsh-dcp-input {
  max-width: 240px;
}
.dsh-dcp-field-row.is-muted .dsh-dcp-field-name {
  color: var(--dcp-ink-2);
}
.dsh-dcp-field-row.is-muted .dsh-dcp-field-control {
  opacity: 0.72;
}
.dsh-dcp-field-row.is-muted .dsh-dcp-seg-btn.is-active {
  color: var(--dcp-ink-2);
}
.dsh-dcp-field-row.is-tags {
  grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) minmax(70px, 110px);
}
.dsh-dcp-field-row.is-tags .dsh-dcp-tag-input {
  max-width: none;
}
.dsh-dcp-feedback {
  font-size: var(--dcp-fs-xs);
  line-height: 1.55;
  min-height: 20px;
  overflow-wrap: anywhere;
  min-width: 0;
}
.dsh-dcp-fb-err {
  color: var(--dcp-danger);
  font-weight: 550;
}
.dsh-dcp-input {
  width: 100%;
  min-height: 34px;
  padding: 5px 9px;
  border: 1px solid var(--dcp-line-strong);
  border-radius: var(--dcp-radius-md);
  background: var(--dcp-surface);
  color: var(--dcp-ink);
  font-size: var(--dcp-fs-sm);
  line-height: 1.5;
  transition: border-color var(--dcp-motion) var(--dcp-ease), background-color var(--dcp-motion) var(--dcp-ease);
  font-variant-numeric: tabular-nums;
}
.dsh-dcp-input:hover:not(:disabled) {
  border-color: var(--dcp-ink-3);
}
.dsh-dcp-input:focus-visible {
  outline: 2px solid var(--dcp-focus);
  outline-offset: 1px;
  border-color: var(--dcp-focus);
}
.dsh-dcp-input[aria-invalid="true"] {
  border-color: var(--dcp-danger);
  box-shadow: inset 0 0 0 1px var(--dcp-danger);
}
.dsh-dcp-input:disabled {
  background: var(--dcp-surface-2);
  color: var(--dcp-ink-3);
  border-color: var(--dcp-line);
  cursor: not-allowed;
  opacity: 1;
  -webkit-text-fill-color: var(--dcp-ink-3);
}
.dsh-dcp-input::placeholder {
  color: var(--dcp-ink-3);
  opacity: 1;
}
.dsh-dcp-range-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-dcp-range {
  flex: 1 1 72px;
  min-width: 0;
  accent-color: var(--dcp-accent);
  height: 34px;
  cursor: pointer;
}
.dsh-dcp-range:disabled {
  cursor: not-allowed;
}
.dsh-dcp-input-narrow {
  width: 80px;
  flex: none;
}
.dsh-dcp-percent {
  flex: none;
  min-width: 38px;
  text-align: right;
  font-size: var(--dcp-fs-xs);
  color: var(--dcp-ink-3);
  font-variant-numeric: tabular-nums;
}
.dsh-dcp-percent.is-err {
  color: var(--dcp-danger);
  font-weight: 550;
}
.dsh-dcp-switch {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 4px 10px 4px 6px;
  border: 1px solid var(--dcp-line-strong);
  border-radius: 999px;
  background: var(--dcp-surface);
  color: var(--dcp-ink-2);
  font-size: var(--dcp-fs-xs);
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  width: fit-content;
  transition: background-color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease), color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-switch:hover:not(:disabled) {
  border-color: var(--dcp-ink-3);
}
.dsh-dcp-switch-track {
  position: relative;
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: var(--dcp-surface-2);
  border: 1px solid var(--dcp-line-strong);
  flex: none;
  display: block;
  transition: background-color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-switch-thumb {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--dcp-ink-3);
  display: block;
  transition: transform var(--dcp-motion) var(--dcp-ease), background-color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-switch.is-on {
  background: var(--dcp-accent-soft);
  border-color: var(--dcp-accent);
  color: var(--dcp-accent);
}
.dsh-dcp-switch.is-on .dsh-dcp-switch-track {
  background: var(--dcp-accent);
  border-color: var(--dcp-accent);
}
.dsh-dcp-switch.is-on .dsh-dcp-switch-thumb {
  transform: translateX(12px);
  background: var(--dcp-accent-ink);
}
.dsh-dcp-switch:disabled {
  background: var(--dcp-surface-2);
  border-color: var(--dcp-line);
  color: var(--dcp-ink-3);
  cursor: not-allowed;
}
.dsh-dcp-switch:disabled .dsh-dcp-switch-thumb {
  background: var(--dcp-ink-3);
}
.dsh-dcp-switch-text {
  white-space: nowrap;
}
.dsh-dcp-seg {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--dcp-surface-2);
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-md);
  max-width: 100%;
}
.dsh-dcp-seg-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dcp-ink-2);
  font-size: var(--dcp-fs-xs);
  font-weight: 550;
  line-height: 1.45;
  padding: 4px 9px;
  border-radius: var(--dcp-radius-sm);
  min-height: 28px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--dcp-motion) var(--dcp-ease), color var(--dcp-motion) var(--dcp-ease), border-color var(--dcp-motion) var(--dcp-ease);
}
.dsh-dcp-seg-btn:hover:not(:disabled) {
  color: var(--dcp-ink);
}
.dsh-dcp-seg-btn.is-active {
  background: var(--dcp-surface);
  color: var(--dcp-ink);
  border-color: var(--dcp-line);
  font-weight: 650;
}
.dsh-dcp-seg-btn:disabled {
  color: var(--dcp-ink-3);
  cursor: not-allowed;
}
.dsh-dcp-tag-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dsh-dcp-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-height: 26px;
  align-items: center;
}
.dsh-dcp-tag {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  background: var(--dcp-bg);
  border: 1px solid var(--dcp-line);
  border-radius: var(--dcp-radius-sm);
  padding: 1px 2px 1px 8px;
  font-family: var(--dcp-font-mono);
  font-size: var(--dcp-fs-xs);
  letter-spacing: 0;
  color: var(--dcp-ink);
  max-width: 100%;
}
.dsh-dcp-tag > span {
  overflow-wrap: anywhere;
  min-width: 0;
}
.dsh-dcp-tag-rm {
  appearance: none;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--dcp-radius-sm);
  background: transparent;
  color: var(--dcp-ink-3);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  flex: none;
}
.dsh-dcp-tag-rm:hover:not(:disabled) {
  background: var(--dcp-surface-2);
  color: var(--dcp-danger);
}
.dsh-dcp-tag-rm:disabled {
  color: var(--dcp-ink-3);
  cursor: not-allowed;
}
.dsh-dcp-tag-empty {
  font-size: var(--dcp-fs-xs);
}
.dsh-dcp-tag-add {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: stretch;
  min-width: 0;
}
.dsh-dcp-tag-input {
  flex: 1 1 360px;
  min-width: 0;
  max-width: none;
}
.dsh-dcp-tag-add .dsh-dcp-btn {
  flex: none;
}
.dsh-dcp-savebar {
  position: sticky;
  bottom: 0;
  z-index: 15;
  margin-top: auto;
  background: var(--dcp-surface);
  border-top: 1px solid var(--dcp-line);
}
.dsh-dcp-savebar-inner {
  max-width: 1040px;
  margin: 0 auto;
  padding: 10px var(--dcp-pad-x);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}
.dsh-dcp-save-status {
  margin: 0;
  font-size: var(--dcp-fs-sm);
  color: var(--dcp-ink-2);
  min-width: 0;
  overflow-wrap: anywhere;
  flex: 1 1 200px;
}
.dsh-dcp-save-status[data-tone="ok"] {
  color: var(--dcp-ok);
  font-weight: 550;
}
.dsh-dcp-save-status[data-tone="err"] {
  color: var(--dcp-danger);
  font-weight: 550;
}
.dsh-dcp-save-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-dcp-unavailable {
  margin: 0;
  padding: 16px var(--dcp-pad-x);
  font-size: var(--dcp-fs-sm);
  color: var(--dcp-ink-3);
}
@container dsh-dcp-panel (max-width: 900px) {
  .dsh-dcp-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
}
@container dsh-dcp-panel (max-width: 680px) {
  .dsh-dcp-field-row,
  .dsh-dcp-field-row.is-tags {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .dsh-dcp-field-control .dsh-dcp-input {
    max-width: 100%;
  }
  .dsh-dcp-input-narrow {
    width: 80px;
  }
  .dsh-dcp-feedback {
    min-height: 16px;
  }
  .dsh-dcp-kv-row {
    grid-template-columns: 88px minmax(0, 1fr);
    gap: 10px;
  }
  .dsh-dcp-kv-coexist .dsh-dcp-kv-row {
    grid-template-columns: 120px minmax(0, 1fr);
  }
  .dsh-dcp-card {
    padding: 14px;
  }
  .dsh-dcp-metric-card {
    padding: 10px 12px;
  }
  .dsh-dcp-metric-value {
    font-size: var(--dcp-fs-md);
  }
  .dsh-dcp-presets {
    grid-template-columns: 1fr;
  }
  .dsh-dcp-tag-add .dsh-dcp-btn {
    flex: 1 1 auto;
  }
  .dsh-dcp-tag-input {
    flex: 1 1 180px;
  }
  .dsh-dcp-display-card {
    padding: 12px 14px;
  }
}
@container dsh-dcp-topbar (max-width: 560px) {
  .dsh-dcp-tabsbar-inner {
    padding: 8px var(--dcp-pad-x);
    gap: 6px 8px;
  }
  .dsh-dcp-tabs {
    gap: 0;
  }
  .dsh-dcp-tab {
    padding: 4px 9px;
    font-size: var(--dcp-fs-xs);
    min-height: 30px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-dcp-panel *,
  .dsh-dcp-panel *::before,
  .dsh-dcp-panel *::after,
  .dsh-dcp-cfg *,
  .dsh-dcp-cfg *::before,
  .dsh-dcp-cfg *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
`

    function formatTemplate(template, vars) {
      let out = String(template ?? '')
      if (!vars) return out
      for (const [k, v] of Object.entries(vars)) {
        out = out.replaceAll(`{${k}}`, String(v))
      }
      return out
    }

    function arrayEqual(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false
      }
      return true
    }

    /** Normalize raw host config values into a complete draft object. */
    function normalizeConfig(raw) {
      const src = raw && typeof raw === 'object' ? raw : {}
      return {
        thresholdRatio: typeof src.thresholdRatio === 'number' && Number.isFinite(src.thresholdRatio)
          ? src.thresholdRatio
          : DEFAULTS.thresholdRatio,
        headroomTokens: typeof src.headroomTokens === 'number' && Number.isInteger(src.headroomTokens) && src.headroomTokens >= 0
          ? src.headroomTokens
          : DEFAULTS.headroomTokens,
        retainRatio: typeof src.retainRatio === 'number' && Number.isFinite(src.retainRatio)
          ? src.retainRatio
          : DEFAULTS.retainRatio,
        retainTokens: typeof src.retainTokens === 'number' && Number.isInteger(src.retainTokens) && src.retainTokens >= 0
          ? src.retainTokens
          : undefined,
        maxOverflowRetries: typeof src.maxOverflowRetries === 'number' && Number.isInteger(src.maxOverflowRetries) && src.maxOverflowRetries >= 0
          ? src.maxOverflowRetries
          : DEFAULTS.maxOverflowRetries,
        dedup: typeof src.dedup === 'boolean' ? src.dedup : DEFAULTS.dedup,
        purgeErrors: typeof src.purgeErrors === 'boolean' ? src.purgeErrors : DEFAULTS.purgeErrors,
        pruneBeforeCompact: typeof src.pruneBeforeCompact === 'boolean' ? src.pruneBeforeCompact : DEFAULTS.pruneBeforeCompact,
        purgeErrorTurns: typeof src.purgeErrorTurns === 'number' && Number.isInteger(src.purgeErrorTurns) && src.purgeErrorTurns >= 0
          ? src.purgeErrorTurns
          : DEFAULTS.purgeErrorTurns,
        maxItems: typeof src.maxItems === 'number' && Number.isInteger(src.maxItems) && src.maxItems >= 1
          ? src.maxItems
          : DEFAULTS.maxItems,
        maxItemChars: typeof src.maxItemChars === 'number' && Number.isInteger(src.maxItemChars) && src.maxItemChars >= 1
          ? src.maxItemChars
          : DEFAULTS.maxItemChars,
        maxSummaryTokens: typeof src.maxSummaryTokens === 'number' && Number.isInteger(src.maxSummaryTokens) && src.maxSummaryTokens >= 1
          ? src.maxSummaryTokens
          : DEFAULTS.maxSummaryTokens,
        language: src.language === 'zh' || src.language === 'en' ? src.language : DEFAULTS.language,
        uiLanguage: src.uiLanguage === 'auto' || src.uiLanguage === 'zh' || src.uiLanguage === 'en' || src.uiLanguage === 'ru' ? src.uiLanguage : DEFAULTS.uiLanguage,
        tokenEstimate: src.tokenEstimate === 'cjk' || src.tokenEstimate === 'ascii' ? src.tokenEstimate : DEFAULTS.tokenEstimate,
        protectedTools: Array.isArray(src.protectedTools)
          ? src.protectedTools.filter((item) => typeof item === 'string' && item.length > 0)
          : [...DEFAULTS.protectedTools],
        protectedFilePatterns: Array.isArray(src.protectedFilePatterns)
          ? src.protectedFilePatterns.filter((item) => typeof item === 'string' && item.length > 0)
          : [...DEFAULTS.protectedFilePatterns],
        roundInterval: typeof src.roundInterval === 'number' && Number.isInteger(src.roundInterval) && src.roundInterval >= 0
          ? src.roundInterval
          : DEFAULTS.roundInterval,
        notice: typeof src.notice === 'boolean' ? src.notice : DEFAULTS.notice,
        onModelSwitch: src.onModelSwitch === 'off' || src.onModelSwitch === 'notice' || src.onModelSwitch === 'auto'
          ? src.onModelSwitch
          : DEFAULTS.onModelSwitch,
        modelSwitchMinTokens: typeof src.modelSwitchMinTokens === 'number' && Number.isInteger(src.modelSwitchMinTokens) && src.modelSwitchMinTokens >= 0
          ? src.modelSwitchMinTokens
          : DEFAULTS.modelSwitchMinTokens,
        mode: src.mode === 'manual' || src.mode === 'auto' ? src.mode : DEFAULTS.mode,
        showInSidebar: typeof src.showInSidebar === 'boolean' ? src.showInSidebar : DEFAULTS.showInSidebar,
      }
    }

    /** Convert normalized draft to text inputs map for controlled numeric editing. */
    function numericInputsOf(draft) {
      const out = {}
      for (const key of NUMBER_KEYS) {
        out[key] = draft[key] === undefined ? '' : String(draft[key])
      }
      return out
    }

    /** Normalize RFC4122-formatted/mixed host error shapes into one message string. */
    function statsErrorMessage(result, err) {
      if (err && typeof err.message === 'string' && err.message.length > 0) return err.message
      if (result && typeof result === 'object') {
        if (typeof result.error === 'string' && result.error.length > 0) return result.error
        if (result.error && typeof result.error === 'object') {
          if (typeof result.error.message === 'string' && result.error.message.length > 0) return result.error.message
          if (typeof result.error.code === 'string' && result.error.code.length > 0) return result.error.code
        }
        if (typeof result.message === 'string' && result.message.length > 0) return result.message
      }
      return ''
    }

    /** Validate a draft + raw numeric inputs, returning `{ errors, parsed }`. */
    function validateDraft(draft, numInputs, t) {
      const errors = {}
      const parsed = { ...draft }

      if (parsed.uiLanguage === undefined) parsed.uiLanguage = 'auto'
      if (parsed.uiLanguage !== 'auto' && parsed.uiLanguage !== 'zh' && parsed.uiLanguage !== 'en' && parsed.uiLanguage !== 'ru') {
        errors.uiLanguage = t('errUiLanguage')
      }

      const parseNum = (key, opts) => {
        const raw = String(numInputs[key] ?? '').trim()
        if (opts.optional && raw === '') {
          parsed[key] = undefined
          return
        }
        if (raw === '') {
          errors[key] = t(opts.errorKey)
          return
        }
        const n = Number(raw)
        if (!Number.isFinite(n)) {
          errors[key] = t(opts.errorKey)
          return
        }
        if (opts.integer && (!Number.isInteger(n) || n < opts.min)) {
          errors[key] = t(opts.errorKey)
          return
        }
        if (!opts.integer && (n < opts.min || n > opts.max)) {
          errors[key] = t(opts.errorKey)
          return
        }
        parsed[key] = n
      }

      parseNum('thresholdRatio', { min: 0.05, max: 1, integer: false, errorKey: 'errRatioThreshold' })
      parseNum('retainRatio', { min: 0, max: 0.95, integer: false, errorKey: 'errRatioRetain' })
      parseNum('retainTokens', { min: 0, integer: true, optional: true, errorKey: 'errNonNegInt' })
      parseNum('headroomTokens', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      parseNum('maxOverflowRetries', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      if (!draft || draft.purgeErrors !== false) {
        parseNum('purgeErrorTurns', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      }
      parseNum('roundInterval', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      parseNum('modelSwitchMinTokens', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      parseNum('maxItems', { min: 1, integer: true, errorKey: 'errPosInt' })
      parseNum('maxItemChars', { min: 1, integer: true, errorKey: 'errPosInt' })
      parseNum('maxSummaryTokens', { min: 1, integer: true, errorKey: 'errPosInt' })

      if (!errors.thresholdRatio && !errors.retainRatio && parsed.retainTokens === undefined) {
        if (parsed.retainRatio >= parsed.thresholdRatio) {
          errors.retainRatio = formatTemplate(t('errRetainGteThreshold'), {
            retain: parsed.retainRatio,
            threshold: parsed.thresholdRatio,
          })
        }
      }

      return { errors, parsed }
    }

    /** Compute minimal revision-fenced ops diff between accepted snapshot and draft. */
    function diffOps(acceptedRaw, parsedDraft) {
      const accepted = normalizeConfig(acceptedRaw)
      const ops = []
      const keys = Object.keys(DEFAULTS)
      for (const key of keys) {
        if (ARRAY_KEYS.has(key)) {
          const prev = accepted[key]
          const next = Array.isArray(parsedDraft[key]) ? parsedDraft[key] : []
          if (!arrayEqual(prev, next)) {
            ops.push({ op: 'set', path: [key], value: [...next] })
          }
          continue
        }
        if (key === 'retainTokens') {
          const prevRaw = acceptedRaw && typeof acceptedRaw === 'object' ? acceptedRaw.retainTokens : undefined
          if (parsedDraft.retainTokens === undefined) {
            if (prevRaw !== undefined) ops.push({ op: 'unset', path: ['retainTokens'] })
          } else if (parsedDraft.retainTokens !== prevRaw) {
            ops.push({ op: 'set', path: ['retainTokens'], value: parsedDraft.retainTokens })
          }
          continue
        }
        if (BOOLEAN_KEYS.has(key) || ENUM_KEYS.has(key) || NUMBER_KEYS.includes(key)) {
          if (parsedDraft[key] !== accepted[key]) {
            ops.push({ op: 'set', path: [key], value: parsedDraft[key] })
          }
        }
      }
      return ops
    }

    function formatNumber(value) {
      const n = Number(value) || 0
      return n.toLocaleString('en-US')
    }

    function focusElement(refOrEl) {
      const el = refOrEl && typeof refOrEl === 'object' && 'current' in refOrEl ? refOrEl.current : refOrEl
      if (!el || typeof el.focus !== 'function') return false
      try {
        el.focus({ preventScroll: true })
        return true
      } catch (_e) {
        try {
          el.focus()
          return true
        } catch (_e2) {
          return false
        }
      }
    }

    function focusIsLost() {
      if (typeof document === 'undefined') return true
      const active = document.activeElement
      if (!active) return true
      if (active === document.body) return true
      if (active && active.isConnected === false) return true
      return false
    }

    /** Tag/chip editor for string lists (protectedTools, protectedFilePatterns). */
    function TagEditor({ fieldKey, values, placeholder, disabled, onChange, t }) {
      const [input, setInput] = useState('')
      const inputRef = useRef(null)
      const list = Array.isArray(values) ? values : []
      const focusInput = () => {
        const el = inputRef.current
        if (el && typeof el.focus === 'function') {
          try { el.focus() } catch (_e) { /* focus is best-effort */ }
        }
      }
      const commit = () => {
        if (disabled) return
        const parts = input.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
        if (parts.length === 0) return
        const next = list.slice()
        for (const p of parts) {
          if (!next.includes(p)) next.push(p)
        }
        onChange(next)
        setInput('')
      }
      const showRestore = fieldKey === 'protectedTools' && !arrayEqual(list, DEFAULT_PROTECTED_TOOLS)
      return h('div', { className: 'dsh-dcp-tag-editor' },
        h('div', { className: 'dsh-dcp-tags', id: `dsh-dcp-tags-${fieldKey}` },
          list.length === 0
            ? h('span', { className: 'dsh-dcp-muted dsh-dcp-tag-empty' }, t('emptyTags'))
            : list.map((tag) => h('span', { key: tag, className: 'dsh-dcp-tag' },
              h('span', null, tag),
              h('button', {
                type: 'button',
                disabled,
                className: 'dsh-dcp-tag-rm',
                'aria-label': formatTemplate(t('removeTag'), { tag }),
                onClick: () => {
                  if (disabled) return
                  onChange(list.filter((item) => item !== tag))
                  focusInput()
                },
              }, '×'),
            )),
        ),
        h('div', { className: 'dsh-dcp-tag-add' },
          h('input', {
            ref: inputRef,
            type: 'text',
            value: input,
            disabled,
            placeholder,
            'data-tag-input': fieldKey,
            'aria-labelledby': `dsh-dcp-lbl-${fieldKey}`,
            'aria-describedby': `dsh-dcp-desc-${fieldKey} dsh-dcp-fb-${fieldKey}`,
            className: 'dsh-dcp-input dsh-dcp-tag-input',
            onChange: (e) => setInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !(e.nativeEvent && e.nativeEvent.isComposing)) {
                e.preventDefault()
                commit()
              }
            },
          }),
          h('button', {
            type: 'button',
            disabled: disabled || input.trim().length === 0,
            className: 'dsh-dcp-btn',
            onClick: commit,
          }, t('addTag')),
          showRestore
            ? h('button', {
              type: 'button',
              disabled,
              className: 'dsh-dcp-btn dsh-dcp-btn-quiet',
              'data-tag-restore': fieldKey,
              onClick: () => {
                if (disabled) return
                onChange(DEFAULT_PROTECTED_TOOLS.slice())
                focusInput()
              },
            }, t('restoreDefaultTools'))
            : null,
        ),
      )
    }

    /** Resolve the configForms entry for `dsh-dcp` when the page owner did not pass `props.form`. */
    function configFormOf(ctx) {
      const forms = ctx && typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
      return forms && typeof forms.get === 'function' ? forms.get(ENTRY_ID) : undefined
    }

    /** Read the latest snapshot from either a `{ getSnapshot }` or `{ state }` form handle. */
    function readFormSnapshot(form) {
      if (!form || typeof form !== 'object') return undefined
      if (typeof form.getSnapshot === 'function') return form.getSnapshot()
      if (form.state) return form.state
      return undefined
    }

    /** Fail-open sidebar visibility predicate: hide only when `showInSidebar === false`. */
    function shouldShowSidebar(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return true
      if (snapshot.status === 'loading' || snapshot.status === 'error') return true
      const value = snapshot.value
      if (!value || typeof value !== 'object') return true
      return value.showInSidebar !== false
    }

    /**
     * Subscribe a component to the live `configForms` entry for `dsh-dcp`.
     * When `live` (`{ form, snapshot }`) is passed, the caller already owns the
     * subscription and this hook reuses it instead of attaching another one.
     */
    function useConfigSnapshot(ctx, providedForm, live) {
      const reuse = Boolean(live)
      const [lateForm, setLateForm] = useState(() => (providedForm || reuse ? undefined : configFormOf(ctx)))
      const form = reuse ? live.form : (providedForm || lateForm)
      const [snapshot, setSnapshot] = useState(() => (reuse ? live.snapshot : readFormSnapshot(form)))

      useEffect(() => {
        if (reuse) return undefined
        if (providedForm) {
          setLateForm(undefined)
          return undefined
        }
        const existing = configFormOf(ctx)
        if (existing) {
          setLateForm(existing)
          setSnapshot(readFormSnapshot(existing))
          return undefined
        }
        if (!ctx || typeof ctx.inject !== 'function') return undefined
        let active = true
        const dispose = ctx.inject(['configForms'], (scope) => {
          if (!active) return
          const next = configFormOf(scope) || configFormOf(ctx)
          if (next) {
            setLateForm(next)
            setSnapshot(readFormSnapshot(next))
          }
        })
        return () => {
          active = false
          if (typeof dispose === 'function') dispose()
        }
      }, [ctx, providedForm, reuse])

      useEffect(() => {
        if (reuse) return undefined
        if (!form) {
          setSnapshot(undefined)
          return undefined
        }
        setSnapshot(readFormSnapshot(form))
        if (typeof form.subscribe !== 'function') return undefined
        const unsubscribe = form.subscribe(() => setSnapshot(readFormSnapshot(form)))
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [form, reuse])

      if (reuse) return { form: live.form, snapshot: live.snapshot }
      return { form, snapshot }
    }

    /** Three-column field row (info / control / feedback). */
    function buildFieldRow({ fieldKey, label, desc, error, control, labelable, hidden, muted, wide }) {
      const rowProps = {
        className: `dsh-dcp-field-row${muted ? ' is-muted' : ''}${wide ? ' is-tags' : ''}`,
        'data-field-row': fieldKey,
      }
      if (hidden === true) rowProps.hidden = true
      return h('div', rowProps,
        h('div', { className: 'dsh-dcp-field-info' },
          labelable
            ? h('label', { className: 'dsh-dcp-field-name', htmlFor: `dsh-dcp-f-${fieldKey}` }, label)
            : h('span', { className: 'dsh-dcp-field-name', id: `dsh-dcp-lbl-${fieldKey}` }, label),
          desc
            ? h('p', { className: 'dsh-dcp-field-desc', id: `dsh-dcp-desc-${fieldKey}` }, desc)
            : null,
        ),
        h('div', { className: 'dsh-dcp-field-control' }, control),
        h('div', {
          id: `dsh-dcp-fb-${fieldKey}`,
          className: `dsh-dcp-feedback${error ? ' dsh-dcp-fb-err' : ''}`,
          role: 'status',
          'aria-live': 'polite',
        }, error || ''),
      )
    }

    /** Full interactive configuration page rendered in the sidebar panel. */
    function DcpConfigPage({ t, state, mutate, connection, header }) {
      const tr = resolveUiTranslator(uiLanguageOfSnapshot(state), translatorOf(t))
      const acceptedValue = state && state.value && typeof state.value === 'object' ? state.value : {}
      const stateRevision = state && state.revision !== undefined ? state.revision : undefined
      const writable = state ? state.writable !== false : false

      const [activeTab, setActiveTab] = useState('status')
      const [draft, setDraft] = useState(() => normalizeConfig(acceptedValue))
      const [numInputs, setNumInputs] = useState(() => numericInputsOf(normalizeConfig(acceptedValue)))
      const [savePhase, setSavePhase] = useState('idle') // 'idle' | 'saving' | 'saved' | 'error'
      const [saveError, setSaveError] = useState('')
      const [stats, setStats] = useState({ status: 'loading', value: null, error: '' })
      const [lastValidThreshold, setLastValidThreshold] = useState(() => {
        const initial = normalizeConfig(acceptedValue)
        return typeof initial.thresholdRatio === 'number' && Number.isFinite(initial.thresholdRatio)
          ? initial.thresholdRatio
          : 0.8
      })
      const [statusFocusEpoch, setStatusFocusEpoch] = useState(0)
      const acceptedKeyRef = useRef('')
      const pageRootRef = useRef(null)
      const tabsbarRef = useRef(null)
      const tabsInnerRef = useRef(null)
      const savebarRef = useRef(null)
      const statusRef = useRef(null)
      const refreshBtnRef = useRef(null)
      const retryBtnRef = useRef(null)
      const reloadBtnRef = useRef(null)
      const staleRetryBtnRef = useRef(null)
      const stateTitleRef = useRef(null)
      const restoreFocusRef = useRef(false)
      const fetchInFlightRef = useRef(false)
      const statsInFlightConnectionRef = useRef(null)
      const pendingRefetchRef = useRef(false)
      const fetchStatsRef = useRef(null)
      const statsTimerRef = useRef(null)
      const mountedRef = useRef(true)
      const pendingStatusFocusRef = useRef(false)
      const pendingModeFocusRef = useRef(false)
      const modeBtnRefs = useRef({})
      const tabRefs = useRef({})
      const statsStatus = stats && typeof stats.status === 'string' ? stats.status : 'loading'

      // Sync draft when the host pushes a new accepted revision.
      const serializedAccepted = JSON.stringify({ rev: stateRevision, val: acceptedValue })
      useEffect(() => {
        if (acceptedKeyRef.current === '') {
          acceptedKeyRef.current = serializedAccepted
          return
        }
        if (serializedAccepted !== acceptedKeyRef.current) {
          acceptedKeyRef.current = serializedAccepted
          const next = normalizeConfig(acceptedValue)
          setDraft(next)
          setNumInputs(numericInputsOf(next))
          setLastValidThreshold(next.thresholdRatio)
        }
      }, [serializedAccepted])

      // Measure the sticky tab bar so scroll-padding clears wrapped tabs too.
      useEffect(() => {
        const bar = tabsInnerRef.current
        if (!bar) return undefined
        const rootEl = tabsbarRef.current && typeof tabsbarRef.current.closest === 'function'
          ? tabsbarRef.current.closest('.dsh-dcp-panel')
          : null
        if (!rootEl) return undefined
        const measure = () => {
          try {
            const style = rootEl.style
            if (style && typeof style.setProperty === 'function') {
              style.setProperty('--dsh-dcp-bar-h', `${bar.offsetHeight || 0}px`)
            }
          } catch (_e) { /* cosmetic measurement only */ }
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(measure)
        try { observer.observe(bar) } catch (_e) { return undefined }
        return () => {
          try { observer.disconnect() } catch (_e) { /* ignore */ }
        }
      }, [])

      useEffect(() => {
        const bar = savebarRef.current
        if (!bar) return undefined
        const rootEl = pageRootRef.current && typeof pageRootRef.current.closest === 'function'
          ? pageRootRef.current.closest('.dsh-dcp-panel')
          : null
        if (!rootEl) return undefined
        const measure = () => {
          try {
            const style = rootEl.style
            if (style && typeof style.setProperty === 'function') {
              style.setProperty('--dsh-dcp-savebar-h', `${bar.offsetHeight || 0}px`)
            }
          } catch (_e) { /* cosmetic measurement only */ }
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(measure)
        try { observer.observe(bar) } catch (_e) { return undefined }
        return () => {
          try { observer.disconnect() } catch (_e) { /* ignore */ }
        }
      }, [])

      const fetchStats = useCallback((queueIfBusy) => {
        // An unmounted instance (e.g. a save promise that settles after unmount)
        // must not start a new stats RPC or arm its timeout timer.
        if (!mountedRef.current) return
        const rpc = connection && connection.rpc && typeof connection.rpc.call === 'function'
          ? connection.rpc
          : null
        if (!rpc) {
          setStats({ status: 'unavailable', value: null, error: '' })
          return
        }
        if (fetchInFlightRef.current) {
          // Explicit callers (save while a fetch is in flight) queue a follow-up.
          // An effect re-run on the same connection (StrictMode double invoke)
          // must not schedule a duplicate RPC; only a connection swap does.
          if (queueIfBusy === true || statsInFlightConnectionRef.current !== connection) {
            pendingRefetchRef.current = true
          }
          return
        }
        fetchInFlightRef.current = true
        statsInFlightConnectionRef.current = connection
        pendingRefetchRef.current = false
        setStats((prev) => ({ status: 'loading', value: prev ? prev.value : null, error: '' }))
        let settled = false
        let timeoutId = null
        const finish = (failed, payload) => {
          if (settled) return
          settled = true
          if (timeoutId !== null && typeof clearTimeout === 'function') clearTimeout(timeoutId)
          if (statsTimerRef.current === timeoutId) statsTimerRef.current = null
          try {
            if (!mountedRef.current) return
            if (failed) {
              const msg = statsErrorMessage(null, payload)
              setStats((prev) => (prev && prev.value
                ? { status: 'stale', value: prev.value, error: msg }
                : { status: 'failed', value: null, error: msg }))
            } else if (payload && payload.ok && payload.value) {
              const value = payload.value
              const hasStats = value.stats && typeof value.stats === 'object' && !Array.isArray(value.stats)
              if (hasStats) {
                setStats({ status: 'ready', value, error: '' })
              } else {
                setStats({ status: 'empty', value: null, error: '' })
              }
            } else {
              const msg = statsErrorMessage(payload, null)
              setStats((prev) => (prev && prev.value
                ? { status: 'stale', value: prev.value, error: msg }
                : { status: 'failed', value: null, error: msg }))
            }
          } finally {
            fetchInFlightRef.current = false
            statsInFlightConnectionRef.current = null
            if (pendingRefetchRef.current) {
              pendingRefetchRef.current = false
              // Re-enter through the latest fetchStats so a queued refetch
              // after a connection swap targets the new connection.
              const latestFetchStats = fetchStatsRef.current
              if (mountedRef.current && typeof latestFetchStats === 'function') latestFetchStats()
            }
          }
        }
        let pending
        try {
          pending = rpc.call('/api', STATS_RPC_METHOD, {})
        } catch (err) {
          finish(true, err)
          return
        }
        timeoutId = setTimeout(() => finish(true, new Error('')), STATS_RPC_TIMEOUT_MS)
        statsTimerRef.current = timeoutId
        if (timeoutId && typeof timeoutId.unref === 'function') timeoutId.unref()
        if (pending && typeof pending.then === 'function') {
          pending.then((result) => finish(false, result), (err) => finish(true, err))
        } else {
          finish(false, pending)
        }
      }, [connection])
      fetchStatsRef.current = fetchStats

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          pendingRefetchRef.current = false
          const timer = statsTimerRef.current
          // Defer timer/in-flight teardown to a microtask: StrictMode runs
          // cleanup and setup back to back on mount, and clearing the in-flight
          // marker there would let the re-run effect send a second RPC.
          const teardown = () => {
            if (mountedRef.current) return
            fetchInFlightRef.current = false
            statsInFlightConnectionRef.current = null
            if (timer !== null && statsTimerRef.current === timer) {
              statsTimerRef.current = null
              if (typeof clearTimeout === 'function') clearTimeout(timer)
            }
          }
          if (typeof queueMicrotask === 'function') queueMicrotask(teardown)
          else Promise.resolve().then(teardown)
        }
      }, [])

      useEffect(() => {
        fetchStats()
      }, [fetchStats])

      // Keep focus inside the stats area when refresh/retry/reload buttons unmount.
      useEffect(() => {
        if (statsStatus === 'loading') {
          if (!restoreFocusRef.current) return
          focusElement(refreshBtnRef)
          return
        }
        if (!restoreFocusRef.current) return
        restoreFocusRef.current = false
        const contextRef = statsStatus === 'failed'
          ? retryBtnRef
          : statsStatus === 'empty'
            ? reloadBtnRef
            : statsStatus === 'stale'
              ? staleRetryBtnRef
              : null
        if (focusElement(contextRef)) return
        if (statsStatus === 'failed' || statsStatus === 'empty' || statsStatus === 'stale') {
          if (focusElement(stateTitleRef)) return
        }
        if (focusElement(refreshBtnRef)) return
        focusElement(pageRootRef)
      }, [statsStatus])

      useEffect(() => {
        if (!pendingStatusFocusRef.current) return
        pendingStatusFocusRef.current = false
        if (!focusIsLost()) return
        if (focusElement(statusRef)) return
        focusElement(pageRootRef)
      }, [statusFocusEpoch])

      useEffect(() => {
        if (!pendingModeFocusRef.current || activeTab !== 'strategy') return
        pendingModeFocusRef.current = false
        const targetKey = draft.mode === 'manual' ? 'manual' : 'auto'
        const targetEl = modeBtnRefs.current[targetKey] || modeBtnRefs.current.auto || modeBtnRefs.current.manual
        if (targetEl && typeof targetEl.focus === 'function') {
          try { targetEl.focus({ preventScroll: true }) } catch (_e) { try { targetEl.focus() } catch (_e2) { /* ignore */ } }
          return
        }
        const fallbackTab = tabRefs.current && tabRefs.current.strategy
        if (fallbackTab && typeof fallbackTab.focus === 'function') {
          try { fallbackTab.focus() } catch (_e) { /* ignore */ }
        }
      }, [activeTab, draft.mode])

      const handleGoStrategy = () => {
        pendingModeFocusRef.current = true
        setActiveTab('strategy')
        const targetKey = draft.mode === 'manual' ? 'manual' : 'auto'
        const targetEl = modeBtnRefs.current[targetKey] || modeBtnRefs.current.auto || modeBtnRefs.current.manual
        if (activeTab === 'strategy' && targetEl && typeof targetEl.focus === 'function') {
          pendingModeFocusRef.current = false
          try { targetEl.focus({ preventScroll: true }) } catch (_e) { try { targetEl.focus() } catch (_e2) { /* ignore */ } }
        }
      }

      const handleTopRefresh = () => {
        if (statsStatus === 'loading' || fetchInFlightRef.current) return
        restoreFocusRef.current = true
        fetchStats()
      }
      const refreshFromContext = () => {
        if (statsStatus === 'loading' || fetchInFlightRef.current) return
        restoreFocusRef.current = true
        fetchStats()
      }

      const validation = useMemo(() => validateDraft(draft, numInputs, tr), [draft, numInputs, tr])
      const hasErrors = Object.keys(validation.errors).length > 0
      const ops = useMemo(() => (hasErrors ? [] : diffOps(acceptedValue, validation.parsed)), [hasErrors, acceptedValue, validation.parsed])
      const dirtyCount = ops.length

      const setField = (key, value) => {
        setDraft((prev) => ({ ...prev, [key]: value }))
        setSavePhase('idle')
        setSaveError('')
      }

      const setNumField = (key, text) => {
        setNumInputs((prev) => ({ ...prev, [key]: text }))
        if (key === 'thresholdRatio') {
          const raw = String(text ?? '').trim()
          const n = raw === '' ? NaN : Number(raw)
          if (Number.isFinite(n) && n >= 0.05 && n <= 1) setLastValidThreshold(n)
        }
        setSavePhase('idle')
        setSaveError('')
      }

      const applyPreset = (presetKey) => {
        if (!writable) return
        const preset = PRESETS[presetKey]
        if (!preset) return
        const next = { ...draft, ...preset }
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setLastValidThreshold(next.thresholdRatio)
        setSavePhase('idle')
        setSaveError('')
      }

      const handleResetDefaults = () => {
        if (!writable) return
        const next = normalizeConfig({})
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setLastValidThreshold(next.thresholdRatio)
        setSavePhase('idle')
        setSaveError('')
      }

      const requestStatusFocus = () => {
        pendingStatusFocusRef.current = true
        setStatusFocusEpoch((n) => n + 1)
      }

      const handleDiscard = () => {
        if (!writable) return
        const next = normalizeConfig(acceptedValue)
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setSavePhase('idle')
        setSaveError('')
        requestStatusFocus()
      }

      const handleSave = async () => {
        if (!writable || typeof mutate !== 'function') return
        if (hasErrors) {
          setSavePhase('error')
          setSaveError(tr('errFixValidation'))
          return
        }
        if (ops.length === 0) return
        setSavePhase('saving')
        setSaveError('')
        try {
          const ok = await mutate(ops, stateRevision)
          if (ok === false) {
            setSavePhase('error')
            setSaveError(tr('saveFailed'))
          } else {
            setSavePhase('saved')
            requestStatusFocus()
            fetchStats(true)
          }
        } catch (err) {
          setSavePhase('error')
          setSaveError(err instanceof Error && err.message ? err.message : tr('saveFailed'))
        }
      }

      const handleTabKey = (e, key) => {
        if (!e || typeof e.key !== 'string') return
        const idx = TAB_KEYS.indexOf(key)
        let nextKey = null
        if (e.key === 'ArrowRight') nextKey = TAB_KEYS[(idx + 1) % TAB_KEYS.length]
        else if (e.key === 'ArrowLeft') nextKey = TAB_KEYS[(idx - 1 + TAB_KEYS.length) % TAB_KEYS.length]
        else if (e.key === 'Home') nextKey = TAB_KEYS[0]
        else if (e.key === 'End') nextKey = TAB_KEYS[TAB_KEYS.length - 1]
        if (!nextKey) return
        if (typeof e.preventDefault === 'function') e.preventDefault()
        setActiveTab(nextKey)
        const els = tabRefs.current || {}
        const el = els[nextKey]
        if (el && typeof el.focus === 'function') {
          try { el.focus() } catch (_e) { /* ignore */ }
        }
      }

      const describedBy = (key, hasDesc) => (hasDesc
        ? `dsh-dcp-desc-${key} dsh-dcp-fb-${key}`
        : `dsh-dcp-fb-${key}`)

      const numberInput = (key, opts) => {
        const error = validation.errors[key]
        const props = {
          id: `dsh-dcp-f-${key}`,
          'data-field': key,
          type: 'number',
          min: opts.min,
          step: opts.step,
          disabled: opts.disabled === undefined ? !writable : opts.disabled,
          'aria-invalid': error ? 'true' : 'false',
          'aria-describedby': describedBy(key, opts.hasDesc !== false),
          value: numInputs[key],
          className: opts.className ? `dsh-dcp-input ${opts.className}` : 'dsh-dcp-input',
          onChange: (e) => setNumField(key, e.target.value),
        }
        if (opts.max !== undefined) props.max = opts.max
        if (opts.placeholder) props.placeholder = opts.placeholder
        return h('input', props)
      }

      const numberField = (key, labelKey, descKey, opts) => {
        const label = tr(labelKey)
        const desc = descKey ? tr(descKey) : undefined
        const error = validation.errors[key]
        const control = opts && opts.ratio
          ? (() => {
            const lastValid = typeof lastValidThreshold === 'number'
              ? lastValidThreshold
              : draft.thresholdRatio
            const shown = Math.min(1, Math.max(0.05, lastValid || 0.8))
            const percentClass = `dsh-dcp-percent${error ? ' is-err' : ''}`
            return h('div', { className: 'dsh-dcp-range-row' },
              h('input', {
                id: `dsh-dcp-range-${key}`,
                type: 'range',
                min: 0.05,
                max: 1,
                step: 0.05,
                disabled: !writable,
                value: shown,
                'aria-label': label,
                'aria-invalid': error ? 'true' : 'false',
                'aria-describedby': describedBy(key, true),
                className: 'dsh-dcp-range',
                onChange: (e) => setNumField(key, e.target.value),
              }),
              numberInput(key, { min: 0.05, max: 1, step: 0.05, className: 'dsh-dcp-input-narrow' }),
              h('span', { className: percentClass }, `${Math.round(shown * 100)}%`),
            )
          })()
          : numberInput(key, opts)
        return buildFieldRow({
          fieldKey: key,
          label,
          desc,
          error,
          control,
          labelable: true,
          muted: Boolean(opts && opts.muted),
        })
      }

      const switchField = (key, labelKey, descKey) => {
        const label = tr(labelKey)
        const on = draft[key] === true
        const error = validation.errors[key]
        const control = h('button', {
          id: `dsh-dcp-f-${key}`,
          type: 'button',
          role: 'switch',
          className: `dsh-dcp-switch${on ? ' is-on' : ''}`,
          'aria-checked': on,
          'aria-labelledby': `dsh-dcp-lbl-${key}`,
          'aria-describedby': describedBy(key, true),
          disabled: !writable,
          'data-testid': `dcp-switch-${key}`,
          onClick: () => {
            if (!writable) return
            setField(key, !on)
          },
        },
          h('span', { className: 'dsh-dcp-switch-track', 'aria-hidden': 'true' },
            h('span', { className: 'dsh-dcp-switch-thumb' }),
          ),
          h('span', { className: 'dsh-dcp-switch-text' }, on ? tr('toggleOn') : tr('toggleOff')),
        )
        return buildFieldRow({ fieldKey: key, label, desc: tr(descKey), error, control, labelable: false })
      }

      const segField = (key, labelKey, descKey, options, opts) => {
        const label = tr(labelKey)
        const error = validation.errors[key]
        const value = draft[key]
        const control = h('div', {
          id: `dsh-dcp-f-${key}`,
          className: 'dsh-dcp-seg',
          role: 'group',
          'aria-labelledby': `dsh-dcp-lbl-${key}`,
          'aria-describedby': describedBy(key, true),
        }, options.map((opt) => {
          const active = value === opt.value
          return h('button', {
            key: opt.value,
            ref: key === 'mode' ? (el) => { modeBtnRefs.current[opt.value] = el } : undefined,
            type: 'button',
            className: `dsh-dcp-seg-btn${active ? ' is-active' : ''}`,
            'data-value': opt.value,
            'data-active': active ? 'true' : 'false',
            'aria-pressed': active ? 'true' : 'false',
            disabled: !writable,
            onClick: () => {
              if (!writable) return
              setField(key, opt.value)
            },
          }, tr(opt.labelKey))
        }))
        return buildFieldRow({
          fieldKey: key,
          label,
          desc: tr(descKey),
          error,
          control,
          labelable: false,
          muted: Boolean(opts && opts.muted),
        })
      }

      const tagField = (key, labelKey, descKey, placeholderKey) => {
        const label = tr(labelKey)
        const error = validation.errors[key]
        const control = h(TagEditor, {
          key: `${key}-editor`,
          fieldKey: key,
          values: draft[key],
          placeholder: tr(placeholderKey),
          disabled: !writable,
          t: tr,
          onChange: (next) => setField(key, next),
        })
        return buildFieldRow({ fieldKey: key, label, desc: tr(descKey), error, control, labelable: false, wide: true })
      }

      const statsData = stats && stats.value && stats.value.stats &&
        typeof stats.value.stats === 'object' && !Array.isArray(stats.value.stats)
        ? stats.value.stats
        : null
      const perSession = stats && stats.value && Array.isArray(stats.value.perSession)
        ? stats.value.perSession
        : []
      const coexist = stats && stats.value && stats.value.coexist &&
        typeof stats.value.coexist === 'object' && !Array.isArray(stats.value.coexist)
        ? stats.value.coexist
        : null
      const coexistCard = (() => {
        if (!coexist) return null
        let badgeTone = 'is-muted'
        let stateTone = 'is-muted'
        let badgeText = tr('coexistAutoBadgeOff')
        let autoText = tr('coexistAutoOff')
        if (coexist.auto === 'on') {
          badgeTone = 'is-ok'
          stateTone = 'is-ok'
          badgeText = tr('coexistAutoBadgeOn')
          autoText = tr('coexistAutoOn')
        } else if (coexist.auto === 'paused') {
          badgeTone = 'is-warn'
          stateTone = 'is-warn'
          badgeText = tr('coexistAutoBadgePaused')
          autoText = coexist.pauseReason === 'other-engine'
            ? tr('coexistAutoPausedEngine')
            : tr('coexistAutoPausedUnreadable')
        } else if (coexist.auto === 'off') {
          autoText = coexist.pauseReason === 'manual'
            ? tr('coexistAutoOffManual')
            : coexist.pauseReason === 'auto-off'
              ? tr('coexistAutoOffConfig')
              : tr('coexistAutoOff')
        } else {
          autoText = tr('coexistUnknown')
        }
        const showGoStrategy = coexist.auto === 'off' && coexist.pauseReason === 'manual'
        const compactNode = coexist.compactEngine === 'official'
          ? tr('coexistCompactOfficial')
          : coexist.compactEngine === 'mine'
            ? tr('coexistCompactOwnerMine')
            : coexist.compactEngine === 'other'
              ? tr('coexistCompactOwnerOther')
              : coexist.compactEngine === 'none'
                ? h('span', { className: 'dsh-dcp-state is-danger' },
                  h('span', { className: 'dsh-dcp-dot', 'aria-hidden': 'true' }),
                  tr('coexistCompactOwnerNone'))
                : tr('coexistUnknown')
        const officialKey = coexist.officialAuto === 'on'
          ? 'coexistOfficialAutoOn'
          : coexist.officialAuto === 'off'
            ? 'coexistOfficialAutoOff'
            : coexist.officialAuto === 'absent'
              ? 'coexistOfficialAutoAbsent'
              : coexist.officialAuto === 'unknown'
                ? 'coexistUnknown'
                : null
        const resolvedMount = coexist.mount === 'isolated' || coexist.mount === 'replacement' || coexist.mount === 'root'
          ? coexist.mount
          : coexist.isolated === true
            ? 'isolated'
            : coexist.replacementMount === true
              ? 'replacement'
              : coexist.isolated === false
                ? 'root'
                : null
        const mountKey = resolvedMount === 'isolated'
          ? 'coexistMountIsolated'
          : resolvedMount === 'replacement'
            ? 'coexistMountReplacement'
            : resolvedMount === 'root'
              ? 'coexistMountRoot'
              : null
        return h('section', {
          className: 'dsh-dcp-card dsh-dcp-coexist-card',
          'data-coexist-card': '',
          'data-coexist-auto': coexist.auto,
          'data-compact-engine': coexist.compactEngine,
        },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('coexistTitle')),
          h('div', { className: 'dsh-dcp-coexist-head-actions' },
            h('span', { className: `dsh-dcp-state-badge ${badgeTone}` },
              h('span', { className: 'dsh-dcp-dot', 'aria-hidden': 'true' }),
              badgeText),
            showGoStrategy
              ? h('button', {
                type: 'button',
                className: 'dsh-dcp-btn dsh-dcp-btn-quiet dsh-dcp-btn-sm',
                'data-testid': 'dcp-coexist-go-strategy',
                onClick: handleGoStrategy,
              }, tr('coexistGoStrategy'))
              : null,
          ),
        ),
        h('dl', { className: 'dsh-dcp-kv dsh-dcp-kv-coexist' },
          h('div', { className: 'dsh-dcp-kv-row' },
            h('dt', null, tr('coexistAutoLabel')),
            h('dd', { className: 'dsh-dcp-coexist-status', 'data-coexist-auto': coexist.auto, 'data-compact-engine': coexist.compactEngine },
              h('span', { className: `dsh-dcp-state ${stateTone}` },
                h('span', { className: 'dsh-dcp-dot', 'aria-hidden': 'true' }),
                autoText)),
          ),
          h('div', { className: 'dsh-dcp-kv-row' },
            h('dt', null, tr('coexistCompactLabel')),
            h('dd', { 'data-coexist-compact': coexist.compactEngine || 'unknown' }, compactNode),
          ),
          officialKey
            ? h('div', { className: 'dsh-dcp-kv-row' },
              h('dt', null, tr('coexistOfficialAutoLabel')),
              h('dd', { 'data-coexist-official-auto': coexist.officialAuto }, tr(officialKey)),
            )
            : null,
          mountKey
            ? h('div', { className: 'dsh-dcp-kv-row' },
              h('dt', null, tr('coexistMountLabel')),
              h('dd', { 'data-coexist-mount': resolvedMount }, tr(mountKey)),
            )
            : null,
        ),
        )
      })()
      const statsErrorMsg = stats && stats.error ? stats.error : ''
      const errorText = formatTemplate(tr('statsLoadFailed'), { msg: statsErrorMsg || tr('statsUnknownError') })
      const showTopRefresh = statsStatus === 'ready' || statsStatus === 'loading'
      const staleText = tr('statsStaleNotice')

      const metricCard = (labelKey, value) => h('div', { className: 'dsh-dcp-metric-card' },
        h('p', { className: 'dsh-dcp-metric-label' }, tr(labelKey)),
        h('p', { className: 'dsh-dcp-metric-value' }, value),
      )

      const staleBanner = statsStatus === 'stale'
        ? h('div', { className: 'dsh-dcp-stale-banner', role: 'alert' },
          h('svg', {
            width: 15,
            height: 15,
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.5,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
            h('path', { d: 'M8 2.2 14 13H2L8 2.2z' }),
            h('path', { d: 'M8 6.4v3.2M8 11.4h.01' }),
          ),
          h('span', null, staleText),
          h('button', {
            ref: staleRetryBtnRef,
            type: 'button',
            className: 'dsh-dcp-btn dsh-dcp-btn-sm',
            'data-testid': 'dcp-stats-retry',
            onClick: refreshFromContext,
          }, tr('statsRetry')),
        )
        : null

      const statsBody = (() => {
        if (statsStatus === 'loading') {
          return h('div', { className: 'dsh-dcp-card dsh-dcp-state-card', 'data-stats-state': 'loading', role: 'status' },
            h('p', { className: 'dsh-dcp-state-msg' }, tr('statsLoading')),
            h('div', { className: 'dsh-dcp-skeleton', 'aria-hidden': 'true' },
              h('span'), h('span'), h('span'),
            ),
          )
        }
        if (statsStatus === 'empty') {
          return h('div', { className: 'dsh-dcp-card dsh-dcp-state-card', 'data-stats-state': 'empty' },
            h('p', { ref: stateTitleRef, tabIndex: -1, className: 'dsh-dcp-state-title' }, tr('statsEmptyTitle')),
            h('p', { className: 'dsh-dcp-state-msg' }, tr('statsEmptyDesc')),
            h('div', { className: 'dsh-dcp-state-actions' },
              h('button', {
                ref: reloadBtnRef,
                type: 'button',
                className: 'dsh-dcp-btn',
                'data-testid': 'dcp-stats-reload',
                onClick: refreshFromContext,
              }, tr('statsReload')),
            ),
          )
        }
        if (statsStatus === 'failed') {
          return h('div', { className: 'dsh-dcp-card dsh-dcp-state-card', 'data-stats-state': 'failed' },
            h('p', { ref: stateTitleRef, tabIndex: -1, className: 'dsh-dcp-state-title' }, errorText),
            h('p', { className: 'dsh-dcp-state-msg' }, tr('statsLoadFailedHint')),
            h('div', { className: 'dsh-dcp-state-actions' },
              h('button', {
                ref: retryBtnRef,
                type: 'button',
                className: 'dsh-dcp-btn',
                'data-testid': 'dcp-stats-retry',
                onClick: refreshFromContext,
              }, tr('statsRetry')),
            ),
          )
        }
        if (statsStatus === 'unavailable') {
          return h('div', { className: 'dsh-dcp-card dsh-dcp-state-card', 'data-stats-state': 'unavailable' },
            h('p', { className: 'dsh-dcp-state-msg' }, tr('statsUnavailable')),
          )
        }
        if ((statsStatus === 'ready' || statsStatus === 'stale') && statsData) {
          return h('div', { className: 'dsh-dcp-status-ready', 'data-stats-state': statsStatus },
            h('div', { className: 'dsh-dcp-metrics' },
              metricCard('statsCompactions', formatNumber(statsData.compactions)),
              metricCard('statsShadowed', formatNumber(statsData.shadowedTokens)),
              metricCard('statsPruned', `${formatNumber(statsData.prunedTools)} / ${formatNumber(statsData.prunedTokens)}`),
            ),
            coexistCard,
            h('section', { className: 'dsh-dcp-card' },
              h('div', { className: 'dsh-dcp-card-head' },
                h('h2', { className: 'dsh-dcp-card-title' }, tr('statsSessions')),
              ),
              perSession.length === 0
                ? h('p', { className: 'dsh-dcp-state-msg dsh-dcp-muted' }, tr('statsSessionsEmpty'))
                : h('ul', { className: 'dsh-dcp-session-list' },
                  perSession.slice(0, 8).map((item, index) => h('li', {
                    key: item && item.id !== undefined ? String(item.id) : `session-${index}`,
                    className: 'dsh-dcp-session-badge',
                  }, `${item && item.id !== undefined ? item.id : '?'} · ${item && item.compactions !== undefined ? item.compactions : 0}× · ~${formatNumber(item && item.shadowedTokens)}`)),
                ),
              perSession.length > 8
                ? h('p', { className: 'dsh-dcp-hint dsh-dcp-session-overflow' },
                  formatTemplate(tr('statsSessionsOverflow'), { count: perSession.length - 8 }))
                : null,
              h('dl', { className: 'dsh-dcp-kv dsh-dcp-detail-kv' },
                h('div', { className: 'dsh-dcp-kv-row' },
                  h('dt', null, tr('statsLastAt')),
                  h('dd', null, statsData.lastAt
                    ? new Date(statsData.lastAt).toLocaleString()
                    : tr('statsNever')),
                ),
              ),
            ),
          )
        }
        return null
      })()

      const displayCard = h('div', { className: 'dsh-dcp-card dsh-dcp-display-card' },
        h('div', { className: 'dsh-dcp-field-list' },
          switchField('showInSidebar', 'showInSidebar', 'showInSidebarHint'),
        ),
      )

      const statusSection = h('section', {
        className: 'dsh-dcp-tabpanel',
        role: 'tabpanel',
        id: 'dsh-dcp-panel-status',
        'data-tab-panel': 'status',
        'aria-labelledby': 'dsh-dcp-tab-status',
        'data-section': 'stats',
        hidden: activeTab !== 'status' ? true : undefined,
      },
        showTopRefresh
          ? h('div', { className: 'dsh-dcp-status-top' },
            h('div', { className: 'dsh-dcp-status-toolbar' },
              h('button', {
                ref: refreshBtnRef,
                type: 'button',
                className: 'dsh-dcp-btn dsh-dcp-btn-sm',
                'aria-disabled': statsStatus === 'loading' ? 'true' : undefined,
                'data-testid': 'dcp-stats-refresh',
                onClick: handleTopRefresh,
              }, statsStatus === 'loading' ? tr('statsRefreshing') : tr('statsRefresh')),
            ),
          )
          : null,
        staleBanner,
        displayCard,
        statsBody,
      )

      const presetsSection = h('section', { className: 'dsh-dcp-card', 'data-section': 'presets' },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('presetsTitle')),
        ),
        h('div', { className: 'dsh-dcp-presets' },
          [
            ['recommended', 'presetRecommended', 'presetRecommendedHint'],
            ['aggressive', 'presetAggressive', 'presetAggressiveHint'],
            ['conservative', 'presetConservative', 'presetConservativeHint'],
          ].map(([key, nameKey, hintKey]) => h('button', {
            key,
            type: 'button',
            className: 'dsh-dcp-preset-btn',
            'data-preset': key,
            disabled: !writable,
            onClick: () => applyPreset(key),
          },
            h('span', { className: 'dsh-dcp-preset-name' }, tr(nameKey)),
            h('span', { className: 'dsh-dcp-preset-hint' }, tr(hintKey)),
          )),
        ),
      )

      const isManualMode = draft.mode === 'manual'
      const triggersSection = h('section', { className: 'dsh-dcp-card', 'data-section': 'triggers' },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('sectionTriggers')),
        ),
        h('p', { className: 'dsh-dcp-card-desc' }, tr('sectionTriggersDesc')),
        h('div', { className: 'dsh-dcp-field-list' },
          segField('mode', 'mode', 'modeHint', [
            { value: 'auto', labelKey: 'modeAuto' },
            { value: 'manual', labelKey: 'modeManual' },
          ]),
          isManualMode
            ? h('div', { className: 'dsh-dcp-notice is-warn', role: 'status', 'data-mode-manual-notice': '' },
              h('svg', {
                width: 15,
                height: 15,
                viewBox: '0 0 16 16',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                'aria-hidden': 'true',
              },
              h('path', { d: 'M8 2.2 14 13H2L8 2.2z' }),
              h('path', { d: 'M8 6.4v3.2M8 11.4h.01' }),
              ),
              h('span', null, tr('modeManualNotice')),
            )
            : null,
          numberField('thresholdRatio', 'thresholdRatio', 'thresholdRatioHint', { ratio: true, min: 0.05, max: 1, step: 0.05, muted: isManualMode }),
          numberField('headroomTokens', 'headroomTokens', 'headroomTokensHint', { min: 0, step: 1024, muted: isManualMode }),
          numberField('retainRatio', 'retainRatio', 'retainRatioHint', { min: 0, max: 0.95, step: 0.01 }),
          numberField('retainTokens', 'retainTokens', 'retainTokensHint', {
            min: 0,
            step: 512,
            placeholder: tr('retainTokensPlaceholder'),
          }),
          numberField('roundInterval', 'roundInterval', 'roundIntervalHint', { min: 0, step: 1, muted: isManualMode }),
          segField('onModelSwitch', 'onModelSwitch', 'onModelSwitchHint', [
            { value: 'notice', labelKey: 'switchNotice' },
            { value: 'auto', labelKey: 'switchAuto' },
            { value: 'off', labelKey: 'switchOff' },
          ], { muted: isManualMode }),
          numberField('modelSwitchMinTokens', 'modelSwitchMinTokens', 'modelSwitchMinTokensHint', {
            min: 0,
            step: 1024,
            disabled: !writable || draft.onModelSwitch === 'off',
            muted: isManualMode || draft.onModelSwitch === 'off',
          }),
        ),
      )

      const pruningSection = h('section', { className: 'dsh-dcp-card', 'data-section': 'pruning' },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('sectionPruning')),
        ),
        h('p', { className: 'dsh-dcp-card-desc' }, tr('sectionPruningDesc')),
        h('div', { className: 'dsh-dcp-field-list' },
          switchField('pruneBeforeCompact', 'pruneBeforeCompact', 'pruneBeforeCompactHint'),
          switchField('dedup', 'dedup', 'dedupHint'),
          switchField('purgeErrors', 'purgeErrors', 'purgeErrorsHint'),
          buildFieldRow({
            fieldKey: 'purgeErrorTurns',
            label: tr('purgeErrorTurns'),
            desc: tr('purgeErrorTurnsHint'),
            error: validation.errors.purgeErrorTurns,
            labelable: true,
            control: numberInput('purgeErrorTurns', { min: 0, step: 1 }),
            hidden: !draft.purgeErrors,
          }),
          segField('language', 'language', 'languageHint', [
            { value: 'zh', labelKey: 'langZh' },
            { value: 'en', labelKey: 'langEn' },
          ]),
          segField('uiLanguage', 'uiLanguage', 'uiLanguageHint', [
            { value: 'auto', labelKey: 'uiLanguageAuto' },
            { value: 'zh', labelKey: 'langZh' },
            { value: 'en', labelKey: 'langEn' },
            { value: 'ru', labelKey: 'langRu' },
          ]),
          segField('tokenEstimate', 'tokenEstimate', 'tokenEstimateHint', [
            { value: 'cjk', labelKey: 'estimateCjk' },
            { value: 'ascii', labelKey: 'estimateAscii' },
          ]),
          switchField('notice', 'notice', 'noticeHint'),
        ),
      )

      const densitySection = h('section', { className: 'dsh-dcp-card', 'data-section': 'density' },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('sectionDensity')),
        ),
        h('p', { className: 'dsh-dcp-card-desc' }, tr('sectionDensityDesc')),
        h('div', { className: 'dsh-dcp-field-list' },
          numberField('maxItems', 'maxItems', 'maxItemsHint', { min: 1, step: 1 }),
          numberField('maxItemChars', 'maxItemChars', 'maxItemCharsHint', { min: 1, step: 1 }),
          numberField('maxSummaryTokens', 'maxSummaryTokens', 'maxSummaryTokensHint', { min: 1, step: 1 }),
          tagField('protectedTools', 'protectedTools', 'protectedToolsHint', 'protectedToolsPlaceholder'),
          tagField('protectedFilePatterns', 'protectedFilePatterns', 'protectedFilePatternsHint', 'protectedFilePlaceholder'),
        ),
      )

      const advancedSection = h('section', { className: 'dsh-dcp-card', 'data-section': 'advanced' },
        h('div', { className: 'dsh-dcp-card-head' },
          h('h2', { className: 'dsh-dcp-card-title' }, tr('sectionAdvanced')),
        ),
        h('p', { className: 'dsh-dcp-card-desc' }, tr('sectionAdvancedDesc')),
        h('div', { className: 'dsh-dcp-field-list' },
          numberField('maxOverflowRetries', 'maxOverflowRetries', null, { min: 0, step: 1, hasDesc: false }),
        ),
      )

      const strategyPanel = h('div', {
        className: 'dsh-dcp-tabpanel-stack',
        role: 'tabpanel',
        id: 'dsh-dcp-panel-strategy',
        'data-tab-panel': 'strategy',
        'aria-labelledby': 'dsh-dcp-tab-strategy',
        hidden: activeTab !== 'strategy' ? true : undefined,
      },
        h('div', { className: 'dsh-dcp-tabpanel' }, presetsSection, triggersSection, pruningSection),
      )

      const protectPanel = h('div', {
        className: 'dsh-dcp-tabpanel-stack',
        role: 'tabpanel',
        id: 'dsh-dcp-panel-protect',
        'data-tab-panel': 'protect',
        'aria-labelledby': 'dsh-dcp-tab-protect',
        hidden: activeTab !== 'protect' ? true : undefined,
      },
        h('div', { className: 'dsh-dcp-tabpanel' }, densitySection, advancedSection),
      )

      const tabs = h('div', { className: 'dsh-dcp-tabsbar', ref: tabsbarRef },
        h('div', { className: 'dsh-dcp-tabsbar-inner', ref: tabsInnerRef },
          header || null,
          h('div', { className: 'dsh-dcp-tabs', role: 'tablist' },
            [
              ['status', 'tabStatus'],
              ['strategy', 'tabStrategy'],
              ['protect', 'tabProtect'],
            ].map(([key, labelKey]) => {
              const active = activeTab === key
              return h('button', {
                key,
                id: `dsh-dcp-tab-${key}`,
                ref: (el) => {
                  if (tabRefs.current) tabRefs.current[key] = el
                },
                type: 'button',
                role: 'tab',
                className: `dsh-dcp-tab${active ? ' is-active' : ''}`,
                'aria-selected': active ? 'true' : 'false',
                'aria-controls': `dsh-dcp-panel-${key}`,
                tabIndex: active ? 0 : -1,
                onClick: () => setActiveTab(key),
                onKeyDown: (e) => handleTabKey(e, key),
              }, tr(labelKey))
            }),
          ),
        ),
      )

      let tone = 'neutral'
      let statusText
      if (!writable) {
        statusText = tr('readOnly')
      } else if (savePhase === 'saved') {
        statusText = tr('saved')
        tone = 'ok'
      } else if (savePhase === 'error') {
        statusText = saveError
        tone = 'err'
      } else if (hasErrors) {
        statusText = tr('errFixValidation')
      } else if (dirtyCount > 0) {
        statusText = formatTemplate(tr('dirtyHint'), { count: dirtyCount })
      } else {
        statusText = tr('cleanHint')
      }

      const saveBar = h('div', { ref: savebarRef, className: 'dsh-dcp-savebar', 'data-footer': 'save' },
        h('div', { className: 'dsh-dcp-savebar-inner' },
          h('p', {
            className: 'dsh-dcp-save-status',
            role: 'status',
            'aria-live': 'polite',
            'data-tone': tone,
            tabIndex: -1,
            ref: statusRef,
          }, statusText),
          h('div', { className: 'dsh-dcp-save-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-dcp-btn dsh-dcp-btn-quiet',
              disabled: !writable,
              'data-testid': 'dcp-reset-defaults',
              onClick: handleResetDefaults,
            }, tr('resetDefaults')),
            dirtyCount > 0
              ? h('button', {
                type: 'button',
                className: 'dsh-dcp-btn',
                disabled: !writable || savePhase === 'saving',
                'data-testid': 'dcp-discard',
                onClick: handleDiscard,
              }, tr('discard'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-dcp-btn dsh-dcp-btn-primary',
              disabled: !writable || hasErrors || dirtyCount === 0 || savePhase === 'saving',
              'data-testid': 'dcp-save',
              onClick: () => { void handleSave() },
            }, savePhase === 'saving' ? tr('saving') : tr('save')),
          ),
        ),
      )

      return h('div', { ref: pageRootRef, tabIndex: -1, className: 'dsh-dcp-cfg', 'data-dcp-config-page': '' },
        tabs,
        h('div', { className: 'dsh-dcp-content' },
          statusSection,
          strategyPanel,
          protectPanel,
        ),
        saveBar,
      )
    }

    /** Wrapper that binds a live `configForms` entry when rendered without `props.form`. */
    function LiveConfigHost({ ctx, t, providedForm, live, header }) {
      const hostT = translatorOf(t)
      const { form, snapshot } = useConfigSnapshot(ctx, providedForm, live)
      const tr = resolveUiTranslator(uiLanguageOfSnapshot(snapshot), hostT)
      const [loadTimedOut, setLoadTimedOut] = useState(false)

      useEffect(() => {
        setLoadTimedOut(false)
      }, [form])

      const hasSnapshot = Boolean(snapshot)
      useEffect(() => {
        if (!form || hasSnapshot) {
          if (hasSnapshot) setLoadTimedOut(false)
          return undefined
        }
        const timer = setTimeout(() => setLoadTimedOut(true), FORM_LOAD_TIMEOUT_MS)
        return () => clearTimeout(timer)
      }, [form, hasSnapshot])

      if (!form) {
        return h('p', { className: 'dsh-dcp-unavailable', 'data-dcp-config-unavailable': '' }, tr('unavailable'))
      }
      if (!snapshot) {
        if (loadTimedOut) {
          return h('p', { className: 'dsh-dcp-unavailable', 'data-dcp-config-unavailable': '' }, tr('unavailable'))
        }
        return h('div', { className: 'dsh-dcp-card dsh-dcp-state-card', 'data-dcp-config-loading': '', role: 'status' },
          h('p', { className: 'dsh-dcp-state-msg' }, tr('formLoading')),
          h('div', { className: 'dsh-dcp-skeleton', 'aria-hidden': 'true' },
            h('span'), h('span'), h('span'),
          ),
        )
      }
      const connection = ctx && typeof ctx.get === 'function' ? ctx.get('connection') : undefined
      return h(DcpConfigPage, {
        t: tr,
        state: snapshot,
        mutate: (ops, revision) => (typeof form.mutate === 'function' ? form.mutate(ops, revision) : false),
        connection,
        header,
      })
    }

    /** Sidebar entry icon matching icon.svg's compression chevrons and stacked bars. */
    function DcpPanelIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 16
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'm9.5 3.5 2.5 2.5 2.5-2.5' }),
        h('path', { d: 'm9.5 20.5 2.5-2.5 2.5 2.5' }),
        h('path', { d: 'M4.5 9h15' }),
        h('path', { d: 'M7 12h10' }),
        h('path', { d: 'M4.5 15h15' }),
      )
    }

    /** Embedded settings view rendered inside Plugin Detail `设置` tab (no duplicate title or scroll container). */
    function DcpPluginConfig({ ctx, t, form }) {
      const tr = translatorOf(t)
      return h('div', { className: 'dsh-dcp-embedded', 'data-dcp-plugin-config': '' },
        h(LiveConfigHost, { ctx, t: tr, providedForm: form, header: null }),
      )
    }

    /** Standalone panel opened from the left sidebar navigation entry. */
    function DcpSidebarPanel({ ctx, t }) {
      const hostT = translatorOf(t)
      const live = useConfigSnapshot(ctx, undefined)
      const tr = resolveUiTranslator(uiLanguageOfSnapshot(live.snapshot), hostT)
      const header = h('header', { className: 'dsh-dcp-panel-head' },
        h('h1', { className: 'dsh-dcp-panel-title' }, tr('panelTitle')),
        h('p', { className: 'dsh-dcp-panel-desc' }, tr('panelDesc')),
      )
      return h('div', { className: 'dsh-dcp-panel', 'data-dcp-sidebar-panel': '' },
        h(LiveConfigHost, { ctx, t: hostT, providedForm: live.form, live, header }),
      )
    }

    const inject = ['slots', 'locale']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-dcp: dictionaries')

      if (typeof document !== 'undefined') {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute(STYLE_ATTR, PACKAGE_NAME)
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'dsh-dcp: config page styles')
      }

      const PluginConfig = (props) => h(DcpPluginConfig, {
        ctx,
        t: typeof props?.t === 'function' ? props.t : t,
        form: props?.form,
      })

      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE_NAME,
        locale: NS,
      }, PluginConfig)), 'dsh-dcp: plugin bundle config')

      const SidebarPanel = (props) => h(DcpSidebarPanel, {
        ctx,
        t: typeof props.t === 'function' ? props.t : t,
      })

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, SidebarPanel)), 'dsh-dcp: main panel')

      ctx.effect(() => {
        let active = true
        let sidebarMounted = false
        let sidebarMountedLang = null
        let disposeSidebar = null
        let attachedForm = null
        let unsubForm = null
        let disposeInject = null

        const labelForLang = (lang) => {
          if (lang === 'zh' || lang === 'en' || lang === 'ru') {
            const tr = resolveUiTranslator(lang, null)
            return () => tr('panelLabel')
          }
          return () => ctx.locale.bind(NS)('panelLabel')
        }

        const mountSidebar = (lang) => {
          if (!active || sidebarMounted) return
          sidebarMounted = true
          sidebarMountedLang = lang
          disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 45,
            label: labelForLang(lang),
            locale: NS,
          }, DcpPanelIcon))
        }

        const unmountSidebar = () => {
          if (!sidebarMounted) return
          sidebarMounted = false
          sidebarMountedLang = null
          const dispose = disposeSidebar
          disposeSidebar = null
          if (typeof dispose === 'function') dispose()
        }

        const syncSidebar = (snapshot) => {
          if (!active) return
          if (!shouldShowSidebar(snapshot)) {
            unmountSidebar()
            return
          }
          const lang = uiLanguageOfSnapshot(snapshot)
          if (sidebarMounted && sidebarMountedLang !== lang) unmountSidebar()
          if (!sidebarMounted) mountSidebar(lang)
        }

        const attachForm = (form) => {
          if (!active || !form || form === attachedForm) return
          if (typeof unsubForm === 'function') {
            unsubForm()
            unsubForm = null
          }
          attachedForm = form
          syncSidebar(readFormSnapshot(form))
          if (typeof form.subscribe === 'function') {
            unsubForm = form.subscribe(() => {
              if (!active) return
              syncSidebar(readFormSnapshot(form))
            })
          }
        }

        const initialForm = configFormOf(ctx)
        if (initialForm) {
          attachForm(initialForm)
        } else {
          // Fail open while configForms is absent or loading.
          syncSidebar(undefined)
        }

        if (typeof ctx.inject === 'function') {
          disposeInject = ctx.inject(['configForms'], (scope) => {
            if (!active) return
            const nextForm = configFormOf(scope) || configFormOf(ctx)
            if (nextForm) attachForm(nextForm)
          })
        }

        return () => {
          active = false
          if (typeof unsubForm === 'function') {
            unsubForm()
            unsubForm = null
          }
          if (typeof disposeInject === 'function') {
            disposeInject()
            disposeInject = null
          }
          unmountSidebar()
        }
      }, 'dsh-dcp: sidebar entry')
    }

    return {
      inject,
      apply,
      __test: {
        PACKAGE_NAME,
        ENTRY_ID,
        PANEL_ID,
        NS,
        DEFAULTS,
        PRESETS,
        dictionaries,
        normalizeConfig,
        numericInputsOf,
        validateDraft,
        diffOps,
        DcpConfigPage,
        LiveConfigHost,
        DcpPanelIcon,
        DcpPluginConfig,
        DcpSidebarPanel,
        shouldShowSidebar,
        resolveUiTranslator,
        uiLanguageOfSnapshot,
        STATS_RPC_TIMEOUT_MS,
        FORM_LOAD_TIMEOUT_MS,
      },
    }
  },
})
