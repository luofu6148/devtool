(function (AG) {
  'use strict';

  /*
   * Agent UI 样式（注入到自己的 shadow root，不污染 devtool）。
   * z-index 由宿主 host 元素设置（2147482000，低于 devtool 根 2147483000），
   * CSS 不再单独抬高 z-index。
   */
  var css = `
:host {
  --ag-bg: #0f141a;
  --ag-panel: #141b23;
  --ag-panel2: #10171e;
  --ag-ai: #19222c;
  --ag-user: #1b2f4d;
  --ag-border: rgba(255, 255, 255, 0.10);
  --ag-text: #e7edf4;
  --ag-muted: #8d9aa8;
  --ag-accent: #4f8cff;
  --ag-link: #8fc1ff;
  --ag-btn: rgba(255, 255, 255, 0.05);
  --ag-danger: #ff5d6c;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-text-size-adjust: 100%;
}
[hidden] { display: none !important; }
*, *::before, *::after { box-sizing: border-box; }

.ag-app {
  position: fixed;
  inset: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: var(--ag-text);
  font-size: 14px;
  line-height: 1.5;
}
.ag-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(980px, calc(100vw - 32px));
  height: min(92vh, 920px);
  max-height: calc(100dvh - 24px);
  background: var(--ag-bg);
  color: var(--ag-text);
  border: 1px solid var(--ag-border);
  border-radius: 16px;
  box-shadow: 0 20px 70px rgba(0, 0, 0, 0.6);
  overflow: hidden;
  pointer-events: auto;
  outline: none;
}

/* ------------------------------- 顶栏 ------------------------------- */
.ag-top {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 8px 8px 8px 6px;
  border-bottom: 1px solid var(--ag-border);
  background: var(--ag-panel);
}
.ag-title-wrap {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
.ag-title {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  appearance: none;
  -webkit-appearance: none;
  background: transparent;
  border: 0;
  border-radius: 8px;
  padding: 3px 4px;
  margin: 0;
  color: var(--ag-text);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
  touch-action: manipulation;
}
.ag-title:hover { background: rgba(255, 255, 255, 0.06); }
.ag-title:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-title-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ag-title-caret {
  flex: 0 0 auto;
  font-size: 10px;
  line-height: 1;
  color: var(--ag-muted);
}
.ag-status-pill {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--ag-border);
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--ag-muted);
  background: rgba(255, 255, 255, 0.03);
  white-space: nowrap;
}
.ag-status-pill.run { color: #a9ccff; border-color: rgba(79, 140, 255, 0.4); background: rgba(79, 140, 255, 0.12); }
.ag-status-pill.warn { color: #f0c674; border-color: rgba(227, 179, 65, 0.38); background: rgba(227, 179, 65, 0.10); }
.ag-status-pill.error { color: #ffa2ab; border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.12); }
.ag-status-pill.ok { color: #8ee7b1; border-color: rgba(63, 185, 80, 0.35); background: rgba(63, 185, 80, 0.10); }
.ag-top-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 2px; }
.ag-metric-row {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--ag-border);
  background: var(--ag-panel2);
  min-width: 0;
}
.ag-metric-scope {
  flex: 0 0 auto;
  font-size: 9.5px;
  line-height: 1.6;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid rgba(79, 140, 255, 0.28);
  background: rgba(79, 140, 255, 0.08);
  color: #bcd7ff;
  white-space: nowrap;
}
.ag-top-meters { flex: 1 1 auto; display: flex; align-items: center; flex-wrap: wrap; gap: 4px; min-width: 0; }
.ag-top-meter {
  flex: 0 1 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  padding: 2px 7px 2px 3px;
  border: 1px solid var(--ag-border);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.03);
  color: var(--ag-muted);
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
  min-width: 0;
}
.ag-top-meter:hover { border-color: rgba(79, 140, 255, 0.45); }
.ag-top-meter:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-top-meter-text { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; min-width: 0; line-height: 1.05; }
.ag-top-meter-label { font-size: 8.5px; color: var(--ag-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 56px; }
.ag-top-meter-value { font-size: 11px; font-weight: 600; color: var(--ag-text); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ag-top-meter-team .ag-top-meter-value { color: #bcd7ff; }
.ag-ring { flex: 0 0 auto; display: inline-block; position: relative; vertical-align: middle; }
.ag-ring svg { width: 100%; height: 100%; display: block; transform: rotate(-90deg); }
.ag-ring circle { fill: none; }
.ag-ring-track { stroke: rgba(255, 255, 255, 0.10); }
.ag-ring-value { stroke: var(--ag-accent); stroke-linecap: round; }
.ag-ring.warn .ag-ring-value { stroke: #e3b341; }
.ag-ring.danger .ag-ring-value { stroke: var(--ag-danger); }
.ag-ring.team-chip, .ag-top-meter-team .ag-ring-value { stroke: #6fb6a4; }
.ag-ring[data-ring="team"] .ag-ring-value { stroke: #6fb6a4; }

.ag-sub {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  padding: 3px 10px 4px;
  border-bottom: 1px solid var(--ag-border);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--ag-muted);
  background: var(--ag-panel2);
  min-width: 0;
}
.ag-dev-badge {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  appearance: none;
  -webkit-appearance: none;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.04);
  color: var(--ag-muted);
  font: inherit;
  font-size: 10.5px;
  line-height: 1.7;
  font-weight: 600;
  letter-spacing: 0.2px;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ag-dev-badge.on {
  border-color: rgba(227, 179, 65, 0.48);
  background: rgba(227, 179, 65, 0.14);
  color: #f0c674;
}
.ag-dev-badge.off {
  border-color: var(--ag-border);
  background: rgba(255, 255, 255, 0.04);
  color: var(--ag-muted);
}
.ag-dev-badge:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-dev-badge:disabled { opacity: 0.78; cursor: default; }
.ag-sub-summary {
  flex: 1 1 0%;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  overflow-wrap: normal;
  line-height: 1.45;
}
.ag-sub-summary-tech { display: none; }
.ag-sub-summary-ws-hidden { display: none; }
.ag-sub-toggle {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: transparent;
  color: var(--ag-link);
  border-radius: 999px;
  min-height: 26px;
  padding: 0 9px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
}
.ag-sub-toggle.active { border-color: rgba(79, 140, 255, 0.45); background: rgba(79, 140, 255, 0.12); color: #bcd7ff; }
.ag-sub-toggle:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-sub-ws-btn {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid rgba(79, 140, 255, 0.35);
  background: rgba(79, 140, 255, 0.10);
  color: #bcd7ff;
  border-radius: 999px;
  min-height: 26px;
  padding: 0 9px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
}
.ag-sub-ws-btn:hover { background: rgba(79, 140, 255, 0.18); }
.ag-sub-ws-btn:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-sub-control-btn {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: transparent;
  color: var(--ag-link);
  border-radius: 999px;
  min-height: 26px;
  padding: 0 9px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
}
.ag-sub-control-btn:hover { border-color: rgba(79, 140, 255, 0.45); background: rgba(79, 140, 255, 0.08); }
.ag-sub-control-btn:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-sub.ag-sub-empty .ag-sub-summary { display: none; }
.ag-sub.ag-sub-empty { justify-content: flex-end; }
.ag-sub-details {
  flex: 1 1 100%;
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  min-width: 0;
  padding-top: 3px;
  border-top: 1px dashed var(--ag-border);
}
.ag-sub-details > span { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-sub-ws { cursor: pointer; color: var(--ag-link); text-decoration: underline dotted; text-underline-offset: 2px; }
.ag-sub-ws:focus { outline: 1px solid var(--ag-accent); outline-offset: 2px; }

/* ------------------------------- 按钮 ------------------------------- */
.ag-btn {
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: var(--ag-btn);
  color: var(--ag-text);
  border-radius: 10px;
  padding: 0 12px;
  min-height: 36px;
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  touch-action: manipulation;
  white-space: nowrap;
}
.ag-btn:hover:not(:disabled) { filter: brightness(1.15); }
.ag-btn:active:not(:disabled) { transform: translateY(1px); }
.ag-btn:disabled { opacity: 0.45; cursor: default; }
.ag-btn.primary { background: var(--ag-accent); border-color: transparent; color: #fff; font-weight: 600; }
.ag-btn.danger { background: rgba(255, 93, 108, 0.16); border-color: rgba(255, 93, 108, 0.45); color: #ffa2ab; font-weight: 600; }
.ag-btn.icon {
  width: 36px;
  min-height: 36px;
  padding: 0;
  background: transparent;
  border-color: transparent;
  font-size: 16px;
  color: var(--ag-text);
}
.ag-btn.mini { min-height: 30px; padding: 0 8px; font-size: 11.5px; border-radius: 8px; }
.ag-btn.mini.danger { color: #ffa2ab; }
.ag-btn:focus-visible, .ag-input:focus-visible, .ag-search:focus-visible, .ag-mini-btn:focus-visible {
  outline: 2px solid rgba(79, 140, 255, 0.75);
  outline-offset: 1px;
}
.ag-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(79, 140, 255, 0.28);
  color: #c3daff;
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  flex: 0 0 auto;
}
.ag-badge.pin { background: rgba(227, 179, 65, 0.20); color: #f0c674; }
.ag-badge.hidden { display: none; }

/* ------------------------------- 主体 ------------------------------- */
.ag-main {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}
.ag-messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 12px 12px 4px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
}
.ag-history { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.ag-stream { display: flex; flex-direction: column; gap: 10px; min-width: 0; }

.ag-msg { display: flex; flex-direction: column; min-width: 0; max-width: 100%; }
.ag-msg.user { align-items: flex-end; }
.ag-msg.assistant { align-items: flex-start; }
.ag-msg.agent { align-items: flex-start; }
.ag-bubble {
  max-width: 100%;
  min-width: 0;
  padding: 9px 12px;
  border-radius: 14px;
  font-size: 14px;
  line-height: 1.62;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.ag-bubble.user {
  max-width: 88%;
  background: var(--ag-user);
  border: 1px solid rgba(79, 140, 255, 0.26);
  border-bottom-right-radius: 4px;
}
.ag-bubble.assistant {
  width: auto;
  max-width: 100%;
  background: var(--ag-ai);
  border: 1px solid var(--ag-border);
  border-top-left-radius: 4px;
}
.ag-bubble.agent {
  max-width: 100%;
  background: rgba(79, 140, 255, 0.09);
  border: 1px solid rgba(143, 193, 255, 0.28);
  border-top-left-radius: 4px;
}
.ag-agent-msg-label { margin-bottom: 4px; font-size: 11px; line-height: 1.4; color: #b9d4ff; }
.ag-user-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.ag-msg-tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.ag-msg-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 7px; }
.ag-msg-actions .ag-mini-btn { min-height: 28px; padding: 0 9px; font-size: 11px; }
.ag-compaction-marker {
  align-self: stretch;
  margin: 4px 0;
  padding: 9px 12px;
  border: 1px dashed rgba(143, 193, 255, 0.35);
  border-radius: 10px;
  background: rgba(79, 140, 255, 0.06);
}
.ag-compaction-title { font-size: 12px; font-weight: 600; color: #b9d4ff; }
.ag-compaction-note { margin-top: 2px; font-size: 11px; line-height: 1.5; color: var(--ag-muted); }
.ag-instructions-marker {
  align-self: stretch;
  margin: 4px 0;
  padding: 9px 12px;
  border: 1px dashed rgba(143, 193, 255, 0.35);
  border-radius: 10px;
  background: rgba(79, 140, 255, 0.05);
}
.ag-instructions-title { font-size: 12px; font-weight: 600; color: #b9d4ff; }
.ag-instructions-sources { margin-top: 2px; font-size: 11px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-instructions-details { margin-top: 5px; }
.ag-instructions-details > summary { cursor: pointer; font-size: 11px; color: var(--ag-link); }
.ag-instructions-content {
  max-height: 240px;
  overflow: auto;
  margin: 5px 0 0;
  padding: 8px;
  border: 1px solid var(--ag-border);
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.16);
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ag-subagent-section { margin-top: 12px; }
.ag-subagent-card {
  margin-top: 8px;
  padding: 10px;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.025);
}
.ag-subagent-card.state-error { border-color: rgba(255, 93, 108, 0.35); }
.ag-subagent-card.state-cancelled { border-color: rgba(227, 179, 65, 0.30); }
.ag-subagent-card.state-warn { border-color: rgba(227, 179, 65, 0.35); }
.ag-subagent-title { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.ag-subagent-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.ag-subagent-meta .ag-pill { font-size: 10.5px; }
.ag-subagent-brief { margin-top: 6px; font-size: 11.5px; line-height: 1.55; color: var(--ag-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.ag-subagent-result { margin-top: 7px; font-size: 12px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.ag-subagent-todos { margin-top: 8px; }
.ag-subagent-todos-title { font-size: 11px; color: var(--ag-muted); margin-bottom: 4px; }
.ag-team-board .ag-team-task { border: 1px solid var(--ag-border); border-radius: 8px; padding: 7px 8px; margin-top: 6px; }
.ag-team-task-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ag-team-task-subject { flex: 1 1 auto; min-width: 0; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.ag-team-task-deps, .ag-team-task-scopes { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 5px; min-width: 0; }
.ag-team-task-label { flex: 0 0 auto; font-size: 9.5px; color: var(--ag-muted); }
.ag-scope-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 9.5px;
  line-height: 1.5;
  padding: 1px 5px;
  border-radius: 6px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.035);
  color: #cbd7e5;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.ag-budget-ring-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.ag-budget-ring-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; line-height: 1.15; }
.ag-budget-ring-pct { font-size: 14px; font-weight: 600; color: var(--ag-text); font-variant-numeric: tabular-nums; }
.ag-budget-ring-caption { font-size: 10px; color: var(--ag-muted); }
.ag-team-mode-toggle { margin-left: auto; }
.ag-team-hint { font-size: 11.5px; line-height: 1.55; color: #f0c674; overflow-wrap: anywhere; }
.ag-subagent-error { margin-top: 7px; font-size: 11.5px; line-height: 1.55; color: #ff9aa3; white-space: pre-wrap; overflow-wrap: anywhere; }
.ag-subagent-warn { margin-top: 7px; font-size: 11.5px; line-height: 1.55; color: #f0c674; white-space: pre-wrap; overflow-wrap: anywhere; }
.ag-subagent-actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; margin-top: 8px; }
.ag-subagent-trace-wrap { flex: 1 1 100%; min-width: 0; }
.ag-subagent-trace-wrap > summary { cursor: pointer; font-size: 11.5px; color: var(--ag-link); padding: 4px 0; }
.ag-subagent-trace {
  max-height: 360px;
  overflow: auto;
  margin-top: 4px;
  padding: 8px;
  border: 1px solid var(--ag-border);
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.16);
}
.ag-subagent-trace .ag-history { gap: 8px; }

.ag-usage-stat-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
  margin: 8px 0 4px;
}
.ag-usage-stat {
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.025);
}
.ag-usage-stat-label { font-size: 10.5px; color: var(--ag-muted); line-height: 1.4; }
.ag-usage-stat-value { margin-top: 2px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.ag-usage-stat-sub { margin-top: 2px; font-size: 10px; line-height: 1.4; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-usage-stat.warn .ag-usage-stat-value { color: #f0c674; }
.ag-usage-section { margin-top: 13px; padding-top: 9px; border-top: 1px solid var(--ag-border); }
.ag-usage-section-title { margin-bottom: 6px; font-size: 12px; font-weight: 600; }
.ag-compact-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.ag-usage-kv { font-size: 11px; line-height: 1.55; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-usage-chart {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 72px;
  margin: 6px 0 2px;
  padding: 4px 2px 0;
  border-bottom: 1px solid var(--ag-border);
}
.ag-usage-bar-col { flex: 1 1 0; min-width: 3px; height: 100%; display: flex; align-items: flex-end; }
.ag-usage-bar-track { width: 100%; height: 100%; display: flex; align-items: flex-end; }
.ag-usage-bar {
  width: 100%;
  min-height: 2px;
  display: flex;
  flex-direction: column-reverse;
  overflow: hidden;
  border-radius: 2px 2px 0 0;
  background: rgba(255, 255, 255, 0.08);
}
.ag-usage-bar-cached { width: 100%; background: rgba(79, 140, 255, 0.78); }
.ag-usage-bar-uncached { width: 100%; background: rgba(143, 193, 255, 0.36); }
.ag-usage-legend { margin: 3px 0; font-size: 10px; line-height: 1.45; color: var(--ag-muted); }
.ag-usage-req-list, .ag-usage-reset-list { display: flex; flex-direction: column; gap: 5px; }
.ag-usage-req-row, .ag-usage-reset-row, .ag-usage-agent-row {
  padding: 6px 7px;
  border: 1px solid var(--ag-border);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.02);
}
.ag-usage-req-head { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ag-usage-req-time, .ag-usage-reset-time { font-size: 10px; color: var(--ag-muted); }
.ag-usage-req-meta, .ag-usage-reset-meta, .ag-usage-agent-meta {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--ag-muted);
  overflow-wrap: anywhere;
}
.ag-usage-req-meta { flex: 1 1 100%; margin-top: 2px; }
.ag-usage-agent-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ag-usage-agent-id { font-size: 11px; overflow-wrap: anywhere; }
.ag-usage-agent-meta { flex: 1 1 100%; }
.ag-usage-reset-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ag-usage-reset-meta { flex: 1 1 100%; }
.ag-instructions-input { min-height: 110px; max-height: 260px; font-size: 13px; line-height: 1.5; }

/* ------------------------------- Markdown ------------------------------- */
.ag-md { font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; }
.ag-md > :first-child { margin-top: 0; }
.ag-md > :last-child { margin-bottom: 0; }
.ag-md p { margin: 0.5em 0; }
.ag-md h1 { font-size: 1.28em; margin: 0.7em 0 0.35em; line-height: 1.4; }
.ag-md h2 { font-size: 1.18em; margin: 0.7em 0 0.35em; line-height: 1.4; }
.ag-md h3 { font-size: 1.08em; margin: 0.65em 0 0.3em; line-height: 1.4; }
.ag-md h4 { font-size: 1em; margin: 0.6em 0 0.3em; }
.ag-md ul, .ag-md ol { margin: 0.4em 0; padding-left: 1.4em; }
.ag-md li { margin: 0.16em 0; }
.ag-md a { color: var(--ag-link); text-decoration: underline; }
.ag-md strong { font-weight: 650; }
.ag-md blockquote {
  margin: 0.5em 0;
  padding: 0.15em 0.8em;
  border-left: 3px solid rgba(255, 255, 255, 0.16);
  color: var(--ag-muted);
}
.ag-md hr { border: 0; border-top: 1px solid var(--ag-border); margin: 0.8em 0; }
.ag-md code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 0.9em;
  background: rgba(255, 255, 255, 0.08);
  padding: 0.1em 0.35em;
  border-radius: 5px;
}
.ag-code {
  margin: 0.55em 0;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  overflow: hidden;
  background: #0a1016;
}
.ag-code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 6px 3px 9px;
  background: rgba(255, 255, 255, 0.04);
  border-bottom: 1px solid var(--ag-border);
  font-size: 10.5px;
  color: var(--ag-muted);
}
.ag-code-lang { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-code pre {
  margin: 0;
  padding: 9px 11px;
  overflow: auto;
  max-height: 340px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre;
  tab-size: 2;
  -webkit-overflow-scrolling: touch;
}
.ag-code code { background: none; padding: 0; border-radius: 0; font-size: inherit; }
.ag-copy, .ag-mini-btn {
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.04);
  color: var(--ag-muted);
  border-radius: 7px;
  padding: 2px 7px;
  min-height: 24px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
}
.ag-copy:hover, .ag-mini-btn:hover { color: var(--ag-text); }
.ag-copy:disabled, .ag-mini-btn:disabled { opacity: 0.45; cursor: default; }

/* ------------------------------- 思考 ------------------------------- */
.ag-think {
  margin: 0 0 8px;
  border: 1px dashed var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
  overflow: hidden;
}
.ag-think > summary {
  cursor: pointer;
  padding: 4px 9px;
  font-size: 11px;
  color: var(--ag-muted);
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
  user-select: none;
  -webkit-user-select: none;
}
.ag-think > summary::-webkit-details-marker { display: none; }
.ag-think > summary::before { content: '▸'; font-size: 10px; }
.ag-think[open] > summary::before { content: '▾'; }
.ag-think > pre {
  margin: 0;
  padding: 8px 10px;
  border-top: 1px solid var(--ag-border);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.55;
  color: var(--ag-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
}
.ag-stream-text {
  margin: 0;
  padding: 0;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.62;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ------------------------------- 工具卡片 ------------------------------- */
.ag-tools { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.ag-tools:first-child { margin-top: 0; }
.ag-tool {
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
  overflow: hidden;
  min-width: 0;
}
.ag-tool > summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 9px;
  font-size: 12.5px;
  min-width: 0;
  user-select: none;
  -webkit-user-select: none;
}
.ag-tool > summary::-webkit-details-marker { display: none; }
.ag-tool > summary::before { content: '▸'; font-size: 10px; color: var(--ag-muted); flex: 0 0 auto; }
.ag-tool[open] > summary::before { content: '▾'; }
.ag-tool-status {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}
.ag-tool-status.ok { color: #7ee2a8; background: rgba(63, 185, 80, 0.15); }
.ag-tool-status.error { color: #ff9aa3; background: rgba(255, 93, 108, 0.18); }
.ag-tool-status.pending, .ag-tool-status.running { color: #f0c674; background: rgba(227, 179, 65, 0.16); }
.ag-tool-status.missing { color: #ffb86b; background: rgba(255, 150, 70, 0.16); }
.ag-tool-status.cancelled { color: var(--ag-muted); background: rgba(255, 255, 255, 0.07); }
.ag-tool-name {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 55%;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ag-tool-hint {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ag-muted);
  font-size: 11px;
}
.ag-tool-state { flex: 0 0 auto; font-size: 10.5px; color: var(--ag-muted); white-space: nowrap; }
.ag-tool-body {
  padding: 4px 9px 9px;
  border-top: 1px solid var(--ag-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.ag-tool-sec { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ag-tool-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--ag-muted);
}
.ag-tool-sec-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-pre {
  margin: 0;
  padding: 7px 9px;
  background: #0a1016;
  border: 1px solid var(--ag-border);
  border-radius: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
}
.ag-tool-meta { font-size: 10.5px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-tool-error {
  font-size: 12px;
  color: #ffb3bb;
  background: rgba(255, 93, 108, 0.08);
  border: 1px solid rgba(255, 93, 108, 0.28);
  border-radius: 8px;
  padding: 6px 8px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ag-tool-data > summary {
  cursor: pointer;
  font-size: 10.5px;
  color: var(--ag-muted);
  margin-bottom: 4px;
  list-style: none;
}
.ag-tool-data > summary::-webkit-details-marker { display: none; }
.ag-tool-data > summary::before { content: '▸ '; }
.ag-tool-data[open] > summary::before { content: '▾ '; }
.ag-tool img { display: block; max-width: 100%; height: auto; border-radius: 8px; margin-top: 4px; }
.ag-tool img.ag-tool-img-pending { min-height: 72px; background: rgba(255, 255, 255, 0.04); border: 1px dashed var(--ag-border); }
.ag-tool img.ag-tool-img-failed { min-height: 0; height: 0; margin: 0; }

/* ------------------------------- 空态/加载/横幅 ------------------------------- */
.ag-empty {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 34px 18px;
  text-align: center;
  color: var(--ag-muted);
  min-height: 160px;
}
.ag-empty-icon { font-size: 26px; opacity: 0.8; line-height: 1; }
.ag-empty-title { font-size: 15px; font-weight: 600; color: var(--ag-text); overflow-wrap: anywhere; }
.ag-empty-text { font-size: 12.5px; line-height: 1.6; max-width: 420px; overflow-wrap: anywhere; }
.ag-empty-brand { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 2px; }
.ag-empty-brand-mark {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-size: 15px;
  background: linear-gradient(135deg, #6b8cff, #3f6fd8);
  box-shadow: 0 4px 16px rgba(79, 140, 255, 0.28);
}
.ag-empty-brand-name { font-size: 17px; font-weight: 700; letter-spacing: 0.2px; color: var(--ag-text); }
.ag-empty.ag-empty-session .ag-empty-brand { opacity: 0.92; }
.ag-empty.ag-empty-session .ag-empty-brand-mark { width: 24px; height: 24px; border-radius: 7px; font-size: 12px; }
.ag-empty.ag-empty-session .ag-empty-brand-name { font-size: 13px; }
.ag-empty-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 2px; }
.ag-empty-chip {
  font-size: 10.5px;
  line-height: 1.6;
  padding: 2px 9px;
  border: 1px solid var(--ag-border);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.03);
  color: var(--ag-muted);
  white-space: nowrap;
}
.ag-empty-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 4px; }
.ag-empty-workspace {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 6px 8px;
  max-width: 100%;
  min-width: 0;
  padding: 6px 10px;
  border: 1px dashed var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.03);
  font-size: 12px;
  line-height: 1.5;
  color: var(--ag-muted);
  overflow-wrap: anywhere;
}
.ag-empty-ws-label { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.ag-empty-ws-value { color: var(--ag-text); font-weight: 600; overflow-wrap: anywhere; }
.ag-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px 12px;
  color: var(--ag-muted);
  font-size: 12.5px;
  flex: 0 0 auto;
}
.ag-banner {
  flex: 0 0 auto;
  border-radius: 10px;
  padding: 8px 10px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.03);
  font-size: 12.5px;
  line-height: 1.5;
}
.ag-banner.error { border-color: rgba(255, 93, 108, 0.42); background: rgba(255, 93, 108, 0.09); }
.ag-banner.warn { border-color: rgba(227, 179, 65, 0.38); background: rgba(227, 179, 65, 0.08); }
.ag-banner.info { border-color: rgba(79, 140, 255, 0.35); background: rgba(79, 140, 255, 0.08); }
.ag-banner-title { font-weight: 600; font-size: 12.5px; margin-bottom: 2px; overflow-wrap: anywhere; }
.ag-banner-text { color: var(--ag-muted); overflow-wrap: anywhere; white-space: pre-wrap; }
.ag-banner-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11px;
  color: var(--ag-muted);
  margin-top: 3px;
  overflow-wrap: anywhere;
}
.ag-banner-actions { display: flex; gap: 6px; margin-top: 7px; flex-wrap: wrap; }
.ag-spinner {
  flex: 0 0 auto;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.18);
  border-top-color: var(--ag-accent);
  animation: ag-spin 0.8s linear infinite;
}
@keyframes ag-spin { to { transform: rotate(360deg); } }
.ag-muted { color: var(--ag-muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }

/* ------------------------------- 回到底部 ------------------------------- */
.ag-jump {
  position: sticky;
  bottom: 6px;
  align-self: flex-end;
  flex: 0 0 auto;
  z-index: 3;
  min-height: 32px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--ag-border);
  background: var(--ag-panel);
  color: var(--ag-text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  touch-action: manipulation;
}
.ag-jump:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }

/* ------------------------------- 底部区域 ------------------------------- */
.ag-below {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px 10px calc(6px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--ag-border);
  background: var(--ag-panel2);
  min-width: 0;
}
.ag-queue {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.02);
  border-radius: 10px;
  padding: 5px 8px;
  min-width: 0;
}
.ag-queue-head { display: flex; justify-content: space-between; gap: 8px; font-size: 10.5px; color: var(--ag-muted); }
.ag-queue-item { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; min-width: 0; }
.ag-queue-text {
  flex: 1 1 auto;
  min-width: 0;
  max-height: 76px;
  overflow-y: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  -webkit-overflow-scrolling: touch;
}
.ag-runbar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: var(--ag-muted);
  min-width: 0;
}
.ag-runbar .ag-spinner { margin-top: 3px; }
.ag-runbar-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; line-height: 1.5; }
.ag-runbar-text strong { color: var(--ag-text); font-weight: 600; }
.ag-runbar-sub { display: block; font-size: 10.5px; color: var(--ag-muted); }
.ag-runbar-time { flex: 0 0 auto; font-variant-numeric: tabular-nums; font-size: 11px; color: var(--ag-muted); }
.ag-inbox-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid rgba(79, 140, 255, 0.35);
  background: rgba(79, 140, 255, 0.08);
  color: #bcd7ff;
  border-radius: 10px;
  padding: 5px 8px;
  font: inherit;
  font-size: 11.5px;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
}
.ag-inbox-hint.warn { border-color: rgba(227, 179, 65, 0.38); background: rgba(227, 179, 65, 0.08); color: #f0c674; }
.ag-inbox-hint:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-inbox-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: 0.9; }
.ag-inbox-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.ag-inbox-arrow { flex: 0 0 auto; font-size: 13px; line-height: 1; color: var(--ag-muted); }
.ag-warn {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 10px;
  border-radius: 12px;
  font-size: 12px;
  line-height: 1.5;
  border: 1px solid var(--ag-border);
  background: linear-gradient(135deg, rgba(79, 140, 255, 0.09), rgba(255, 255, 255, 0.02));
  color: var(--ag-text);
  min-width: 0;
}
.ag-warn.error { border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.08); }
.ag-warn-icon {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: #bcd7ff;
  background: rgba(79, 140, 255, 0.14);
  border: 1px solid rgba(79, 140, 255, 0.25);
}
.ag-warn.error .ag-warn-icon { color: #ffa2ab; background: rgba(255, 93, 108, 0.12); border-color: rgba(255, 93, 108, 0.32); }
.ag-warn-body { flex: 1 1 160px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ag-warn-title { font-size: 12px; font-weight: 600; color: var(--ag-text); overflow-wrap: anywhere; }
.ag-warn-text { min-width: 0; color: var(--ag-muted); font-size: 11.5px; line-height: 1.55; overflow-wrap: anywhere; }
.ag-warn.error .ag-warn-text { color: #ffbcc3; }
.ag-warn-hint { font-size: 10px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }

.ag-team-bar {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
}
.ag-team-head {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: var(--ag-panel2);
  color: var(--ag-text);
  border-radius: 999px;
  min-height: 28px;
  padding: 0 8px;
  font: inherit;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}
.ag-team-head-arrow { font-size: 13px; line-height: 1; color: var(--ag-muted); }
.ag-team-chips {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 1px 0;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
}
.ag-team-chips::-webkit-scrollbar { display: none; }
.ag-team-chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: var(--ag-btn);
  color: var(--ag-text);
  border-radius: 999px;
  min-height: 28px;
  max-width: 190px;
  padding: 0 7px 0 3px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}
.ag-team-chip.current { border-color: rgba(79, 140, 255, 0.65); background: rgba(79, 140, 255, 0.14); }
.ag-team-chip.state-running { border-color: rgba(79, 140, 255, 0.45); }
.ag-team-chip.state-done { opacity: 0.85; }
.ag-team-chip.state-error, .ag-team-chip.state-interrupted { border-color: rgba(255, 93, 108, 0.4); }
.ag-team-chip:focus-visible, .ag-team-head:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-team-avatar {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #2a3a55;
  color: #fff;
  font-size: 10px;
  font-weight: 700;
}
.ag-team-name { min-width: 0; max-width: 104px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-team-state { flex: 0 0 auto; font-size: 9.5px; color: var(--ag-muted); }
.ag-team-chip.state-running .ag-team-state { color: #8fc1ff; }
.ag-team-chip.state-queued .ag-team-state { color: #f0c674; }
.ag-team-chip.state-done .ag-team-state { color: #7ee2a8; }
.ag-team-chip.state-cancelled .ag-team-state { color: #f0c674; }
.ag-team-chip.state-error .ag-team-state, .ag-team-chip.state-interrupted .ag-team-state { color: #ff9aa3; }
.ag-team-more { padding: 0 9px; color: var(--ag-muted); font-weight: 600; }
.ag-team-tasks-btn {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: transparent;
  color: var(--ag-link);
  border-radius: 999px;
  min-height: 28px;
  padding: 0 9px;
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}
.ag-team-tasks-btn:hover { border-color: rgba(79, 140, 255, 0.45); background: rgba(79, 140, 255, 0.08); }
.ag-team-tasks-btn:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-team-budget { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 2px; color: #9fd6c8; font-size: 9px; line-height: 1; }
.ag-team-budget-pct { font-variant-numeric: tabular-nums; }

.ag-quickbar { display: flex; align-items: center; gap: 5px; overflow-x: auto; padding: 1px 0; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
.ag-quickbar::-webkit-scrollbar { display: none; }
.ag-quick-btn {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: var(--ag-btn);
  color: var(--ag-text);
  border-radius: 999px;
  min-height: 32px;
  padding: 0 10px;
  font: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}
.ag-quick-btn.active { border-color: rgba(79, 140, 255, 0.55); background: rgba(79, 140, 255, 0.12); color: #bcd7ff; }
.ag-quick-btn:disabled { opacity: 0.55; }
.ag-thinking { flex: 0 0 auto; display: inline-flex; align-items: center; min-width: 0; }
.ag-thinking-btn {
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  max-width: 100%;
  padding: 0 9px;
  border: 1px solid var(--ag-border);
  border-radius: 999px;
  background: var(--ag-btn);
  color: var(--ag-text);
  font: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
}
.ag-thinking-btn:hover:not(:disabled) { border-color: rgba(79, 140, 255, 0.5); }
.ag-thinking-btn:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-thinking-btn:disabled { opacity: 0.55; cursor: default; }
.ag-thinking-scope {
  font-size: 9px;
  line-height: 1.5;
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px solid rgba(227, 179, 65, 0.35);
  background: rgba(227, 179, 65, 0.08);
  color: #f0c674;
}
.ag-thinking-caret { font-size: 9px; line-height: 1; color: var(--ag-muted); }
.ag-thinking-menu {
  position: fixed;
  z-index: 40;
  width: min(220px, calc(100vw - 28px));
  max-height: min(300px, 60vh);
  overflow: auto;
  padding: 5px;
  border: 1px solid var(--ag-border);
  border-radius: 12px;
  background: var(--ag-panel);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.55);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ag-thinking-menu-title {
  padding: 4px 7px 5px;
  font-size: 9.5px;
  line-height: 1.4;
  color: #f0c674;
  border-bottom: 1px dashed var(--ag-border);
  margin-bottom: 2px;
}
.ag-thinking-option {
  appearance: none;
  -webkit-appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  min-height: 38px;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ag-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ag-thinking-option:hover:not(:disabled) { background: rgba(255, 255, 255, 0.05); }
.ag-thinking-option.active { border-color: rgba(79, 140, 255, 0.45); background: rgba(79, 140, 255, 0.12); }
.ag-thinking-option:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: -1px; }
.ag-thinking-option:disabled { opacity: 0.5; cursor: default; }
.ag-thinking-option-label { font-size: 12px; font-weight: 600; line-height: 1.35; }
.ag-thinking-option-hint { font-size: 10px; line-height: 1.35; color: var(--ag-muted); }
.ag-pending {
  display: flex;
  flex-direction: column;
  gap: 5px;
  border: 1px solid var(--ag-border);
  background: var(--ag-panel2);
  border-radius: 12px;
  padding: 7px 8px;
  min-width: 0;
}
.ag-pending-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 10.5px; color: var(--ag-muted); }
.ag-pending-note { font-size: 10px; color: var(--ag-muted); }
.ag-pending-list { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ag-pending-item { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ag-pending-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; color: var(--ag-text); }
.ag-pending-meta { flex: 0 0 auto; font-size: 10px; color: var(--ag-muted); }
.ag-pending-remove {
  flex: 0 0 auto;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: transparent;
  color: var(--ag-muted);
  border-radius: 999px;
  width: 26px;
  height: 26px;
  padding: 0;
  font: inherit;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.ag-file-status { font-size: 10.5px; line-height: 1.45; color: #f0c674; overflow-wrap: anywhere; }
.ag-file-status.error { color: #ffb3bb; }
.ag-file-input { display: none; }
.ag-composer { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ag-input {
  width: 100%;
  resize: none;
  background: #0b1117;
  color: var(--ag-text);
  border: 1px solid var(--ag-border);
  border-radius: 11px;
  padding: 7px 9px;
  font: inherit;
  font-size: 15px;
  line-height: 1.4;
  min-height: 38px;
  max-height: 160px;
  overflow-y: auto;
  outline: none;
  display: block;
}
.ag-composer .ag-input { max-height: 120px; }
.ag-input:focus { border-color: rgba(79, 140, 255, 0.6); box-shadow: 0 0 0 2px rgba(79, 140, 255, 0.13); }
.ag-input::placeholder { color: #6d7a88; }
.ag-input:disabled { opacity: 0.6; }
.ag-actions { display: flex; justify-content: flex-end; align-items: center; gap: 6px; }
.ag-actions .ag-btn { min-height: 34px; min-width: 60px; }
.ag-hint { font-size: 10px; line-height: 1.4; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-notice {
  font-size: 11.5px;
  border-radius: 8px;
  padding: 5px 8px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.04);
  overflow-wrap: anywhere;
}
.ag-notice.error { color: #ffb3bb; border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.08); }
.ag-notice.ok { color: #9be7b9; border-color: rgba(63, 185, 80, 0.35); background: rgba(63, 185, 80, 0.08); }
.ag-notice.warn { color: #f0c674; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }

/* ------------------------------- 抽屉/面板 ------------------------------- */
.ag-panel-layer { position: absolute; inset: 0; z-index: 8; pointer-events: none; }
.ag-backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.5); pointer-events: auto; }
.ag-sheet {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: min(440px, 100%);
  display: flex;
  flex-direction: column;
  background: var(--ag-panel);
  color: var(--ag-text);
  border-left: 1px solid var(--ag-border);
  box-shadow: -14px 0 44px rgba(0, 0, 0, 0.5);
  pointer-events: auto;
  min-height: 0;
  min-width: 0;
}
.ag-sheet.ag-sessions {
  left: 0;
  right: auto;
  width: min(340px, 92%);
  border-left: 0;
  border-right: 1px solid var(--ag-border);
  box-shadow: 14px 0 44px rgba(0, 0, 0, 0.5);
}
.ag-sheet.ag-tasks { width: min(400px, 100%); }
.ag-sheet.ag-controls { width: min(520px, 100%); }
.ag-sheet.ag-usage { width: min(460px, 100%); }
.ag-sheet.ag-workspace { width: min(420px, 100%); }
.ag-sheet.ag-settings { width: min(560px, 100%); }
.ag-sheet-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--ag-border);
  min-width: 0;
}
.ag-sheet-title { flex: 1 1 auto; min-width: 0; font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-sheet-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 5px; }
.ag-scope-pill {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 9.5px;
  line-height: 1.5;
  white-space: nowrap;
  border: 1px solid var(--ag-border);
  color: var(--ag-muted);
  background: rgba(255, 255, 255, 0.03);
}
.ag-scope-pill.session { color: #bcd7ff; border-color: rgba(79, 140, 255, 0.32); background: rgba(79, 140, 255, 0.10); }
.ag-scope-pill.global { color: #f0c674; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }
.ag-scope-banner {
  font-size: 10.5px;
  line-height: 1.55;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px dashed var(--ag-border);
  color: var(--ag-muted);
  overflow-wrap: anywhere;
}
.ag-scope-banner.session { border-color: rgba(79, 140, 255, 0.28); background: rgba(79, 140, 255, 0.05); }
.ag-scope-banner.global { border-color: rgba(227, 179, 65, 0.32); background: rgba(227, 179, 65, 0.06); color: #f0c674; }
.ag-scope-card.global { border: 1px solid rgba(227, 179, 65, 0.28); border-radius: 10px; padding: 8px; display: flex; flex-direction: column; gap: 8px; }
.ag-sheet-tools {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--ag-border);
}
.ag-sheet-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 12px;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
}
.ag-sheet-note {
  flex: 0 0 auto;
  padding: 7px 12px calc(7px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--ag-border);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--ag-muted);
  overflow-wrap: anywhere;
}
.ag-ws-current { font-size: 11.5px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-ws-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ag-ws-list { display: flex; flex-direction: column; gap: 5px; }
.ag-ws-row {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  text-align: left;
  background: var(--ag-btn);
  border: 1px solid var(--ag-border);
  color: var(--ag-text);
  border-radius: 8px;
  padding: 8px 10px;
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.ag-ws-row:hover { border-color: var(--ag-accent); }
.ag-ws-grant {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--ag-border);
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.ag-search {
  width: 100%;
  background: #0b1117;
  color: var(--ag-text);
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  padding: 7px 10px;
  font: inherit;
  font-size: 14px;
  outline: none;
  min-height: 38px;
}
.ag-search:focus { border-color: rgba(79, 140, 255, 0.6); }
.ag-check { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--ag-muted); cursor: pointer; user-select: none; -webkit-user-select: none; }
.ag-check input { width: 15px; height: 15px; accent-color: var(--ag-accent); margin: 0; }

/* 会话列表 */
.ag-session-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
}
.ag-session-list-msg { padding: 18px 10px; text-align: center; font-size: 12px; color: var(--ag-muted); line-height: 1.6; }
.ag-session-row {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  border: 1px solid var(--ag-border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.02);
  min-width: 0;
}
.ag-session-row.active { border-color: rgba(79, 140, 255, 0.55); background: rgba(79, 140, 255, 0.08); }
.ag-session-row.archived { opacity: 0.85; }
.ag-session-main {
  appearance: none;
  -webkit-appearance: none;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  padding: 0;
  margin: 0;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  min-width: 0;
}
.ag-session-main:disabled { opacity: 0.6; cursor: default; }
.ag-session-main:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 2px; border-radius: 6px; }
.ag-session-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ag-session-title { flex: 0 1 auto; min-width: 0; font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-session-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 6px; font-size: 10.5px; line-height: 1.4; color: var(--ag-muted); }
.ag-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.03);
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--ag-muted);
  white-space: nowrap;
}
.ag-pill.run { color: #a9ccff; border-color: rgba(79, 140, 255, 0.36); background: rgba(79, 140, 255, 0.12); }
.ag-pill.error { color: #ffa2ab; border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.1); }
.ag-pill.warn { color: #f0c674; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }
.ag-pill.ok { color: #8ee7b1; border-color: rgba(63, 185, 80, 0.35); background: rgba(63, 185, 80, 0.08); }
.ag-session-actions { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.ag-rename { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ag-rename-row { display: flex; gap: 5px; align-items: center; min-width: 0; }
.ag-rename-row .ag-input { font-size: 14px; min-height: 34px; padding: 5px 8px; flex: 1 1 auto; min-width: 0; }

/* 任务面板 */
.ag-tabs {
  flex: 0 0 auto;
  display: flex;
  gap: 6px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--ag-border);
  background: var(--ag-panel2);
}
.ag-tab {
  flex: 1 1 0;
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: transparent;
  color: var(--ag-muted);
  border-radius: 9px;
  min-height: 34px;
  padding: 0 10px;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
}
.ag-tab.active { border-color: rgba(79, 140, 255, 0.5); background: rgba(79, 140, 255, 0.12); color: #bcd7ff; font-weight: 600; }
.ag-tab:focus-visible { outline: 2px solid rgba(79, 140, 255, 0.75); outline-offset: 1px; }
.ag-task-section { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.ag-task-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; font-weight: 600; }
.ag-task-count { font-weight: 400; font-size: 10.5px; color: var(--ag-muted); }
.ag-task-card {
  padding: 9px 10px;
  border: 1px solid var(--ag-border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.018);
  min-width: 0;
}
.ag-task-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 28px 14px;
  text-align: center;
  border: 1px dashed var(--ag-border);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.015);
}
.ag-task-empty-icon { font-size: 24px; opacity: 0.85; line-height: 1; }
.ag-task-empty-title { font-size: 14px; font-weight: 600; color: var(--ag-text); }
.ag-task-empty-text { font-size: 11.5px; line-height: 1.6; color: var(--ag-muted); max-width: 300px; overflow-wrap: anywhere; }
.ag-task-empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 7px; margin-top: 4px; }
.ag-session-control { border-bottom: 1px solid var(--ag-border); padding-bottom: 14px; margin-bottom: 14px; }
.ag-session-control .ag-scope-banner { margin-bottom: 4px; }
.ag-session-block { gap: 6px; }
.ag-session-block .ag-settings-msg { margin-bottom: 2px; }
.ag-subagent-exec-current,
.ag-subagent-exec-values { font-size: 11.5px; line-height: 1.55; color: var(--ag-text); overflow-wrap: anywhere; }
.ag-subagent-time-custom-wrap { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ag-subagent-time-custom-wrap[hidden] { display: none; }
.ag-subagent-time-custom { width: 100%; min-width: 0; }
.ag-check-field.ag-check-danger { color: #ffb3bb; }
.ag-check-field.ag-check-danger input { accent-color: #ff5d6c; }
.ag-task-objective {
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  padding: 8px 10px;
}
.ag-goal-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ag-blocked {
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: #ffb3bb;
  border: 1px solid rgba(255, 93, 108, 0.3);
  background: rgba(255, 93, 108, 0.07);
  border-radius: 8px;
  padding: 6px 8px;
}
.ag-todo-list { display: flex; flex-direction: column; gap: 5px; }
.ag-todo {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 5px 8px;
  font-size: 12.5px;
  line-height: 1.5;
  border: 1px solid var(--ag-border);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.02);
  min-width: 0;
}
.ag-todo-icon { flex: 0 0 auto; width: 16px; text-align: center; line-height: 1.4; }
.ag-todo.pending .ag-todo-icon { color: var(--ag-muted); }
.ag-todo.in_progress .ag-todo-icon { color: #f0c674; }
.ag-todo.completed .ag-todo-icon { color: #7ee2a8; }
.ag-todo-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.ag-todo.completed .ag-todo-text { text-decoration: line-through; color: var(--ag-muted); }
.ag-todo-status { flex: 0 0 auto; font-size: 10px; line-height: 1.6; color: var(--ag-muted); white-space: nowrap; }

/* 后台任务（当前会话） */
.ag-bg-job {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 8px;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
  min-width: 0;
}
.ag-bg-job.state-error { border-color: rgba(255, 93, 108, 0.35); }
.ag-bg-job.state-cancelled { border-color: rgba(227, 179, 65, 0.30); }
.ag-bg-job-label {
  flex: 1 1 120px;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.ag-bg-job .ag-goal-meta .ag-pill { font-size: 10.5px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.ag-bg-job-summary { font-size: 11px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-bg-job-summary.error { color: #ffb3bb; }
.ag-bg-job-summary.ok { color: #9be7b9; }
.ag-bg-job-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.ag-bg-jobs-note { font-size: 10px; line-height: 1.45; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-bg-jobs-section .ag-loading { font-size: 11px; }

/* 设置表单 */
.ag-form { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.ag-form-section-title { margin-top: 4px; font-size: 12px; font-weight: 600; color: var(--ag-text); }
.ag-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 12px; color: var(--ag-muted); }
.ag-field-label { font-size: 11.5px; color: var(--ag-muted); }
.ag-field input[type="text"], .ag-field input[type="url"], .ag-field input[type="number"], .ag-field input[type="password"] {
  width: 100%;
  min-height: 38px;
  background: #0b1117;
  color: var(--ag-text);
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  padding: 7px 10px;
  font: inherit;
  font-size: 14px;
  outline: none;
  min-width: 0;
}
.ag-field select.ag-select {
  width: 100%;
  min-height: 38px;
  background: #0b1117;
  color: var(--ag-text);
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  padding: 7px 10px;
  font: inherit;
  font-size: 14px;
  outline: none;
  min-width: 0;
}
.ag-field select.ag-select:focus { border-color: rgba(79, 140, 255, 0.6); box-shadow: 0 0 0 2px rgba(79, 140, 255, 0.12); }
.ag-field select.ag-select:disabled { opacity: 0.55; }
.ag-field input:focus { border-color: rgba(79, 140, 255, 0.6); box-shadow: 0 0 0 2px rgba(79, 140, 255, 0.12); }
.ag-field input:disabled { opacity: 0.55; }
.ag-field-hint { font-size: 10.5px; line-height: 1.45; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-field-hint.warn { color: #f0c674; }
.ag-field-hint.ok { color: #8ee7b1; }
.ag-key-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.ag-key-row input { flex: 1 1 180px; min-width: 0; }
.ag-key-status {
  flex: 0 0 auto;
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--ag-border);
  white-space: nowrap;
}
.ag-key-status.configured { color: #8ee7b1; border-color: rgba(63, 185, 80, 0.38); background: rgba(63, 185, 80, 0.1); }
.ag-key-status.missing { color: #f0c674; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }
.ag-check-field { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--ag-text); cursor: pointer; user-select: none; -webkit-user-select: none; }
.ag-check-field input { width: 16px; height: 16px; accent-color: var(--ag-accent); margin: 0; flex: 0 0 auto; }
.ag-settings-msg {
  font-size: 12px;
  line-height: 1.5;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--ag-border);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.ag-settings-msg.error { color: #ffb3bb; border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.08); }
.ag-settings-msg.ok { color: #9be7b9; border-color: rgba(63, 185, 80, 0.35); background: rgba(63, 185, 80, 0.08); }
.ag-settings-msg.warn { color: #f0c674; border-color: rgba(227, 179, 65, 0.35); background: rgba(227, 179, 65, 0.08); }
.ag-form-note { font-size: 10.5px; line-height: 1.5; color: var(--ag-muted); overflow-wrap: anywhere; }
.ag-api-list { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ag-api-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
  min-width: 0;
}
.ag-api-info { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
.ag-api-id { font-size: 11px; color: var(--ag-text); overflow-wrap: anywhere; word-break: break-all; min-width: 0; }
.ag-api-current { flex: 0 0 auto; font-size: 10px; color: #8ee7b1; border: 1px solid rgba(63, 185, 80, 0.35); border-radius: 999px; padding: 2px 6px; }
.ag-form-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 7px; margin-top: 2px; }
.ag-test-result {
  font-size: 12px;
  line-height: 1.55;
  border: 1px solid var(--ag-border);
  border-radius: 10px;
  padding: 8px 10px;
  overflow-wrap: anywhere;
}
.ag-test-result.ok { border-color: rgba(63, 185, 80, 0.35); background: rgba(63, 185, 80, 0.07); color: #c2f3d5; }
.ag-test-result.error { border-color: rgba(255, 93, 108, 0.4); background: rgba(255, 93, 108, 0.07); color: #ffbcc3; }
.ag-model-list { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; max-height: 170px; overflow: auto; -webkit-overflow-scrolling: touch; }
.ag-model-btn {
  appearance: none;
  -webkit-appearance: none;
  border: 1px solid var(--ag-border);
  background: rgba(255, 255, 255, 0.04);
  color: var(--ag-text);
  border-radius: 8px;
  padding: 3px 7px;
  min-height: 26px;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ag-model-btn:hover { border-color: rgba(79, 140, 255, 0.5); }
.ag-model-more { font-size: 10.5px; color: var(--ag-muted); margin-top: 4px; }

/* FAB */
.ag-fab {
  position: fixed;
  left: 0;
  right: auto;
  top: calc(38% + 64px);
  bottom: auto;
  transform: translateY(-50%);
  z-index: 1;
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  width: 38px;
  height: 56px;
  min-height: 56px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-left: 0;
  border-radius: 0 16px 16px 0;
  background: linear-gradient(135deg, #3f6dff, #8a4dff);
  color: #fff;
  font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  line-height: 1;
  cursor: pointer;
  box-shadow: 6px 8px 24px rgba(39, 72, 200, 0.4);
  touch-action: manipulation;
  user-select: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
}
.ag-fab:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.8); outline-offset: 2px; }
.ag-fab-icon { font-size: 13px; line-height: 1; }
.ag-fab-label { font-size: 9px; line-height: 1; letter-spacing: 0.2px; }

@media (max-width: 820px) {
  .ag-app { align-items: stretch; justify-content: stretch; }
  .ag-panel {
    width: 100vw;
    height: 100vh;
    height: 100dvh;
    max-height: 100dvh;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .ag-top { padding-top: calc(8px + env(safe-area-inset-top, 0px)); }
  .ag-sheet, .ag-sheet.ag-sessions, .ag-sheet.ag-tasks, .ag-sheet.ag-controls, .ag-sheet.ag-usage, .ag-sheet.ag-workspace, .ag-sheet.ag-settings {
    width: 100%;
    border-left: 0;
    border-right: 0;
    box-shadow: none;
  }
  .ag-sub { font-size: 10px; }
  .ag-dev-badge { font-size: 10px; padding: 1px 6px; }
  .ag-top { gap: 3px; padding-left: 3px; padding-right: 3px; }
  .ag-top .ag-btn { padding-left: 5px; padding-right: 5px; font-size: 11.5px; }
  .ag-top-actions { gap: 0; }
  .ag-top-meters { gap: 3px; }
  .ag-top-meter { padding: 2px 4px 2px 2px; gap: 2px; }
  .ag-top-meter-label { display: none; }
  .ag-top-meter-value { font-size: 10px; }
  .ag-status-pill { padding: 1px 6px; font-size: 10px; }
  .ag-sub-ws-btn, .ag-sub-toggle { font-size: 10px; padding-left: 7px; padding-right: 7px; }
  .ag-metric-row { padding: 4px 8px; gap: 4px 6px; }
  .ag-quickbar { gap: 4px; }
  .ag-quickbar .ag-quick-btn { padding-left: 8px; padding-right: 8px; }
  .ag-quickbar .ag-thinking-btn { gap: 4px; }
  .ag-thinking-btn { font-size: 10.5px; padding: 0 8px; }
}
@media (pointer: coarse) {
  .ag-input, .ag-search, .ag-field input[type="text"], .ag-field input[type="url"], .ag-field input[type="number"], .ag-field input[type="password"], .ag-field select.ag-select, .ag-field textarea.ag-input {
    font-size: 16px;
  }
  .ag-quick-btn { min-height: 34px; }
  .ag-team-head, .ag-team-chip, .ag-team-tasks-btn { min-height: 32px; }
  .ag-thinking-btn { min-height: 34px; }
  .ag-actions .ag-btn { min-height: 36px; }
  .ag-sub-toggle { min-height: 30px; }
  .ag-tab { min-height: 36px; }
  .ag-btn.mini { min-height: 34px; }
  .ag-copy, .ag-mini-btn { min-height: 30px; padding-left: 9px; padding-right: 9px; }
}
@media (prefers-reduced-motion: reduce) {
  .ag-spinner { animation: none; }
  .ag-btn:active:not(:disabled) { transform: none; }
}
`;
  AG.AGENT_UI_STYLES = css;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
