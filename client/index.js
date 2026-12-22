/**
 * dsh-dcp, browser half (serves both Web and Desktop via dsh-client-modules).
 *
 * Registers configuration views on the Plugins page:
 * - `plugins.bundle.config` keyed `@aiwayds/dsh-dcp` (shown on the bundle detail page)
 * - `plugins.row.config` keyed `@aiwayds/dsh-dcp#dsh-dcp` (summary + row config page)
 *
 * All editable keys are `.volatile()` on the host `DcpEngine.Config`, so saving
 * submits a single revision-fenced `form.mutate(ops, revision)` and takes effect
 * immediately without remounting the engine or restarting dsh.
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

    let HostSwitch = null
    let HostButton = null
    try {
      const uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives')
      if (uiPrimitives && typeof uiPrimitives.Switch === 'function') HostSwitch = uiPrimitives.Switch
      if (uiPrimitives && typeof uiPrimitives.Button === 'function') HostButton = uiPrimitives.Button
    } catch (_missingPrimitives) {
      /* unit tests and minimal shells run without ui-primitives */
    }

    const PACKAGE_NAME = '@aiwayds/dsh-dcp'
    const ENTRY_ID = 'dsh-dcp'
    const PANEL_ID = 'dsh-dcp'
    const ROW_KEY = `${PACKAGE_NAME}#${ENTRY_ID}`
    const NS = 'dshDcp'
    const STATS_RPC_METHOD = 'dsh-dcp/stats'
    const STYLE_ATTR = 'data-plugin'

    const DEFAULT_PROTECTED_TOOLS = ['write', 'edit', 'apply_patch']

    const DEFAULTS = Object.freeze({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      retainRatio: 0.16,
      retainTokens: undefined,
      compactionRetries: 1,
      maxOverflowRetries: 1,
      dedup: true,
      purgeErrors: true,
      pruneBeforeCompact: true,
      purgeErrorTurns: 4,
      maxItems: 10,
      maxItemChars: 200,
      maxSummaryTokens: 2048,
      language: 'en',
      tokenEstimate: 'cjk',
      protectedTools: DEFAULT_PROTECTED_TOOLS,
      protectedFilePatterns: [],
      roundInterval: 50,
      notice: false,
      onModelSwitch: 'notice',
      modelSwitchMinTokens: 32768,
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
      }),
    })

    const ARRAY_KEYS = new Set(['protectedTools', 'protectedFilePatterns'])
    const BOOLEAN_KEYS = new Set(['dedup', 'purgeErrors', 'pruneBeforeCompact', 'notice'])
    const ENUM_KEYS = new Set(['language', 'tokenEstimate', 'onModelSwitch'])
    const NUMBER_KEYS = [
      'thresholdRatio',
      'headroomTokens',
      'retainRatio',
      'retainTokens',
      'compactionRetries',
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
        summaryLine: '零 LLM 确定性压缩 · 阈值 {threshold}% · 轮数 {round} · 摘要 {lang} · 剪枝{prune}',
        pruneOn: '开',
        pruneOff: '关',
        roundOff: '关',
        statsTitle: '运行统计',
        statsRefresh: '刷新',
        statsRefreshing: '刷新中…',
        statsUnavailable: '当前环境未连接实时统计接口（配置仍可正常保存）。',
        statsCompactions: '压缩次数',
        statsShadowed: '已压历史 Tokens',
        statsPruned: '已剪枝工具 / Tokens',
        statsAvoided: '节省 LLM 摘要调用',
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
        sectionAdvancedDesc: '继承自 compaction-basic 的压力与溢出重试参数。',
        compactionRetries: '压力压缩重试次数 (compactionRetries)',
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
      },
      en: {
        panelLabel: 'DCP',
        panelTitle: 'dsh-dcp Context Pruning',
        panelDesc: 'Deterministic zero-LLM compaction & surface pruning; saved edits apply immediately without restart.',
        summaryLine: 'Zero-LLM compaction · threshold {threshold}% · round {round} · lang {lang} · prune {prune}',
        pruneOn: 'on',
        pruneOff: 'off',
        roundOff: 'off',
        statsTitle: 'Live stats',
        statsRefresh: 'Refresh',
        statsRefreshing: 'Refreshing…',
        statsUnavailable: 'Live stats RPC is unavailable in this environment (settings can still be saved).',
        statsCompactions: 'Compactions',
        statsShadowed: 'Shadowed tokens',
        statsPruned: 'Pruned tools / tokens',
        statsAvoided: 'LLM calls avoided',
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
        sectionAdvancedDesc: 'Pressure and overflow retry limits inherited from compaction-basic.',
        compactionRetries: 'Compaction retries (compactionRetries)',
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
      },
    }

    const CSS = `
.dsh-dcp-cfg {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary, #1f2329);
  font-size: 13px;
  line-height: 1.5;
  padding: 4px 0 8px;
  max-width: 820px;
}
.dsh-dcp-card {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform, rgba(127, 127, 127, 0.06)));
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2)));
  border-radius: var(--dsw-radius-md, 10px);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh-dcp-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-dcp-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-dcp-desc {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.9));
}
.dsh-dcp-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}
.dsh-dcp-metric {
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.14));
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-dcp-metric-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.8));
}
.dsh-dcp-metric-value {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-dcp-sessions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh-dcp-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-dcp-presets {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
}
.dsh-dcp-preset-btn {
  text-align: left;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.dsh-dcp-preset-btn:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  background: var(--dsw-alias-bg-layer-3, rgba(59, 130, 246, 0.06));
}
.dsh-dcp-preset-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.dsh-dcp-preset-name {
  font-size: 13px;
  font-weight: 600;
}
.dsh-dcp-preset-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.8));
}
.dsh-dcp-field {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 8px 0;
  border-top: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.12));
}
.dsh-dcp-field:first-of-type {
  border-top: none;
  padding-top: 2px;
}
.dsh-dcp-field-col {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}
.dsh-dcp-field-meta {
  flex: 1 1 auto;
  min-width: 0;
}
.dsh-dcp-label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-dcp-hint {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.85));
}
.dsh-dcp-err {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.dsh-dcp-control {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-dcp-input {
  width: 140px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  outline: none;
}
.dsh-dcp-input:focus {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dsh-dcp-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #e5484d);
}
.dsh-dcp-input-wide {
  flex: 1 1 auto;
  width: auto;
  min-width: 180px;
}
.dsh-dcp-range {
  width: 130px;
  accent-color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dsh-dcp-seg {
  display: inline-flex;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  border-radius: var(--dsw-radius-sm, 6px);
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dsh-dcp-seg-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-dcp-seg-btn[data-active="true"] {
  background: var(--dsw-alias-state-business-primary, #3b82f6);
  color: #ffffff;
  font-weight: 500;
}
.dsh-dcp-seg-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.dsh-dcp-switch {
  position: relative;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  border: none;
  padding: 2px;
  background: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.4));
  cursor: pointer;
  transition: background 0.15s ease;
}
.dsh-dcp-switch[aria-checked="true"] {
  background: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dsh-dcp-switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-dcp-switch-thumb {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  transition: transform 0.15s ease;
}
.dsh-dcp-switch[aria-checked="true"] .dsh-dcp-switch-thumb {
  transform: translateX(16px);
}
.dsh-dcp-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.dsh-dcp-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
}
.dsh-dcp-tag-rm {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, inherit);
  cursor: pointer;
  padding: 0;
  font-size: 13px;
  line-height: 1;
}
.dsh-dcp-tag-rm:hover {
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.dsh-dcp-tag-add {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.dsh-dcp-btn {
  padding: 6px 12px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-dcp-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-dcp-btn-primary {
  background: var(--dsw-alias-state-business-primary, #3b82f6);
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  color: #ffffff;
}
.dsh-dcp-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-dcp-details-toggle {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dsh-dcp-footer {
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform, #f5f6f8));
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08);
}
.dsh-dcp-status {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-dcp-status[data-tone="ok"] {
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.dsh-dcp-status[data-tone="err"] {
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.dsh-dcp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-dcp-muted {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.8));
}
.dsh-dcp-grid-3 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}
.dsh-dcp-mini-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-dcp-mini-field .dsh-dcp-input {
  width: 100%;
  box-sizing: border-box;
}
.dsh-dcp-panel {
  height: 100%;
  overflow-y: auto;
  padding: 28px 32px 48px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.dsh-dcp-panel-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 820px;
}
.dsh-dcp-panel-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-dcp-panel-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.9));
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
      if (a.length !== b.length) return false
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
        compactionRetries: typeof src.compactionRetries === 'number' && Number.isInteger(src.compactionRetries) && src.compactionRetries >= 0
          ? src.compactionRetries
          : DEFAULTS.compactionRetries,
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

    /** Validate a draft + raw numeric inputs, returning `{ errors, parsed }`. */
    function validateDraft(draft, numInputs, t) {
      const errors = {}
      const parsed = { ...draft }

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
      parseNum('compactionRetries', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      parseNum('maxOverflowRetries', { min: 0, integer: true, errorKey: 'errNonNegInt' })
      parseNum('purgeErrorTurns', { min: 0, integer: true, errorKey: 'errNonNegInt' })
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
      return n.toLocaleString()
    }

    /** Toggle switch using host primitive when available, native accessible switch otherwise. */
    function ToggleSwitch({ checked, disabled, label, onChange, testId }) {
      if (HostSwitch) {
        return h(HostSwitch, {
          checked,
          disabled,
          'aria-label': label,
          'data-testid': testId,
          onChange: (next) => {
            if (typeof next === 'boolean') onChange(next)
            else onChange(!checked)
          },
        })
      }
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled,
        'data-testid': testId,
        className: 'dsh-dcp-switch',
        onClick: () => { if (!disabled) onChange(!checked) },
      }, h('span', { className: 'dsh-dcp-switch-thumb' }))
    }

    /** Button using host primitive when available, native button otherwise. */
    function ActionButton({ variant, disabled, onClick, children, type, ariaLabel, testId }) {
      const cls = variant === 'primary'
        ? 'dsh-dcp-btn dsh-dcp-btn-primary'
        : variant === 'ghost'
          ? 'dsh-dcp-btn dsh-dcp-btn-ghost'
          : 'dsh-dcp-btn'
      if (HostButton) {
        return h(HostButton, {
          variant: variant === 'primary' ? 'primary' : variant === 'ghost' ? 'ghost' : 'outline',
          size: 'sm',
          type: type || 'button',
          disabled,
          'aria-label': ariaLabel,
          'data-testid': testId,
          onClick,
        }, children)
      }
      return h('button', {
        type: type || 'button',
        disabled,
        'aria-label': ariaLabel,
        'data-testid': testId,
        className: cls,
        onClick,
      }, children)
    }

    /** Tag/chip editor for string lists (protectedTools, protectedFilePatterns). */
    function TagEditor({ values, placeholder, disabled, onChange, t, extraAction }) {
      const [input, setInput] = useState('')
      const commit = () => {
        const parts = input.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
        if (parts.length === 0) return
        const next = [...values]
        for (const p of parts) {
          if (!next.includes(p)) next.push(p)
        }
        onChange(next)
        setInput('')
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { className: 'dsh-dcp-tags' },
          values.length === 0
            ? h('span', { className: 'dsh-dcp-muted' }, t('emptyTags'))
            : values.map((tag) => h('span', { key: tag, className: 'dsh-dcp-tag' },
              h('span', null, tag),
              h('button', {
                type: 'button',
                disabled,
                className: 'dsh-dcp-tag-rm',
                'aria-label': formatTemplate(t('removeTag'), { tag }),
                onClick: () => onChange(values.filter((item) => item !== tag)),
              }, '×'),
            )),
        ),
        h('div', { className: 'dsh-dcp-tag-add' },
          h('input', {
            type: 'text',
            value: input,
            disabled,
            placeholder,
            className: 'dsh-dcp-input dsh-dcp-input-wide',
            onChange: (e) => setInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                commit()
              }
            },
          }),
          h(ActionButton, { disabled: disabled || input.trim().length === 0, onClick: commit }, t('addTag')),
          extraAction || null,
        ),
      )
    }

    /** Segmented button group for small enum choices. */
    function Segmented({ value, options, disabled, onChange, name }) {
      return h('div', { className: 'dsh-dcp-seg', role: 'group', 'aria-label': name },
        options.map((opt) => h('button', {
          key: opt.value,
          type: 'button',
          disabled,
          'data-active': value === opt.value ? 'true' : 'false',
          className: 'dsh-dcp-seg-btn',
          onClick: () => { if (!disabled) onChange(opt.value) },
        }, opt.label)),
      )
    }

    /** One-line localized summary rendered on row cards / missing description fallback. */
    function renderSummary(state, t) {
      const cfg = normalizeConfig(state && state.value)
      const roundText = cfg.roundInterval > 0 ? String(cfg.roundInterval) : t('roundOff')
      return formatTemplate(t('summaryLine'), {
        threshold: Math.round(cfg.thresholdRatio * 100),
        round: roundText,
        lang: cfg.language,
        prune: cfg.pruneBeforeCompact ? t('pruneOn') : t('pruneOff'),
      })
    }

    /** Resolve the configForms entry for `dsh-dcp` when the page owner did not pass `props.form`. */
    function configFormOf(ctx) {
      const forms = ctx && typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
      return forms && typeof forms.get === 'function' ? forms.get(ENTRY_ID) : undefined
    }

    /** Full interactive configuration page shared by bundle and row slots. */
    function DcpConfigPage({ t, state, mutate, connection }) {
      const acceptedValue = state && state.value && typeof state.value === 'object' ? state.value : {}
      const writable = state ? state.writable !== false : false

      const [draft, setDraft] = useState(() => normalizeConfig(acceptedValue))
      const [numInputs, setNumInputs] = useState(() => numericInputsOf(normalizeConfig(acceptedValue)))
      const [savePhase, setSavePhase] = useState('idle') // 'idle' | 'saving' | 'saved' | 'error'
      const [saveError, setSaveError] = useState('')
      const [advancedOpen, setAdvancedOpen] = useState(false)
      const [stats, setStats] = useState({ status: 'loading', value: null })
      const acceptedKeyRef = useRef('')

      // Sync draft when the host pushes a new accepted revision (unless user is mid-edit with dirty changes).
      const serializedAccepted = JSON.stringify({ rev: state?.revision, val: acceptedValue })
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
        }
      }, [serializedAccepted])

      const fetchStats = useCallback(async () => {
        const rpc = connection && connection.rpc && typeof connection.rpc.call === 'function'
          ? connection.rpc
          : null
        if (!rpc) {
          setStats({ status: 'unavailable', value: null })
          return
        }
        setStats((prev) => ({ status: 'loading', value: prev.value }))
        try {
          const result = await rpc.call('/api', STATS_RPC_METHOD, {})
          if (result && result.ok && result.value) {
            setStats({ status: 'ok', value: result.value })
          } else {
            setStats({ status: 'unavailable', value: null })
          }
        } catch (_err) {
          setStats({ status: 'unavailable', value: null })
        }
      }, [connection])

      useEffect(() => {
        void fetchStats()
      }, [fetchStats])

      const validation = useMemo(() => validateDraft(draft, numInputs, t), [draft, numInputs, t])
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
        setSavePhase('idle')
        setSaveError('')
      }

      const applyPreset = (presetKey) => {
        const preset = PRESETS[presetKey]
        if (!preset) return
        const next = { ...draft, ...preset }
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setSavePhase('idle')
        setSaveError('')
      }

      const handleResetDefaults = () => {
        const next = normalizeConfig({})
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setSavePhase('idle')
        setSaveError('')
      }

      const handleDiscard = () => {
        const next = normalizeConfig(acceptedValue)
        setDraft(next)
        setNumInputs(numericInputsOf(next))
        setSavePhase('idle')
        setSaveError('')
      }

      const handleSave = async () => {
        if (!writable || typeof mutate !== 'function') return
        if (hasErrors) {
          setSavePhase('error')
          setSaveError(t('errFixValidation'))
          return
        }
        if (ops.length === 0) return
        setSavePhase('saving')
        setSaveError('')
        try {
          const ok = await mutate(ops, state?.revision)
          if (ok === false) {
            setSavePhase('error')
            setSaveError(t('saveFailed'))
          } else {
            setSavePhase('saved')
            void fetchStats()
          }
        } catch (err) {
          setSavePhase('error')
          setSaveError(err instanceof Error ? err.message : t('saveFailed'))
        }
      }

      const thresholdVal = Number.isFinite(Number(numInputs.thresholdRatio)) ? Number(numInputs.thresholdRatio) : draft.thresholdRatio
      const statsData = stats.value && stats.value.stats ? stats.value.stats : null
      const perSession = stats.value && Array.isArray(stats.value.perSession) ? stats.value.perSession : []

      return h('div', { className: 'dsh-dcp-cfg', 'data-dcp-config-page': '' },
        // Live Stats Card
        h('section', { className: 'dsh-dcp-card', 'data-section': 'stats' },
          h('div', { className: 'dsh-dcp-card-head' },
            h('h4', { className: 'dsh-dcp-title' }, t('statsTitle')),
            h(ActionButton, {
              disabled: stats.status === 'loading',
              onClick: () => { void fetchStats() },
              testId: 'dcp-stats-refresh',
            }, stats.status === 'loading' ? t('statsRefreshing') : t('statsRefresh')),
          ),
          statsData
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              h('div', { className: 'dsh-dcp-metrics' },
                h('div', { className: 'dsh-dcp-metric' },
                  h('span', { className: 'dsh-dcp-metric-label' }, t('statsCompactions')),
                  h('span', { className: 'dsh-dcp-metric-value' }, formatNumber(statsData.compactions)),
                ),
                h('div', { className: 'dsh-dcp-metric' },
                  h('span', { className: 'dsh-dcp-metric-label' }, t('statsShadowed')),
                  h('span', { className: 'dsh-dcp-metric-value' }, formatNumber(statsData.shadowedTokens)),
                ),
                h('div', { className: 'dsh-dcp-metric' },
                  h('span', { className: 'dsh-dcp-metric-label' }, t('statsPruned')),
                  h('span', { className: 'dsh-dcp-metric-value' }, `${formatNumber(statsData.prunedTools)} / ${formatNumber(statsData.prunedTokens)}`),
                ),
                h('div', { className: 'dsh-dcp-metric' },
                  h('span', { className: 'dsh-dcp-metric-label' }, t('statsAvoided')),
                  h('span', { className: 'dsh-dcp-metric-value' }, formatNumber(statsData.compactions)),
                ),
              ),
              perSession.length > 0
                ? h('div', { className: 'dsh-dcp-sessions' },
                  h('span', { className: 'dsh-dcp-muted' }, `${t('statsSessions')}:`),
                  perSession.slice(0, 8).map((item) => h('span', { key: item.id, className: 'dsh-dcp-badge' },
                    `${item.id} · ${item.compactions}× · ~${formatNumber(item.shadowedTokens)}`,
                  )),
                )
                : null,
              h('span', { className: 'dsh-dcp-muted' },
                `${t('statsLastAt')}: ${statsData.lastAt ? new Date(statsData.lastAt).toLocaleString() : t('statsNever')}`,
              ),
            )
            : h('p', { className: 'dsh-dcp-desc' }, t('statsUnavailable')),
        ),

        // Quick Presets Card
        h('section', { className: 'dsh-dcp-card', 'data-section': 'presets' },
          h('h4', { className: 'dsh-dcp-title' }, t('presetsTitle')),
          h('div', { className: 'dsh-dcp-presets' },
            [
              ['recommended', 'presetRecommended', 'presetRecommendedHint'],
              ['aggressive', 'presetAggressive', 'presetAggressiveHint'],
              ['conservative', 'presetConservative', 'presetConservativeHint'],
            ].map(([key, nameKey, hintKey]) => h('button', {
              key,
              type: 'button',
              disabled: !writable,
              'data-preset': key,
              className: 'dsh-dcp-preset-btn',
              onClick: () => applyPreset(key),
            },
            h('span', { className: 'dsh-dcp-preset-name' }, t(nameKey)),
            h('span', { className: 'dsh-dcp-preset-hint' }, t(hintKey)),
            )),
          ),
        ),

        // Section 1: Triggers
        h('section', { className: 'dsh-dcp-card', 'data-section': 'triggers' },
          h('div', null,
            h('h4', { className: 'dsh-dcp-title' }, t('sectionTriggers')),
            h('p', { className: 'dsh-dcp-desc' }, t('sectionTriggersDesc')),
          ),
          // thresholdRatio
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-thresholdRatio' }, t('thresholdRatio')),
              h('p', { className: 'dsh-dcp-hint' }, t('thresholdRatioHint')),
              validation.errors.thresholdRatio ? h('p', { className: 'dsh-dcp-err' }, validation.errors.thresholdRatio) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                type: 'range',
                min: 0.05,
                max: 1,
                step: 0.05,
                disabled: !writable,
                value: Math.min(1, Math.max(0.05, thresholdVal || 0.8)),
                className: 'dsh-dcp-range',
                onChange: (e) => setNumField('thresholdRatio', e.target.value),
              }),
              h('input', {
                id: 'dcp-thresholdRatio',
                'data-field': 'thresholdRatio',
                type: 'number',
                min: 0.05,
                max: 1,
                step: 0.05,
                disabled: !writable,
                'aria-invalid': validation.errors.thresholdRatio ? 'true' : 'false',
                value: numInputs.thresholdRatio,
                className: 'dsh-dcp-input',
                style: { width: '80px' },
                onChange: (e) => setNumField('thresholdRatio', e.target.value),
              }),
              h('span', { className: 'dsh-dcp-muted', style: { width: '38px', textAlign: 'right' } }, `${Math.round((thresholdVal || 0) * 100)}%`),
            ),
          ),
          // headroomTokens
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-headroomTokens' }, t('headroomTokens')),
              h('p', { className: 'dsh-dcp-hint' }, t('headroomTokensHint')),
              validation.errors.headroomTokens ? h('p', { className: 'dsh-dcp-err' }, validation.errors.headroomTokens) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                id: 'dcp-headroomTokens',
                'data-field': 'headroomTokens',
                type: 'number',
                min: 0,
                step: 1024,
                disabled: !writable,
                'aria-invalid': validation.errors.headroomTokens ? 'true' : 'false',
                value: numInputs.headroomTokens,
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField('headroomTokens', e.target.value),
              }),
            ),
          ),
          // retainRatio
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-retainRatio' }, t('retainRatio')),
              h('p', { className: 'dsh-dcp-hint' }, t('retainRatioHint')),
              validation.errors.retainRatio ? h('p', { className: 'dsh-dcp-err' }, validation.errors.retainRatio) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                id: 'dcp-retainRatio',
                'data-field': 'retainRatio',
                type: 'number',
                min: 0,
                max: 0.95,
                step: 0.01,
                disabled: !writable,
                'aria-invalid': validation.errors.retainRatio ? 'true' : 'false',
                value: numInputs.retainRatio,
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField('retainRatio', e.target.value),
              }),
            ),
          ),
          // retainTokens (optional)
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-retainTokens' }, t('retainTokens')),
              h('p', { className: 'dsh-dcp-hint' }, t('retainTokensHint')),
              validation.errors.retainTokens ? h('p', { className: 'dsh-dcp-err' }, validation.errors.retainTokens) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                id: 'dcp-retainTokens',
                'data-field': 'retainTokens',
                type: 'number',
                min: 0,
                step: 512,
                disabled: !writable,
                placeholder: t('retainTokensPlaceholder'),
                'aria-invalid': validation.errors.retainTokens ? 'true' : 'false',
                value: numInputs.retainTokens,
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField('retainTokens', e.target.value),
              }),
            ),
          ),
          // roundInterval
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-roundInterval' }, t('roundInterval')),
              h('p', { className: 'dsh-dcp-hint' }, t('roundIntervalHint')),
              validation.errors.roundInterval ? h('p', { className: 'dsh-dcp-err' }, validation.errors.roundInterval) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                id: 'dcp-roundInterval',
                'data-field': 'roundInterval',
                type: 'number',
                min: 0,
                step: 1,
                disabled: !writable,
                'aria-invalid': validation.errors.roundInterval ? 'true' : 'false',
                value: numInputs.roundInterval,
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField('roundInterval', e.target.value),
              }),
            ),
          ),
          // onModelSwitch
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('onModelSwitch')),
              h('p', { className: 'dsh-dcp-hint' }, t('onModelSwitchHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(Segmented, {
                name: 'onModelSwitch',
                value: draft.onModelSwitch,
                disabled: !writable,
                options: [
                  { value: 'notice', label: t('switchNotice') },
                  { value: 'auto', label: t('switchAuto') },
                  { value: 'off', label: t('switchOff') },
                ],
                onChange: (val) => setField('onModelSwitch', val),
              }),
            ),
          ),
          // modelSwitchMinTokens
          h('div', { className: 'dsh-dcp-field', style: draft.onModelSwitch === 'off' ? { opacity: 0.55 } : undefined },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-modelSwitchMinTokens' }, t('modelSwitchMinTokens')),
              h('p', { className: 'dsh-dcp-hint' }, t('modelSwitchMinTokensHint')),
              validation.errors.modelSwitchMinTokens ? h('p', { className: 'dsh-dcp-err' }, validation.errors.modelSwitchMinTokens) : null,
            ),
            h('div', { className: 'dsh-dcp-control' },
              h('input', {
                id: 'dcp-modelSwitchMinTokens',
                'data-field': 'modelSwitchMinTokens',
                type: 'number',
                min: 0,
                step: 1024,
                disabled: !writable || draft.onModelSwitch === 'off',
                'aria-invalid': validation.errors.modelSwitchMinTokens ? 'true' : 'false',
                value: numInputs.modelSwitchMinTokens,
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField('modelSwitchMinTokens', e.target.value),
              }),
            ),
          ),
        ),

        // Section 2: Pruning & Summarizer
        h('section', { className: 'dsh-dcp-card', 'data-section': 'pruning' },
          h('div', null,
            h('h4', { className: 'dsh-dcp-title' }, t('sectionPruning')),
            h('p', { className: 'dsh-dcp-desc' }, t('sectionPruningDesc')),
          ),
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('pruneBeforeCompact')),
              h('p', { className: 'dsh-dcp-hint' }, t('pruneBeforeCompactHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(ToggleSwitch, {
                checked: draft.pruneBeforeCompact,
                disabled: !writable,
                label: t('pruneBeforeCompact'),
                testId: 'dcp-switch-pruneBeforeCompact',
                onChange: (val) => setField('pruneBeforeCompact', val),
              }),
            ),
          ),
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('dedup')),
              h('p', { className: 'dsh-dcp-hint' }, t('dedupHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(ToggleSwitch, {
                checked: draft.dedup,
                disabled: !writable,
                label: t('dedup'),
                testId: 'dcp-switch-dedup',
                onChange: (val) => setField('dedup', val),
              }),
            ),
          ),
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('purgeErrors')),
              h('p', { className: 'dsh-dcp-hint' }, t('purgeErrorsHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(ToggleSwitch, {
                checked: draft.purgeErrors,
                disabled: !writable,
                label: t('purgeErrors'),
                testId: 'dcp-switch-purgeErrors',
                onChange: (val) => setField('purgeErrors', val),
              }),
            ),
          ),
          draft.purgeErrors
            ? h('div', { className: 'dsh-dcp-field' },
              h('div', { className: 'dsh-dcp-field-meta' },
                h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-purgeErrorTurns' }, t('purgeErrorTurns')),
                h('p', { className: 'dsh-dcp-hint' }, t('purgeErrorTurnsHint')),
                validation.errors.purgeErrorTurns ? h('p', { className: 'dsh-dcp-err' }, validation.errors.purgeErrorTurns) : null,
              ),
              h('div', { className: 'dsh-dcp-control' },
                h('input', {
                  id: 'dcp-purgeErrorTurns',
                  'data-field': 'purgeErrorTurns',
                  type: 'number',
                  min: 0,
                  step: 1,
                  disabled: !writable,
                  'aria-invalid': validation.errors.purgeErrorTurns ? 'true' : 'false',
                  value: numInputs.purgeErrorTurns,
                  className: 'dsh-dcp-input',
                  onChange: (e) => setNumField('purgeErrorTurns', e.target.value),
                }),
              ),
            )
            : null,
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('language')),
              h('p', { className: 'dsh-dcp-hint' }, t('languageHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(Segmented, {
                name: 'language',
                value: draft.language,
                disabled: !writable,
                options: [
                  { value: 'zh', label: t('langZh') },
                  { value: 'en', label: t('langEn') },
                ],
                onChange: (val) => setField('language', val),
              }),
            ),
          ),
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('tokenEstimate')),
              h('p', { className: 'dsh-dcp-hint' }, t('tokenEstimateHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(Segmented, {
                name: 'tokenEstimate',
                value: draft.tokenEstimate,
                disabled: !writable,
                options: [
                  { value: 'cjk', label: t('estimateCjk') },
                  { value: 'ascii', label: t('estimateAscii') },
                ],
                onChange: (val) => setField('tokenEstimate', val),
              }),
            ),
          ),
          h('div', { className: 'dsh-dcp-field' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('notice')),
              h('p', { className: 'dsh-dcp-hint' }, t('noticeHint')),
            ),
            h('div', { className: 'dsh-dcp-control' },
              h(ToggleSwitch, {
                checked: draft.notice,
                disabled: !writable,
                label: t('notice'),
                testId: 'dcp-switch-notice',
                onChange: (val) => setField('notice', val),
              }),
            ),
          ),
        ),

        // Section 3: Density & Protection
        h('section', { className: 'dsh-dcp-card', 'data-section': 'density' },
          h('div', null,
            h('h4', { className: 'dsh-dcp-title' }, t('sectionDensity')),
            h('p', { className: 'dsh-dcp-desc' }, t('sectionDensityDesc')),
          ),
          h('div', { className: 'dsh-dcp-grid-3' },
            [
              ['maxItems', 'maxItems', 'maxItemsHint'],
              ['maxItemChars', 'maxItemChars', 'maxItemCharsHint'],
              ['maxSummaryTokens', 'maxSummaryTokens', 'maxSummaryTokensHint'],
            ].map(([key, labelKey, hintKey]) => h('div', { key, className: 'dsh-dcp-mini-field' },
              h('label', { className: 'dsh-dcp-label', htmlFor: `dcp-${key}` }, t(labelKey)),
              h('input', {
                id: `dcp-${key}`,
                'data-field': key,
                type: 'number',
                min: 1,
                step: 1,
                disabled: !writable,
                'aria-invalid': validation.errors[key] ? 'true' : 'false',
                value: numInputs[key],
                className: 'dsh-dcp-input',
                onChange: (e) => setNumField(key, e.target.value),
              }),
              validation.errors[key]
                ? h('p', { className: 'dsh-dcp-err' }, validation.errors[key])
                : h('p', { className: 'dsh-dcp-hint' }, t(hintKey)),
            )),
          ),
          h('div', { className: 'dsh-dcp-field dsh-dcp-field-col' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('protectedTools')),
              h('p', { className: 'dsh-dcp-hint' }, t('protectedToolsHint')),
            ),
            h(TagEditor, {
              values: draft.protectedTools,
              placeholder: t('protectedToolsPlaceholder'),
              disabled: !writable,
              t,
              onChange: (next) => setField('protectedTools', next),
              extraAction: h(ActionButton, {
                variant: 'ghost',
                disabled: !writable || arrayEqual(draft.protectedTools, DEFAULT_PROTECTED_TOOLS),
                onClick: () => setField('protectedTools', [...DEFAULT_PROTECTED_TOOLS]),
              }, t('restoreDefaultTools')),
            }),
          ),
          h('div', { className: 'dsh-dcp-field dsh-dcp-field-col' },
            h('div', { className: 'dsh-dcp-field-meta' },
              h('span', { className: 'dsh-dcp-label' }, t('protectedFilePatterns')),
              h('p', { className: 'dsh-dcp-hint' }, t('protectedFilePatternsHint')),
            ),
            h(TagEditor, {
              values: draft.protectedFilePatterns,
              placeholder: t('protectedFilePlaceholder'),
              disabled: !writable,
              t,
              onChange: (next) => setField('protectedFilePatterns', next),
            }),
          ),
        ),

        // Section 4: Advanced (collapsible)
        h('section', { className: 'dsh-dcp-card', 'data-section': 'advanced' },
          h('button', {
            type: 'button',
            className: 'dsh-dcp-details-toggle',
            'aria-expanded': advancedOpen ? 'true' : 'false',
            onClick: () => setAdvancedOpen((prev) => !prev),
          }, `${advancedOpen ? '▾' : '▸'} ${t('sectionAdvanced')}`),
          advancedOpen
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('p', { className: 'dsh-dcp-desc' }, t('sectionAdvancedDesc')),
              h('div', { className: 'dsh-dcp-field' },
                h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-compactionRetries' }, t('compactionRetries')),
                h('input', {
                  id: 'dcp-compactionRetries',
                  'data-field': 'compactionRetries',
                  type: 'number',
                  min: 0,
                  step: 1,
                  disabled: !writable,
                  value: numInputs.compactionRetries,
                  className: 'dsh-dcp-input',
                  onChange: (e) => setNumField('compactionRetries', e.target.value),
                }),
              ),
              h('div', { className: 'dsh-dcp-field' },
                h('label', { className: 'dsh-dcp-label', htmlFor: 'dcp-maxOverflowRetries' }, t('maxOverflowRetries')),
                h('input', {
                  id: 'dcp-maxOverflowRetries',
                  'data-field': 'maxOverflowRetries',
                  type: 'number',
                  min: 0,
                  step: 1,
                  disabled: !writable,
                  value: numInputs.maxOverflowRetries,
                  className: 'dsh-dcp-input',
                  onChange: (e) => setNumField('maxOverflowRetries', e.target.value),
                }),
              ),
            )
            : null,
        ),

        // Sticky Save Footer
        h('div', { className: 'dsh-dcp-footer', 'data-footer': 'save' },
          h('p', {
            className: 'dsh-dcp-status',
            role: 'status',
            'data-tone': savePhase === 'saved' ? 'ok' : savePhase === 'error' ? 'err' : 'neutral',
          },
          !writable
            ? t('readOnly')
            : savePhase === 'saved'
              ? t('saved')
              : savePhase === 'error'
                ? saveError
                : hasErrors
                  ? t('errFixValidation')
                  : dirtyCount > 0
                    ? formatTemplate(t('dirtyHint'), { count: dirtyCount })
                    : t('cleanHint'),
          ),
          h('div', { className: 'dsh-dcp-actions' },
            h(ActionButton, {
              variant: 'ghost',
              disabled: !writable,
              onClick: handleResetDefaults,
              testId: 'dcp-reset-defaults',
            }, t('resetDefaults')),
            dirtyCount > 0
              ? h(ActionButton, {
                disabled: !writable || savePhase === 'saving',
                onClick: handleDiscard,
                testId: 'dcp-discard',
              }, t('discard'))
              : null,
            h(ActionButton, {
              variant: 'primary',
              disabled: !writable || hasErrors || dirtyCount === 0 || savePhase === 'saving',
              onClick: () => { void handleSave() },
              testId: 'dcp-save',
            }, savePhase === 'saving' ? t('saving') : t('save')),
          ),
        ),
      )
    }

    /** Wrapper that binds a live `configForms` entry when rendered via `plugins.bundle.config` or without `props.form`. */
    function LiveConfigHost({ ctx, t, view, providedForm }) {
      const form = providedForm || configFormOf(ctx)
      const [snapshot, setSnapshot] = useState(() => {
        if (form && form.state) return form.state
        if (form && typeof form.getSnapshot === 'function') return form.getSnapshot()
        return undefined
      })

      useEffect(() => {
        if (form && form.state && typeof form.subscribe !== 'function') {
          setSnapshot(form.state)
          return undefined
        }
        if (!form || typeof form.subscribe !== 'function') return undefined
        setSnapshot(form.getSnapshot())
        return form.subscribe(() => setSnapshot(form.getSnapshot()))
      }, [form])

      if (view === 'summary') return renderSummary(snapshot, t)
      if (!form || !snapshot) {
        return h('p', { className: 'dsh-dcp-desc', 'data-dcp-config-unavailable': '' }, t('unavailable'))
      }
      const connection = ctx && typeof ctx.get === 'function' ? ctx.get('connection') : undefined
      return h(DcpConfigPage, {
        t,
        state: snapshot,
        mutate: (ops, revision) => form.mutate(ops, revision),
        connection,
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

    /** Standalone panel opened from the left sidebar navigation entry. */
    function DcpSidebarPanel({ ctx, t }) {
      return h('div', { className: 'dsh-dcp-panel', 'data-dcp-sidebar-panel': '' },
        h('header', { className: 'dsh-dcp-panel-head' },
          h('h1', { className: 'dsh-dcp-panel-title' }, t('panelTitle')),
          h('p', { className: 'dsh-dcp-panel-desc' }, t('panelDesc')),
        ),
        h(LiveConfigHost, { ctx, t, view: 'page', providedForm: undefined }),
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

      const RowPage = (props) => h(LiveConfigHost, {
        ctx,
        t: typeof props.t === 'function' ? props.t : t,
        view: props.view,
        providedForm: props.form,
      })

      const BundlePage = (props) => h(LiveConfigHost, {
        ctx,
        t: typeof props.t === 'function' ? props.t : t,
        view: 'page',
        providedForm: props.form,
      })

      const SidebarPanel = (props) => h(DcpSidebarPanel, {
        ctx,
        t: typeof props.t === 'function' ? props.t : t,
      })

      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE_NAME,
        locale: NS,
      }, BundlePage)), 'dsh-dcp: bundle configuration page')

      ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: ROW_KEY,
        locale: NS,
      }, RowPage)), 'dsh-dcp: row configuration page')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, SidebarPanel)), 'dsh-dcp: main panel')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 45,
        label: () => ctx.locale.bind(NS)('panelLabel'),
        locale: NS,
      }, DcpPanelIcon)), 'dsh-dcp: sidebar entry')
    }

    return {
      inject,
      apply,
      __test: {
        PACKAGE_NAME,
        ENTRY_ID,
        PANEL_ID,
        ROW_KEY,
        NS,
        DEFAULTS,
        PRESETS,
        dictionaries,
        normalizeConfig,
        numericInputsOf,
        validateDraft,
        diffOps,
        renderSummary,
        DcpConfigPage,
        DcpPanelIcon,
        DcpSidebarPanel,
      },
    }
  },
})
