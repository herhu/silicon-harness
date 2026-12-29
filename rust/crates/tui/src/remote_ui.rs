/// Self-contained mobile-first dark-obsidian PWA served directly by `silicon-harness --remote`.
/// Supports rich Markdown (headings, lists, task items, blockquotes, GFM tables, safe links,
/// code blocks with Copy) and lazy-loaded, cached dark-themed Mermaid diagrams (`securityLevel: "strict"`).
pub const REMOTE_MOBILE_HTML: &str = r##"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="theme-color" content="#09090B" />
<title>Colo Remote</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #09090B;
    --bar: #0D0F14;
    --surface: #141720;
    --border: rgba(255, 255, 255, 0.11);
    --text: #F4F7FC;
    --muted: #94A3B8;
    --emerald: #2EE8B6;
    --sky: #38BDF8;
    --violet: #A855F7;
    --amber: #F59E0B;
    --rose: #FB7185;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; height: 100%; width: 100%;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    overflow: hidden;
  }
  code, pre, .mono {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
  }
  .app {
    display: flex; flex-direction: column;
    height: 100dvh; max-width: 720px; margin: 0 auto;
    background: var(--bg);
  }
  header {
    padding: max(10px, env(safe-area-inset-top)) 14px 10px;
    background: var(--bar); border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .colo-island {
    --island-accent: #73D1FF;
    --island-glow: rgba(115, 209, 255, 0.14);
    display: flex; align-items: center; gap: 8px;
    padding: 6px 12px 6px 9px;
    border-radius: 999px;
    background: #050608;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 2px 14px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.04);
    transition: border-color 0.3s ease, box-shadow 0.3s ease;
    overflow: hidden;
  }
  .colo-island.active {
    border-color: color-mix(in srgb, var(--island-accent) 42%, rgba(255, 255, 255, 0.1));
    box-shadow: 0 2px 16px rgba(0, 0, 0, 0.6), 0 0 18px var(--island-glow), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  }
  #pet { width: 28px; height: 28px; image-rendering: pixelated; flex-shrink: 0; }
  .magic-stream {
    flex: 1; height: 26px; min-width: 48px; display: block;
    pointer-events: none;
  }
  .island-readout {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; font-weight: 650; font-variant-numeric: tabular-nums;
    color: #E2E8F0; white-space: nowrap; flex-shrink: 0;
    letter-spacing: -0.01em;
    transition: color 0.25s ease, text-shadow 0.25s ease;
  }
  .colo-island.active .island-readout {
    color: var(--island-accent);
    text-shadow: 0 0 10px var(--island-glow);
  }
  .dot { width: 7px; height: 7px; border-radius: 99px; background: var(--emerald); flex-shrink: 0; }
  .dot.pulse { animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
  .sub-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin-top: 7px;
  }
  .session-title {
    font-size: 13px; font-weight: 600; color: #CBD5E1;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
  }
  .verb { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 170px; }
  .badge {
    font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 99px;
    border: 1px solid rgba(46,232,182,0.35); background: rgba(46,232,182,0.14); color: var(--emerald);
    white-space: nowrap; flex-shrink: 0;
  }
  .badge.direct { border-color: rgba(56,189,248,0.35); background: rgba(56,189,248,0.14); color: var(--sky); }
  .ctx-row {
    display: flex; justify-content: space-between; align-items: center;
    margin-top: 6px; font-size: 11px; color: var(--muted); gap: 8px;
    font-variant-numeric: tabular-nums;
  }
  .bar-track {
    width: 100%; height: 5px; border-radius: 99px; background: rgba(255,255,255,0.1);
    overflow: hidden; margin-top: 4px;
  }
  .bar-fill {
    height: 100%; border-radius: 99px; width: 0%;
    background: linear-gradient(90deg, var(--sky), var(--emerald));
    transition: width 0.25s ease;
  }
  .bar-fill.prefill {
    background: linear-gradient(90deg, #0284C7, #38BDF8, #7DD3FC);
    box-shadow: 0 0 8px rgba(56,189,248,0.45);
  }
  .bar-fill.warn { background: var(--amber); }
  .bar-fill.crit { background: var(--rose); }
  .banner {
    padding: 7px 14px; font-size: 12px; text-align: center; flex-shrink: 0;
    background: rgba(56,189,248,0.14); border-bottom: 1px solid rgba(56,189,248,0.28); color: #BAE6FD;
  }
  .hidden { display: none !important; }
  .chat-stage {
    position: relative; flex: 1; min-height: 0;
    display: flex; flex-direction: column;
  }
  #chat {
    flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch;
    padding: 14px 12px 54px; display: flex; flex-direction: column; gap: 12px;
  }
  .scroll-bottom {
    position: absolute; left: 50%; bottom: 12px;
    transform: translate(-50%, 10px);
    width: 36px; height: 36px; border-radius: 999px;
    background: rgba(20, 23, 32, 0.88);
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    border: 1px solid rgba(255, 255, 255, 0.18);
    color: #F4F7FC; font-size: 16px; font-weight: 600; line-height: 1;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; z-index: 15;
    opacity: 0; pointer-events: none;
    transition: opacity 0.18s ease, transform 0.18s ease;
  }
  .scroll-bottom.show {
    opacity: 1; pointer-events: auto;
    transform: translate(-50%, 0);
  }
  .scroll-bottom:active { background: rgba(56, 189, 248, 0.28); }
  .scroll-bottom.has-new::after {
    content: ""; position: absolute; top: -2px; right: -2px;
    width: 8px; height: 8px; border-radius: 999px;
    background: var(--emerald); border: 1.5px solid #09090B;
  }
  .msg-user {
    align-self: flex-end; max-width: 85%;
    padding: 9px 13px; border-radius: 16px 16px 4px 16px;
    background: rgba(56,189,248,0.2); border: 1px solid rgba(56,189,248,0.34);
    font-size: 14px; line-height: 1.45; white-space: pre-wrap; word-break: break-word;
  }
  .msg-asst-wrap { display: flex; flex-direction: column; gap: 6px; max-width: 96%; width: fit-content; align-self: flex-start; min-width: 0; }
  .msg-asst {
    padding: 11px 14px; border-radius: 16px 16px 16px 4px;
    background: rgba(255,255,255,0.045); border: 1px solid var(--border);
    font-size: 14px; line-height: 1.52; word-break: break-word; max-width: 100%; overflow: hidden;
  }
  /* --- Rich Markdown Typography --- */
  .msg-asst p { margin: 0 0 8px; }
  .msg-asst p:last-child { margin-bottom: 0; }
  .msg-asst h1, .msg-asst h2, .msg-asst h3, .msg-asst h4 {
    margin: 12px 0 6px; font-weight: 650; line-height: 1.3; color: #FFFFFF;
  }
  .msg-asst h1:first-child, .msg-asst h2:first-child, .msg-asst h3:first-child, .msg-asst h4:first-child {
    margin-top: 0;
  }
  .msg-asst h1 { font-size: 17px; padding-bottom: 4px; border-bottom: 1px solid rgba(255,255,255,0.12); }
  .msg-asst h2 { font-size: 15.5px; padding-bottom: 3px; border-bottom: 1px solid rgba(255,255,255,0.08); }
  .msg-asst h3 { font-size: 14.5px; color: #E2E8F0; }
  .msg-asst h4 { font-size: 13.5px; color: #CBD5E1; text-transform: uppercase; letter-spacing: 0.03em; }
  .msg-asst hr {
    border: none; border-top: 1px solid rgba(255,255,255,0.12); margin: 10px 0;
  }
  .msg-asst blockquote {
    margin: 8px 0; padding: 7px 11px;
    border-left: 3px solid var(--sky);
    background: rgba(56,189,248,0.08);
    border-radius: 0 8px 8px 0;
    color: #CBD5E1;
  }
  .msg-asst ul, .msg-asst ol {
    margin: 6px 0 8px; padding-left: 20px;
  }
  .msg-asst li { margin: 3px 0; }
  .msg-asst li.task { list-style: none; margin-left: -16px; display: flex; gap: 7px; align-items: flex-start; }
  .msg-asst .chk {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; border-radius: 4px; margin-top: 2px; flex-shrink: 0;
    font-size: 11px; font-weight: 700;
    border: 1px solid rgba(255,255,255,0.28); color: transparent;
  }
  .msg-asst .chk.done {
    background: rgba(46,232,182,0.22); border-color: var(--emerald); color: var(--emerald);
  }
  .msg-asst a {
    color: var(--sky); text-decoration: underline; text-decoration-color: rgba(56,189,248,0.45);
    word-break: break-all;
  }
  .msg-asst del { color: var(--muted); text-decoration: line-through; }
  .msg-asst code.inline {
    background: rgba(255,255,255,0.09); padding: 1px 5px; border-radius: 5px;
    font-size: 12.5px; color: #A7F3D0;
  }
  .md-table-wrap {
    margin: 8px 0; overflow-x: auto; -webkit-overflow-scrolling: touch;
    border-radius: 10px; border: 1px solid rgba(255,255,255,0.12);
    background: #080A0E; max-width: 100%;
  }
  .md-table {
    width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 240px;
  }
  .md-table th, .md-table td {
    padding: 7px 10px; border-bottom: 1px solid rgba(255,255,255,0.08);
    text-align: left; vertical-align: top;
  }
  .md-table th {
    background: rgba(255,255,255,0.06); color: #E2E8F0; font-weight: 600; white-space: nowrap;
  }
  .md-table tr:last-child td { border-bottom: none; }
  .code-box, .mermaid-box {
    margin: 8px 0; border-radius: 10px; overflow: hidden;
    background: #050608; border: 1px solid rgba(255,255,255,0.12);
    max-width: 100%;
  }
  .code-hdr {
    display: flex; justify-content: space-between; align-items: center; gap: 8px;
    padding: 5px 10px; background: rgba(255,255,255,0.055);
    font-size: 11px; color: var(--muted);
  }
  .code-actions { display: inline-flex; align-items: center; gap: 6px; }
  .hdr-btn {
    background: none; border: none; color: var(--emerald); font-size: 11px; font-weight: 600;
    cursor: pointer; padding: 2px 6px; border-radius: 5px;
  }
  .hdr-btn.sec { color: var(--sky); }
  .hdr-btn:active { background: rgba(255,255,255,0.08); }
  .code-box pre, .mermaid-box pre {
    margin: 0; padding: 10px; overflow-x: auto; font-size: 12px; color: #A7F3D0; line-height: 1.45;
  }
  .mermaid-svg {
    padding: 12px; overflow-x: auto; -webkit-overflow-scrolling: touch;
    background: #050608; text-align: center;
  }
  .mermaid-svg svg {
    max-width: 100%; height: auto; display: inline-block;
  }
  .mermaid-status {
    padding: 10px 12px; font-size: 12px; color: var(--muted); text-align: center;
  }
  .think-btn {
    align-self: flex-start; display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 10px; border-radius: 10px; font-size: 12px;
    background: rgba(168,85,247,0.12); border: 1px solid rgba(168,85,247,0.28);
    color: #E9D5FF; cursor: pointer;
  }
  .think-body {
    padding: 8px 10px; border-radius: 10px; font-size: 12px; line-height: 1.45;
    background: rgba(0,0,0,0.45); border: 1px solid rgba(168,85,247,0.2);
    color: var(--muted); white-space: pre-wrap; word-break: break-word;
  }
  .tool-row { display: flex; flex-wrap: wrap; gap: 5px; }
  .tool-pill {
    padding: 3px 9px; border-radius: 99px; font-size: 11.5px;
    background: rgba(245,158,11,0.14); border: 1px solid rgba(245,158,11,0.3); color: #FDE68A;
  }
  .tool-pill.done {
    background: rgba(46,232,182,0.1); border-color: rgba(46,232,182,0.26); color: #A7F3D0;
  }
  .tool-pill.err {
    background: rgba(251,113,133,0.14); border-color: rgba(251,113,133,0.3); color: #FECDD3;
  }
  .term-card {
    background: #07090F; border: 1px solid rgba(255,255,255,0.12);
    border-radius: 12px; overflow: hidden; width: 100%; max-width: 100%;
  }
  .term-hdr {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 10px; background: rgba(255,255,255,0.045);
    font-size: 11.5px; color: #CBD5E1; cursor: pointer; user-select: none;
  }
  .term-hdr-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .term-title { font-weight: 600; color: #E2E8F0; white-space: nowrap; }
  .term-stats { color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .term-chev { color: var(--muted); font-size: 11px; flex-shrink: 0; }
  .term-step { border-top: 1px solid rgba(255,255,255,0.06); }
  .term-step-btn {
    display: flex; align-items: flex-start; gap: 7px; padding: 7px 10px;
    width: 100%; background: none; border: none; color: #E2E8F0;
    text-align: left; cursor: pointer; font-size: 12px; line-height: 1.35;
  }
  .term-step-btn:active { background: rgba(255,255,255,0.04); }
  .t-dot { width: 13px; flex-shrink: 0; text-align: center; font-weight: 700; margin-top: 1px; }
  .t-dot.run { color: var(--amber); animation: pulse 1.2s ease-in-out infinite; }
  .t-dot.ok { color: var(--emerald); }
  .t-dot.err { color: var(--rose); }
  .t-dot.bg { color: var(--sky); }
  .t-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .t-line { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; min-width: 0; }
  .t-label { font-weight: 550; color: #F1F5F9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t-meta { font-size: 10.5px; color: var(--muted); white-space: nowrap; flex-shrink: 0; font-variant-numeric: tabular-nums; }
  .t-prev { font-size: 11px; color: #94A3B8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t-exp { color: var(--muted); font-size: 11px; flex-shrink: 0; margin-top: 1px; }
  .term-drawer { background: #040508; border-top: 1px solid rgba(255,255,255,0.06); }
  .term-drawer-hdr {
    display: flex; justify-content: space-between; align-items: center;
    padding: 4px 10px; background: rgba(255,255,255,0.03);
    font-size: 10.5px; color: var(--muted);
  }
  .term-out {
    margin: 0; padding: 8px 10px; font-size: 11.5px; line-height: 1.42;
    color: #A7F3D0; max-height: 220px; overflow: auto;
    -webkit-overflow-scrolling: touch; white-space: pre-wrap; word-break: break-word;
  }
  .term-out.err { color: #FECDD3; }
  .footer {
    position: relative; background: var(--bar); border-top: 1px solid var(--border);
    padding: 8px 12px max(10px, env(safe-area-inset-bottom)); flex-shrink: 0;
  }
  .queue-tray {
    background: #10131B; border: 1px solid rgba(56, 189, 248, 0.24);
    border-radius: 12px; margin-bottom: 8px; overflow: hidden;
  }
  .queue-hdr {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 10px; background: rgba(56, 189, 248, 0.08);
    font-size: 11.5px; color: #E2E8F0; cursor: pointer; user-select: none;
  }
  .queue-hdr-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .queue-title { font-weight: 600; white-space: nowrap; }
  .queue-count {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 99px;
    background: rgba(56, 189, 248, 0.2); border: 1px solid rgba(56, 189, 248, 0.38);
    color: var(--sky); font-size: 10.5px; font-weight: 700;
  }
  .queue-hint { color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .queue-chev { color: var(--muted); font-size: 11px; flex-shrink: 0; }
  .queue-list { max-height: 140px; overflow-y: auto; -webkit-overflow-scrolling: touch; }
  .queue-item {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 8px 6px 10px; border-top: 1px solid rgba(255,255,255,0.06);
  }
  .queue-text {
    flex: 1; min-width: 0; font-size: 12.5px; color: #E2E8F0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .queue-actions { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .q-btn {
    width: 28px; height: 26px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.12);
    background: rgba(255,255,255,0.05); color: #E2E8F0; font-size: 13px; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  }
  .q-btn.send { color: var(--sky); border-color: rgba(56,189,248,0.34); background: rgba(56,189,248,0.1); }
  .q-btn.send:active { background: rgba(56,189,248,0.26); }
  .q-btn.edit:active { background: rgba(255,255,255,0.14); }
  .q-btn.del { color: #FECDD3; border-color: rgba(251,113,133,0.28); background: rgba(251,113,133,0.08); }
  .q-btn.del:active { background: rgba(251,113,133,0.24); }
  .slash-pop {
    position: absolute; left: 12px; right: 12px; bottom: calc(100% + 6px);
    max-height: 240px; overflow-y: auto; border-radius: 14px;
    background: #13161E; border: 1px solid rgba(255,255,255,0.16);
    box-shadow: 0 -10px 30px rgba(0,0,0,0.55); z-index: 20; padding: 4px;
  }
  .slash-item {
    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 9px 11px; border: none; border-radius: 10px; background: transparent;
    color: var(--text); text-align: left; cursor: pointer; font-size: 13px;
  }
  .slash-item:active, .slash-item.active { background: rgba(56,189,248,0.16); }
  .slash-cmd { color: var(--emerald); font-weight: 600; flex-shrink: 0; }
  .slash-desc { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stop-btn {
    width: 38px; height: 38px; border-radius: 999px;
    background: rgba(251,113,133,0.18); border: 1px solid rgba(251,113,133,0.42);
    color: #FECDD3; font-size: 14px; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; flex-shrink: 0;
  }
  .stop-btn:active { background: rgba(251,113,133,0.34); }
  form.composer { display: flex; gap: 8px; align-items: center; }
  #input {
    flex: 1; min-width: 0; border-radius: 99px; padding: 10px 15px; font-size: 15px;
    background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.15);
    color: var(--text); outline: none;
  }
  #input:focus { border-color: rgba(56,189,248,0.65); }
  #send {
    border: none; border-radius: 99px; padding: 10px 16px; font-size: 14px; font-weight: 600;
    background: var(--emerald); color: #05080B; cursor: pointer; flex-shrink: 0;
    transition: background 0.2s ease;
  }
  #send.queue-mode { background: var(--sky); color: #05080B; }
  #send:disabled { opacity: 0.45; }
  .gate {
    flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 28px; text-align: center; gap: 12px;
  }
  .gate-code {
    padding: 10px 16px; border-radius: 16px; font-size: 20px; font-weight: 700;
    background: rgba(251,113,133,0.15); border: 1px solid rgba(251,113,133,0.35); color: #FECDD3;
  }
  .gate-code.info {
    background: rgba(56,189,248,0.15); border-color: rgba(56,189,248,0.35); color: #BAE6FD;
  }
  .gate h2 { margin: 0; font-size: 18px; }
  .gate p { margin: 0; font-size: 13.5px; color: var(--muted); max-width: 320px; line-height: 1.5; }
  .empty { text-align: center; color: var(--muted); font-size: 13px; margin-top: 32px; }
</style>
</head>
<body>
<div class="app">
  <header>
    <div id="colo-island" class="colo-island">
      <canvas id="pet" width="16" height="16"></canvas>
      <canvas id="magic-stream" class="magic-stream"></canvas>
      <div id="island-readout" class="island-readout mono">
        <span id="conn-dot" class="dot pulse"></span>
        <span id="verb" class="verb">Connecting…</span>
      </div>
    </div>
    <div class="sub-row">
      <span id="session-title" class="session-title">Colo Remote</span>
      <span id="mode-badge" class="badge mono">Live Mirror</span>
    </div>
    <div class="ctx-row mono">
      <span id="ctx-label">0% · —</span>
      <span id="meta-label">KV — · — t/s</span>
    </div>
    <div class="bar-track"><div id="ctx-bar" class="bar-fill"></div></div>
  </header>

  <div id="locked-banner" class="banner hidden">
    Mac locked · running on <strong>Direct Rust</strong> (saved to companion <code>(Remote)</code> chat)
  </div>

  <div id="gate" class="gate hidden">
    <div id="gate-code" class="gate-code mono">●</div>
    <h2 id="gate-title">Waiting for QR Pairing</h2>
    <p id="gate-desc">Open Colo → Remote on your Mac and scan the QR code to connect privately.</p>
  </div>

  <div class="chat-stage">
    <main id="chat"></main>
    <button type="button" id="scroll-bottom" class="scroll-bottom" aria-label="Scroll to bottom" title="Jump to bottom">↓</button>
  </div>

  <footer id="footer" class="footer hidden">
    <div id="slash-pop" class="slash-pop hidden" role="listbox" aria-label="Slash commands"></div>
    <div id="queue-tray" class="queue-tray hidden"></div>
    <form id="form" class="composer">
      <input id="input" type="text" autocomplete="off" autocapitalize="sentences" placeholder="Message or type / for commands…" />
      <button type="button" id="stop-btn" class="stop-btn hidden" aria-label="Stop" title="Stop current turn">■</button>
      <button id="send" type="submit">Send</button>
    </form>
  </footer>
</div>

<script>
(() => {
  const SLASH_COMMANDS = [
    { cmd: "/plan", desc: "Read-only planning mode", insert: "/plan " },
    { cmd: "/approve", desc: "Approve active plan & unlock tools", send: "/approve" },
    { cmd: "/explore", desc: "Latent Synthesis brainstorming", insert: "/explore " },
    { cmd: "/project", desc: "Bind or manage sandboxed project", insert: "/project " },
    { cmd: "/sleep", desc: "Consolidate pending memories now", send: "/sleep" },
    { cmd: "/memory", desc: "List or manage consolidated memories", insert: "/memory " },
    { cmd: "/compact", desc: "Compact context now", send: "/compact" },
    { cmd: "/rescue", desc: "Write clean low-context session file", send: "/rescue" },
    { cmd: "/fast", desc: "Force 384-tok fast cap for this turn", insert: "/fast " },
    { cmd: "/deep", desc: "Force full thinking budget", insert: "/deep " },
    { cmd: "/learn", desc: "Save a durable rule or dead-end", insert: "/learn " },
    { cmd: "/status", desc: "Show live harness & context breakdown", send: "/status" },
    { cmd: "/help", desc: "Show command reference", send: "/help" }
  ];

  const islandEl = document.getElementById("colo-island");
  const petCanvas = document.getElementById("pet");
  const streamCanvas = document.getElementById("magic-stream");
  const connDot = document.getElementById("conn-dot");
  const chatEl = document.getElementById("chat");
  const scrollBtn = document.getElementById("scroll-bottom");
  const gateEl = document.getElementById("gate");
  const footerEl = document.getElementById("footer");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const stopBtn = document.getElementById("stop-btn");
  const queueTray = document.getElementById("queue-tray");
  const slashPop = document.getElementById("slash-pop");
  const verbEl = document.getElementById("verb");
  const titleEl = document.getElementById("session-title");
  const modeBadge = document.getElementById("mode-badge");
  const lockedBanner = document.getElementById("locked-banner");
  const ctxLabel = document.getElementById("ctx-label");
  const metaLabel = document.getElementById("meta-label");
  const ctxBar = document.getElementById("ctx-bar");

  const STATE_ACCENTS = {
    prefilling: "#38BDF8",
    thinking: "#B880FF",
    generating: "#2EE8B6",
    tool: "#FFB838",
    loop_caught: "#FF8524",
    plan_blocked: "#FB7185",
    sleeping: "#818CF8",
    needs_action: "#F472B6",
    idle: "#73D1FF"
  };

  const SPINNER_VERBS = {
    prefilling: ["Hydrating", "Ingesting", "Warming KV", "Scanning", "Indexing", "Absorbing", "Digesting", "Attending"],
    thinking: ["Cogitating", "Pondering", "Simmering", "Brewing", "Percolating", "Synthesizing", "Mulling", "Deciphering", "Ruminating", "Tinkering"],
    generating: ["Composing", "Weaving", "Crafting", "Streaming", "Forging", "Sculpting", "Polishing", "Spinning"],
    tool: ["Executing", "Inspecting", "Probing", "Crunching", "Wrenching", "Grepping", "Compiling", "Orchestrating"],
    loop_caught: ["Untangling!", "Unlooping!", "Rerouting!", "Escaping!", "Rescuing!"],
    plan_blocked: ["Shielded!", "Guarding!", "Read-Only!", "Sandboxed!"],
    sleeping: ["Dreaming", "Consolidating", "Distilling", "Stargazing", "Archiving"],
    needs_action: ["Action!", "Approve?", "Confirm?", "Review?"]
  };

  function isActiveState(st) {
    return Boolean(st && st !== "idle" && STATE_ACCENTS[st]);
  }

  let petState = "idle";
  let lastIslandState = "idle";
  let verbIndex = 0;
  let lastHud = null;
  let liveActiveTool = "";
  let manualVerbOverride = null;
  let lastSendAtMs = 0;
  let petTick = 0;
  let streaming = false;
  let liveWrap = null;
  let liveTextBuf = "";
  let liveThinkBuf = "";
  let liveTools = [];
  let liveTermCollapsed = false;
  const openLiveToolKeys = new Set();
  let queuedMessages = [];
  let queuePaused = false;
  let queueCollapsed = false;
  let es = null;

  // --- Lazy-loaded Mermaid v11 engine with SVG cache ---
  let mermaidPromise = null;
  let mermaidReady = false;
  let mermaidSeq = 0;
  const mermaidSvgCache = new Map();

  function loadMermaid() {
    if (mermaidReady && window.mermaid) return Promise.resolve(window.mermaid);
    if (mermaidPromise) return mermaidPromise;
    mermaidPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js";
      s.async = true;
      s.onload = () => {
        try {
          window.mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: "dark",
            themeVariables: {
              background: "#050608",
              primaryColor: "#141720",
              primaryTextColor: "#F4F7FC",
              primaryBorderColor: "#2EE8B6",
              lineColor: "#38BDF8",
              secondaryColor: "#1B2030",
              tertiaryColor: "#0D0F14",
              fontFamily: "-apple-system, BlinkMacSystemFont, SF Pro Text, sans-serif"
            }
          });
          mermaidReady = true;
          resolve(window.mermaid);
        } catch (err) {
          reject(err);
        }
      };
      s.onerror = () => reject(new Error("mermaid offline"));
      document.head.appendChild(s);
    });
    return mermaidPromise;
  }

  async function renderMermaidBoxes(root) {
    const boxes = (root || chatEl).querySelectorAll(".mermaid-box[data-rendered='0']");
    if (!boxes.length) return;
    let mm = null;
    try {
      mm = await loadMermaid();
    } catch {
      for (const box of boxes) {
        box.dataset.rendered = "err";
        const svgDiv = box.querySelector(".mermaid-svg");
        const pre = box.querySelector("pre");
        if (svgDiv) svgDiv.classList.add("hidden");
        if (pre) pre.classList.remove("hidden");
      }
      return;
    }
    for (const box of boxes) {
      const pre = box.querySelector("pre");
      const svgDiv = box.querySelector(".mermaid-svg");
      const toggleBtn = box.querySelector(".mm-toggle");
      if (!pre || !svgDiv) continue;
      const code = pre.textContent || "";
      if (!code.trim()) continue;
      if (mermaidSvgCache.has(code)) {
        svgDiv.innerHTML = mermaidSvgCache.get(code);
        box.dataset.rendered = "1";
        continue;
      }
      try {
        const id = "mm-colo-" + (++mermaidSeq);
        const out = await mm.render(id, code);
        if (out && out.svg) {
          mermaidSvgCache.set(code, out.svg);
          svgDiv.innerHTML = out.svg;
          box.dataset.rendered = "1";
          if (toggleBtn) toggleBtn.classList.remove("hidden");
        }
      } catch {
        // Invalid syntax or partial diagram: cleanly show raw source instead of error SVG
        box.dataset.rendered = "err";
        svgDiv.classList.add("hidden");
        pre.classList.remove("hidden");
        if (toggleBtn) toggleBtn.classList.add("hidden");
      }
    }
  }

  function hexToRgba(hex, alpha) {
    const clean = (hex || "#73D1FF").replace("#", "");
    const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
    const rv = (n >> 16) & 255, gv = (n >> 8) & 255, bv = n & 255;
    return `rgba(${rv}, ${gv}, ${bv}, ${alpha})`;
  }

  function drawPet() {
    const ctx = petCanvas.getContext("2d");
    ctx.clearRect(0, 0, 16, 16);
    const r = (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(x, y, w, h); };
    const ac = STATE_ACCENTS[petState] || STATE_ACCENTS.idle;
    const bob = (petState === "generating" || petState === "tool") && (petTick % 2 === 1) ? 1 : 0;
    r(7, 1, 2, 1, "#5C6375"); r(petTick % 6 === 0 ? 9 : 8, 0, 1, 1, ac); r(7, 2, 1, 2, "#3B404D");
    r(3, 4, 10, 7, "#242630"); r(4, 3, 8, 1, "#5C6375");
    r(2, 5, 1, 5, "#3B404D"); r(13, 5, 1, 5, "#3B404D"); r(4, 11, 8, 1, "#242630"); r(4, 5, 8, 5, "#0D0F14");
    if (petState === "prefilling") {
      const scanX = 4 + (petTick % 7);
      ctx.globalAlpha = 0.25; r(5, 7, 1, 1, ac); r(10, 7, 1, 1, ac);
      ctx.globalAlpha = 0.45; r(scanX, 5, 2, 5, ac);
      ctx.globalAlpha = 1; r(scanX, 7, 1, 1, ac);
    } else if (petState === "thinking") {
      const p = petTick % 3;
      ctx.globalAlpha = p === 0 ? 1 : 0.3; r(5, 7, 1, 1, ac);
      ctx.globalAlpha = p === 1 ? 1 : 0.3; r(7, 7, 2, 1, ac);
      ctx.globalAlpha = p === 2 ? 1 : 0.3; r(10, 7, 1, 1, ac);
      ctx.globalAlpha = 1;
    } else if (petState === "generating") {
      r(5, 6, 2, 2, ac); r(9, 6, 2, 2, ac); r(6, 9, 4, 1, ac);
    } else if (petState === "tool") {
      r(5, 6, 1, 1, ac); r(6, 7, 1, 1, ac); r(5, 8, 1, 1, ac);
      if (petTick % 2 === 0) r(8, 8, 3, 1, ac);
    } else if (petState === "loop_caught") {
      r(5, 6, 1, 1, ac); r(6, 7, 1, 1, ac); r(5, 8, 1, 1, ac);
      r(10, 6, 1, 1, ac); r(9, 7, 1, 1, ac); r(10, 8, 1, 1, ac);
    } else if (petState === "plan_blocked") {
      r(7, 5, 2, 1, ac); r(6, 6, 4, 3, ac); r(7, 9, 2, 1, ac);
      r(7, 6, 2, 2, "#0D0F14");
    } else if (petState === "sleeping") {
      r(5, 8, 2, 1, ac); r(9, 8, 2, 1, ac);
      const zy = petTick % 4 < 2 ? 4 : 3;
      r(12, zy, 1, 1, ac); r(13, zy - 1, 1, 1, ac);
    } else if (petState === "needs_action") {
      if (petTick % 2 === 0) {
        r(7, 5, 2, 3, ac); r(7, 9, 2, 1, ac);
      } else {
        ctx.globalAlpha = 0.45; r(7, 5, 2, 3, ac); r(7, 9, 2, 1, ac); ctx.globalAlpha = 1;
      }
    } else {
      if (petTick % 16 === 0) { r(5, 7, 2, 1, ac); r(9, 7, 2, 1, ac); }
      else { r(5, 6, 2, 2, ac); r(9, 6, 2, 2, ac); r(5, 6, 1, 1, "#FFF"); r(9, 6, 1, 1, "#FFF"); }
    }
    r(5, 12, 6, 2, "#3B404D"); r(7, 12, 2, 1, ac);
    r(3, 12 + bob, 2, 2, "#242630"); r(11, 13 - bob, 2, 2, "#242630");
    r(5, 14, 2, 2, "#242630"); r(9, 14, 2, 2, "#242630");
    petTick++;
  }
  drawPet();
  setInterval(drawPet, 220);

  // --- 60fps battery-friendly magic particle stream (active states only) ---
  let particles = [];
  let streamRaf = null;
  let streamW = 0;
  let streamH = 26;
  let lastSpawnMs = 0;

  function resizeStreamCanvas() {
    const rect = streamCanvas.getBoundingClientRect();
    const w = Math.max(48, Math.round(rect.width));
    const h = Math.max(20, Math.round(rect.height || 26));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (streamCanvas.width !== Math.round(w * dpr) || streamCanvas.height !== Math.round(h * dpr)) {
      streamCanvas.width = Math.round(w * dpr);
      streamCanvas.height = Math.round(h * dpr);
    }
    streamW = w;
    streamH = h;
    const ctx = streamCanvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (isActiveState(petState)) resizeStreamCanvas();
    }).observe(streamCanvas);
  }

  function spawnParticle() {
    const kindRoll = Math.random();
    const kind = kindRoll < 0.48 ? "orb" : kindRoll < 0.8 ? "ring" : "spark";
    const mid = streamH / 2;
    return {
      x: 4,
      y: mid + (Math.random() - 0.5) * (streamH * 0.62),
      vx: 0.7 + Math.random() * 1.2,
      phase: Math.random() * Math.PI * 2,
      amp: 0.14 + Math.random() * 0.22,
      size: kind === "orb" ? 1.8 + Math.random() * 2.2 : kind === "ring" ? 2.1 + Math.random() * 2.2 : 2.3 + Math.random() * 2.0,
      alpha: 0.55 + Math.random() * 0.45,
      kind
    };
  }

  function stepStream(now) {
    const shouldRun = isActiveState(petState) && document.visibilityState === "visible";
    if (!shouldRun) {
      stopStream();
      return;
    }
    const ctx = resizeStreamCanvas();
    ctx.clearRect(0, 0, streamW, streamH);
    const ac = STATE_ACCENTS[petState] || STATE_ACCENTS.idle;

    const spawnGap = petState === "prefilling" || petState === "generating" ? 115 : 175;
    if (now - lastSpawnMs >= spawnGap && particles.length < 18) {
      particles.push(spawnParticle());
      lastSpawnMs = now;
    }

    const next = [];
    for (const p of particles) {
      p.x += p.vx;
      p.y += Math.sin(now * 0.006 + p.phase) * p.amp;
      if (p.x > streamW + 8) continue;
      const t = Math.max(0, Math.min(1, p.x / Math.max(1, streamW)));
      const fadeIn = Math.min(1, t / 0.14);
      const fadeOut = Math.min(1, (1 - t) / 0.28);
      const a = Math.max(0, p.alpha * fadeIn * fadeOut);
      if (a <= 0.02) { next.push(p); continue; }

      ctx.save();
      ctx.globalAlpha = a;
      if (p.kind === "orb") {
        ctx.shadowColor = ac;
        ctx.shadowBlur = 7;
        ctx.fillStyle = ac;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === "ring") {
        ctx.strokeStyle = ac;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        const s = p.size;
        ctx.fillStyle = "#E0F2FE";
        ctx.shadowColor = ac;
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - s);
        ctx.lineTo(p.x + s * 0.34, p.y - s * 0.34);
        ctx.lineTo(p.x + s, p.y);
        ctx.lineTo(p.x + s * 0.34, p.y + s * 0.34);
        ctx.lineTo(p.x, p.y + s);
        ctx.lineTo(p.x - s * 0.34, p.y + s * 0.34);
        ctx.lineTo(p.x - s, p.y);
        ctx.lineTo(p.x - s * 0.34, p.y - s * 0.34);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
      next.push(p);
    }
    particles = next;
    streamRaf = requestAnimationFrame(stepStream);
  }

  function startStream() {
    if (streamRaf != null || document.visibilityState !== "visible") return;
    if (!particles.length) {
      resizeStreamCanvas();
      for (let i = 0; i < 6; i++) {
        const p = spawnParticle();
        p.x = 6 + (i / 6) * Math.max(30, streamW - 14);
        particles.push(p);
      }
    }
    streamRaf = requestAnimationFrame(stepStream);
  }

  function stopStream() {
    if (streamRaf != null) {
      cancelAnimationFrame(streamRaf);
      streamRaf = null;
    }
    particles = [];
    const ctx = streamCanvas.getContext("2d");
    ctx.clearRect(0, 0, streamCanvas.width, streamCanvas.height);
  }

  function syncStreamState() {
    if (isActiveState(petState) && document.visibilityState === "visible") startStream();
    else stopStream();
  }

  function currentVerb(st) {
    const list = SPINNER_VERBS[st];
    if (!list || !list.length) return "Working";
    return list[verbIndex % list.length];
  }

  function isModelBusyUI() {
    return streaming || isActiveState(petState);
  }

  function updateComposerBusyUI() {
    const busy = isModelBusyUI();
    stopBtn.classList.toggle("hidden", !busy);
    sendBtn.textContent = busy ? "Queue" : "Send";
    sendBtn.classList.toggle("queue-mode", busy);
    inputEl.placeholder = busy
      ? "Model busy — message will be queued…"
      : "Message or type / for commands…";
  }

  function renderQueueTray() {
    if (!queuedMessages || !queuedMessages.length) {
      queueTray.classList.add("hidden");
      queueTray.innerHTML = "";
      updateComposerBusyUI();
      return;
    }
    queueTray.classList.remove("hidden");
    const hint = queuePaused ? "Paused · tap → to send" : "Sends after model finishes";
    let html =
      `<div class="queue-hdr" role="button" tabindex="0">` +
      `<div class="queue-hdr-left">` +
      `<span class="queue-title">Queued Messages</span>` +
      `<span class="queue-count mono">${queuedMessages.length}</span>` +
      `<span class="queue-hint">${esc(hint)}</span>` +
      `</div>` +
      `<span class="queue-chev">${queueCollapsed ? "▸" : "▾"}</span>` +
      `</div>`;
    if (!queueCollapsed) {
      html += `<div class="queue-list">`;
      for (const item of queuedMessages) {
        html +=
          `<div class="queue-item" data-qid="${esc(item.id)}">` +
          `<span class="queue-text">${esc(item.text)}</span>` +
          `<div class="queue-actions">` +
          `<button type="button" class="q-btn send" data-qact="send" aria-label="Send now" title="Send now">→</button>` +
          `<button type="button" class="q-btn edit" data-qact="edit" aria-label="Edit" title="Edit">✎</button>` +
          `<button type="button" class="q-btn del" data-qact="del" aria-label="Remove" title="Remove">✕</button>` +
          `</div>` +
          `</div>`;
      }
      html += `</div>`;
    }
    queueTray.innerHTML = html;
    updateComposerBusyUI();
  }

  queueTray.addEventListener("click", async (e) => {
    const hdr = e.target.closest(".queue-hdr");
    if (hdr) {
      queueCollapsed = !queueCollapsed;
      renderQueueTray();
      return;
    }
    const btn = e.target.closest("[data-qact]");
    if (!btn) return;
    const row = btn.closest(".queue-item");
    if (!row) return;
    const qid = row.dataset.qid;
    const act = btn.dataset.qact;
    const item = queuedMessages.find(m => m.id === qid);
    if (!qid || !item) return;

    if (act === "del") {
      try {
        const res = await fetch(`/api/queue/${encodeURIComponent(qid)}`, {
          method: "DELETE",
          credentials: "same-origin"
        });
        if (res.ok) {
          const data = await res.json();
          queuedMessages = data.queuedMessages || [];
          queuePaused = Boolean(data.queuePaused);
          renderQueueTray();
        }
      } catch {}
    } else if (act === "edit") {
      try {
        const res = await fetch(`/api/queue/${encodeURIComponent(qid)}`, {
          method: "DELETE",
          credentials: "same-origin"
        });
        if (res.ok) {
          const data = await res.json();
          queuedMessages = data.queuedMessages || [];
          queuePaused = Boolean(data.queuePaused);
          renderQueueTray();
        }
      } catch {}
      inputEl.value = item.text;
      inputEl.focus();
      renderSlash();
    } else if (act === "send") {
      if (isModelBusyUI()) {
        manualVerbOverride = "Stopping to send…";
        renderIsland();
      }
      try {
        const res = await fetch(`/api/queue/${encodeURIComponent(qid)}/send`, {
          method: "POST",
          credentials: "same-origin"
        });
        if (res.ok) {
          const data = await res.json();
          queuedMessages = data.queuedMessages || [];
          queuePaused = Boolean(data.queuePaused);
          renderQueueTray();
        }
      } catch {}
    }
  });

  function renderIsland() {
    const st = petState || "idle";
    if (st !== lastIslandState) {
      lastIslandState = st;
      verbIndex = 0;
    }
    const active = isActiveState(st);
    const ac = STATE_ACCENTS[st] || STATE_ACCENTS.idle;
    islandEl.style.setProperty("--island-accent", ac);
    islandEl.style.setProperty("--island-glow", hexToRgba(ac, 0.24));
    islandEl.classList.toggle("active", active);
    connDot.style.background = active ? ac : "var(--emerald)";
    connDot.classList.toggle("pulse", active);

    if (manualVerbOverride) {
      verbEl.textContent = manualVerbOverride;
      syncStreamState();
      updateComposerBusyUI();
      return;
    }

    const h = lastHud || {};
    const ctxPct = Math.max(0, Math.min(100, Math.round(h.contextPct || 0)));
    const tpsNum = typeof h.tokensPerSec === "number" && h.tokensPerSec > 0 ? h.tokensPerSec : null;
    const toolName = liveActiveTool || h.activeTool || "";

    if (st === "prefilling") {
      const pf = typeof h.prefillProgress === "number" ? h.prefillProgress : 0;
      const pfPct = pf > 0 && pf < 1 ? Math.max(1, Math.min(100, Math.round(pf * 100))) : 0;
      verbEl.textContent = pfPct > 0 ? `${currentVerb(st)} ${pfPct}%` : `${currentVerb(st)}…`;
    } else if (st === "thinking") {
      const metric = liveThinkBuf ? `${Math.max(1, Math.round(liveThinkBuf.length / 4))}t` : (h.contextPct != null ? `${ctxPct}%` : "");
      verbEl.textContent = metric ? `${currentVerb(st)} ${metric}` : `${currentVerb(st)}…`;
    } else if (st === "generating") {
      const metric = tpsNum ? `${tpsNum.toFixed(1)}t/s` : (h.contextPct != null ? `${ctxPct}%` : "");
      verbEl.textContent = metric ? `${currentVerb(st)} ${metric}` : `${currentVerb(st)}…`;
    } else if (st === "tool") {
      verbEl.textContent = toolName ? `${currentVerb(st)} · ${toolName}` : `${currentVerb(st)}…`;
    } else if (active) {
      verbEl.textContent = currentVerb(st);
    } else {
      verbEl.textContent = lastHud ? `Ready · ${ctxPct}%` : "Connected · Ready";
    }
    syncStreamState();
    updateComposerBusyUI();
  }

  setInterval(() => {
    if (isActiveState(petState)) {
      verbIndex++;
      if (!manualVerbOverride) renderIsland();
    }
  }, 3200);
  renderIsland();

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function renderInline(raw) {
    // Extract inline code spans first so markdown chars inside backticks stay literal
    const codeSpans = [];
    let s = String(raw || "").replace(/`([^`\n]+)`/g, (_, c) => {
      codeSpans.push(`<code class="inline mono">${esc(c)}</code>`);
      return `\x00IC${codeSpans.length - 1}\x00`;
    });
    s = esc(s);
    // Safe http/https links only
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/\x00IC(\d+)\x00/g, (_, idx) => codeSpans[Number(idx)] || "");
    return s;
  }

  function splitTableRow(line) {
    let t = line.trim();
    if (t.startsWith("|")) t = t.slice(1);
    if (t.endsWith("|")) t = t.slice(0, -1);
    return t.split("|").map(c => c.trim());
  }

  function isTableSep(line) {
    const t = line.trim();
    if (!t.includes("-")) return false;
    return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
  }

  function renderBlocks(text, fences) {
    const lines = text.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) { i++; continue; }

      // Placeholder for fenced code / mermaid block
      const fm = /^\x00FC(\d+)\x00$/.exec(trimmed);
      if (fm) {
        out.push(fences[Number(fm[1])] || "");
        i++; continue;
      }

      // Horizontal rule
      if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
        out.push("<hr>");
        i++; continue;
      }

      // Headings h1..h4
      const hm = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (hm) {
        const lvl = hm[1].length;
        out.push(`<h${lvl}>${renderInline(hm[2])}</h${lvl}>`);
        i++; continue;
      }

      // Blockquote
      if (trimmed.startsWith(">")) {
        const bq = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          bq.push(renderInline(lines[i].trim().replace(/^>\s?/, "")));
          i++;
        }
        out.push(`<blockquote>${bq.join("<br>")}</blockquote>`);
        continue;
      }

      // GFM Table
      if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableRow(lines[i]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim() !== "") {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        let tbl = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        for (const h of headers) tbl += `<th>${renderInline(h)}</th>`;
        tbl += "</tr></thead><tbody>";
        for (const row of rows) {
          tbl += "<tr>";
          for (let c = 0; c < headers.length; c++) tbl += `<td>${renderInline(row[c] || "")}</td>`;
          tbl += "</tr>";
        }
        tbl += "</tbody></table></div>";
        out.push(tbl);
        continue;
      }

      // Unordered / Task list
      if (/^[-*•]\s+/.test(trimmed)) {
        let ul = "<ul>";
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          const item = lines[i].trim().replace(/^[-*•]\s+/, "");
          const tm = /^\[(x|X| )\]\s+(.*)$/.exec(item);
          if (tm) {
            const done = tm[1].toLowerCase() === "x";
            ul += `<li class="task"><span class="chk${done ? " done" : ""}">${done ? "✓" : ""}</span><span>${renderInline(tm[2])}</span></li>`;
          } else {
            ul += `<li>${renderInline(item)}</li>`;
          }
          i++;
        }
        ul += "</ul>";
        out.push(ul);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        let ol = "<ol>";
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          const item = lines[i].trim().replace(/^\d+\.\s+/, "");
          ol += `<li>${renderInline(item)}</li>`;
          i++;
        }
        ol += "</ol>";
        out.push(ol);
        continue;
      }

      // Regular paragraph
      const para = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur || /^\x00FC\d+\x00$/.test(cur) || /^(#{1,4})\s+/.test(cur) ||
            cur.startsWith(">") || /^[-*•]\s+/.test(cur) || /^\d+\.\s+/.test(cur) ||
            /^(\*{3,}|-{3,}|_{3,})$/.test(cur) ||
            (cur.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
          break;
        }
        para.push(renderInline(lines[i]));
        i++;
      }
      if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
    }
    return out.join("");
  }

  function renderMd(raw) {
    const fences = [];
    // Only extract CLOSED fenced blocks (safe during live streaming)
    const replaced = String(raw || "").replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
      const cleanLang = (lang || "").trim().toLowerCase();
      const idx = fences.length;
      if (cleanLang === "mermaid") {
        const cached = mermaidSvgCache.get(code);
        fences.push(
          `<div class="mermaid-box" data-rendered="${cached ? "1" : "0"}">` +
          `<div class="code-hdr mono"><span>mermaid</span><span class="code-actions">` +
          `<button type="button" class="hdr-btn sec mm-toggle${cached ? "" : " hidden"}">Source</button>` +
          `<button type="button" class="hdr-btn copy-btn">Copy</button>` +
          `</span></div>` +
          `<div class="mermaid-svg">${cached || '<div class="mermaid-status mono">Rendering diagram…</div>'}</div>` +
          `<pre class="mono hidden">${esc(code)}</pre>` +
          `</div>`
        );
      } else {
        fences.push(
          `<div class="code-box">` +
          `<div class="code-hdr mono"><span>${esc(cleanLang || "code")}</span>` +
          `<button type="button" class="hdr-btn copy-btn">Copy</button></div>` +
          `<pre class="mono">${esc(code)}</pre>` +
          `</div>`
        );
      }
      return `\n\x00FC${idx}\x00\n`;
    });
    return renderBlocks(replaced, fences) || `<p>${esc(raw)}</p>`;
  }

  function showGate(code, title, desc, isInfo) {
    chatEl.classList.add("hidden");
    footerEl.classList.add("hidden");
    gateEl.classList.remove("hidden");
    const c = document.getElementById("gate-code");
    c.textContent = code;
    c.className = "gate-code mono" + (isInfo ? " info" : "");
    document.getElementById("gate-title").textContent = title;
    document.getElementById("gate-desc").textContent = desc;
  }

  function showChat() {
    gateEl.classList.add("hidden");
    chatEl.classList.remove("hidden");
    footerEl.classList.remove("hidden");
  }

  function setStreaming(on, label) {
    streaming = on;
    stopBtn.classList.toggle("hidden", !on);
    if (on) {
      manualVerbOverride = label || null;
    } else {
      manualVerbOverride = null;
      liveActiveTool = "";
      petState = "idle";
    }
    renderIsland();
  }

  function applyMode(effectiveMode, screenLocked) {
    const direct = effectiveMode === "direct" || screenLocked;
    modeBadge.textContent = direct ? "Direct Rust" : "Live Mirror";
    modeBadge.className = "badge mono" + (direct ? " direct" : "");
    lockedBanner.classList.toggle("hidden", !direct);
  }

  function isNearBottom() {
    return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= 80;
  }
  function updateScrollBtn() {
    const away = !isNearBottom();
    scrollBtn.classList.toggle("show", away);
    if (!away) scrollBtn.classList.remove("has-new");
  }
  function scrollToBottom(smooth) {
    if (smooth && chatEl.scrollTo) chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });
    else chatEl.scrollTop = chatEl.scrollHeight;
    scrollBtn.classList.remove("has-new");
    updateScrollBtn();
  }
  chatEl.addEventListener("scroll", updateScrollBtn, { passive: true });
  scrollBtn.addEventListener("click", () => scrollToBottom(true));

  function applyHud(h) {
    if (!h) return;
    lastHud = h;
    const ctxPct = Math.max(0, Math.min(100, Math.round(h.contextPct || 0)));
    const tok = h.contextTokens ? `${Math.round(h.contextTokens / 1000)}k` : "—";
    const len = h.contextLength ? `${Math.round(h.contextLength / 1000)}k` : "—";
    const kv = h.kvKeepPct != null ? `KV ~${Math.round(h.kvKeepPct)}%` : "KV —";
    const tps = h.tokensPerSec != null ? `${Number(h.tokensPerSec).toFixed(1)} t/s` : "— t/s";
    const isPrefill = h.state === "prefilling" && typeof h.prefillProgress === "number" && h.prefillProgress > 0 && h.prefillProgress < 1;

    if (isPrefill) {
      const pfPct = Math.max(1, Math.min(100, Math.round(h.prefillProgress * 100)));
      ctxBar.style.width = pfPct + "%";
      ctxBar.className = "bar-fill prefill";
      ctxLabel.textContent = `Prefilling ${pfPct}% · ${tok} / ${len}`;
      metaLabel.textContent = `${kv} · Ctx ${ctxPct}%`;
    } else {
      ctxBar.style.width = ctxPct + "%";
      ctxBar.className = "bar-fill" + (ctxPct >= 80 ? " crit" : ctxPct >= 65 ? " warn" : "");
      ctxLabel.textContent = `${ctxPct}% · ${tok} / ${len}`;
      metaLabel.textContent = `${kv} · ${tps}`;
    }

    const hudUpdatedMs = Number(h.updatedAtMs || 0);
    const hudAgeMs = hudUpdatedMs > 0 ? Date.now() - hudUpdatedMs : Infinity;
    const statusStr = String(h.statusLine || "");
    const finishedTool = statusStr.trim().startsWith("✓") && hudAgeMs >= 15000;
    const hudStale = hudAgeMs > 120000 || finishedTool;
    const effectiveHudState = (h.state && isActiveState(h.state) && hudStale && !streaming) ? "idle" : h.state;

    if (effectiveHudState && isActiveState(effectiveHudState)) {
      if (h.activeTool) liveActiveTool = h.activeTool;
      petState = effectiveHudState;
      manualVerbOverride = null;
      if (effectiveHudState === "prefilling" || effectiveHudState === "thinking" || effectiveHudState === "generating" || effectiveHudState === "tool") {
        stopBtn.classList.remove("hidden");
      }
    } else if (effectiveHudState === "idle") {
      if (!streaming && Date.now() - lastSendAtMs > 1500) {
        petState = "idle";
        liveActiveTool = "";
        manualVerbOverride = null;
      }
    }
    renderIsland();
  }

  function appendUser(text) {
    const stick = isNearBottom();
    const el = document.createElement("div");
    el.className = "msg-user";
    el.textContent = text;
    chatEl.appendChild(el);
    if (stick) scrollToBottom(false);
    else { scrollBtn.classList.add("has-new"); updateScrollBtn(); }
    return el;
  }

  function createAssistantWrap(thinking, text, tools) {
    const wrap = document.createElement("div");
    wrap.className = "msg-asst-wrap";
    if (thinking) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "think-btn mono";
      btn.textContent = `Thinking… (${Math.max(1, Math.round(thinking.length / 4))} tok) ▸`;
      const body = document.createElement("div");
      body.className = "think-body mono hidden";
      body.textContent = thinking;
      btn.onclick = () => {
        const closed = body.classList.toggle("hidden");
        btn.textContent = `Thinking… (${Math.max(1, Math.round(body.textContent.length / 4))} tok) ${closed ? "▸" : "▾"}`;
      };
      wrap.appendChild(btn);
      wrap.appendChild(body);
    }
    if (tools && tools.length) {
      const tr = document.createElement("div");
      tr.className = "tool-row mono";
      for (const t of tools) {
        const p = document.createElement("span");
        p.className = "tool-pill " + (t.err ? "err" : t.done ? "done" : "");
        p.textContent = `${t.name}${t.done ? (t.err ? " ✗" : " ✓") : "…"}`;
        tr.appendChild(p);
      }
      wrap.appendChild(tr);
    }
    if (text) {
      const box = document.createElement("div");
      box.className = "msg-asst";
      box.innerHTML = renderMd(text);
      wrap.appendChild(box);
      renderMermaidBoxes(box);
    }
    const stick = isNearBottom();
    chatEl.appendChild(wrap);
    if (stick) scrollToBottom(false);
    else { scrollBtn.classList.add("has-new"); updateScrollBtn(); }
    return wrap;
  }

  function stripUntrustedJS(text) {
    return String(text || "")
      .replace(/<untrusted_tool_output[^>]*>/gi, "")
      .replace(/<\/untrusted_tool_output>/gi, "")
      .trim();
  }

  function firstMeaningfulLineJS(text, maxChars) {
    const lim = maxChars || 68;
    const cleaned = stripUntrustedJS(text);
    for (const raw of cleaned.split(/\r?\n/)) {
      const line = raw.replace(/\s+/g, " ").trim();
      if (!line || /^[=\-_─━*]{3,}$/.test(line)) continue;
      return line.length > lim ? line.slice(0, lim - 1) + "…" : line;
    }
    return "";
  }

  function shortJS(s, maxChars) {
    const clean = String(s || "").replace(/\s+/g, " ").trim();
    return clean.length > maxChars ? clean.slice(0, maxChars - 1) + "…" : clean;
  }

  function parseArgsJS(argsRaw) {
    if (!argsRaw) return {};
    if (typeof argsRaw === "object") return argsRaw;
    try { return JSON.parse(String(argsRaw)); } catch { return {}; }
  }

  function baseNameJS(p) {
    if (typeof p !== "string" || !p.trim()) return "";
    const parts = p.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts[parts.length - 1] || p;
  }

  function describeToolActionJS(toolName, argsRaw) {
    const p = parseArgsJS(argsRaw);
    if (toolName === "sh_exec") {
      let clean = String(p.command || p.cmd || "").replace(/\s+/g, " ").trim();
      if (!clean) return "💻 Run shell command";
      while (/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/.test(clean)) {
        clean = clean.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "");
      }
      while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*/.test(clean)) {
        clean = clean.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*/, "");
      }
      const isAdb = /\badb\b|\$A\s+(?:shell|logcat|install|push|pull|devices|forward|reverse)\b/i.test(clean) || /\$A\s/i.test(String(p.command || ""));
      if (isAdb) {
        const mp = clean.match(/\bmonkey\s+-p\s+([A-Za-z0-9._]+)/i);
        if (mp) return `📱 Launch ${mp[1]}`;
        const am = clean.match(/\bam\s+start\b[^;|]*?(?:-n\s+([A-Za-z0-9._/$]+)|-p\s+([A-Za-z0-9._]+))/i);
        if (am) return `📱 Launch ${am[1] || am[2]}`;
        const ra = clean.match(/\brun-as\s+([A-Za-z0-9._]+)/i);
        if (ra && /shared_prefs|databases|files|cat\s/i.test(clean)) return `📱 Inspect app data (${ra[1]})`;
        const pf = clean.match(/\bpidof\s+([A-Za-z0-9._]+)/i);
        if (pf) return `📱 Check process (${pf[1]})`;
        if (/\blogcat\b/i.test(clean)) return "📱 Android logcat";
        const sub = clean.match(/(?:adb|\$A)\s+(install|push|pull|devices|forward|reverse)\b/i);
        if (sub) return `📱 ADB ${sub[1].toLowerCase()}`;
        return `📱 ADB · ${shortJS(clean, 38)}`;
      }
      if (/^\s*(?:curl|wget)\b/i.test(clean)) {
        const u = clean.match(/https?:\/\/([^\s'"`]+)/i);
        return `🌐 HTTP · ${shortJS(u ? u[1] : clean, 40)}`;
      }
      if (/^\s*(?:grep|rg|find|fd)\b/i.test(clean)) return `🔍 Search · ${shortJS(clean, 40)}`;
      const gs = clean.match(/^\s*git\s+([a-z-]+)/i);
      if (gs) return `🌿 Git · ${gs[1]}`;
      if (/\b(?:npm\s+test|cargo\s+test|pytest|go\s+test)\b/i.test(clean)) return `🧪 Test · ${shortJS(clean, 38)}`;
      if (/\b(?:cargo\s+build|npm\s+run\s+build|swiftc|tsc)\b/i.test(clean)) return `🔨 Build · ${shortJS(clean, 38)}`;
      if (/^\s*python3?\b/i.test(clean)) return `🐍 Python · ${shortJS(clean.replace(/^\s*python3?\s+/i, ""), 38)}`;
      if (/^\s*node\b/i.test(clean)) return `⬢ Node · ${shortJS(clean.replace(/^\s*node\s+/i, ""), 38)}`;
      return `💻 ${shortJS(clean, 46)}`;
    }
    if (toolName === "sh_job") return `⏳ Job ${p.action || "status"}${p.job_id ? " (" + p.job_id + ")" : ""}`;
    if (toolName === "sh_read") return `${p.list_dir ? "📂 List" : "📄 Read"} ${baseNameJS(p.path) || "."}`;
    if (toolName === "sh_grep") return `🔍 Grep "${shortJS(p.pattern || "", 26)}"`;
    if (toolName === "sh_edit") return `${typeof p.write_content === "string" ? "📝 Write" : "✏️ Edit"} ${baseNameJS(p.path) || "file"}`;
    if (toolName === "sh_fs") return `📁 ${p.action || "fs"} ${baseNameJS(p.source) || ""}`.trim();
    return `🔧 ${toolName}`;
  }

  function extractOutcomePreviewJS(rawText) {
    const clean = stripUntrustedJS(rawText);
    if (!clean) return { err: false, badge: "", preview: "", full: "" };
    try {
      const obj = JSON.parse(clean);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const ec = typeof obj.exitCode === "number" ? obj.exitCode : (typeof obj.exit_code === "number" ? obj.exit_code : undefined);
        const st = typeof obj.status === "string" ? obj.status : "";
        const out = typeof obj.output === "string" ? stripUntrustedJS(obj.output) : "";
        if (obj.ok === false || (typeof obj.error === "string" && obj.error && !out)) {
          return { err: true, badge: "error", preview: firstMeaningfulLineJS(obj.error), full: String(obj.error) };
        }
        if (ec !== undefined || st === "running" || out) {
          const badge = st === "running" ? "bg" : (ec !== undefined ? `exit ${ec}` : st);
          return { err: ec !== undefined && ec !== 0, badge, preview: firstMeaningfulLineJS(out), full: out || "(no output)" };
        }
      }
    } catch {}
    const isErr = /\[exit [1-9]\d*/i.test(clean) || /^exit_code:\s*[1-9]\d*/im.test(clean);
    return { err: isErr, badge: "", preview: firstMeaningfulLineJS(clean), full: clean };
  }

  function buildTerminalCard(steps, opts) {
    const isLive = Boolean(opts && opts.live);
    const cardCollapsed = Boolean(opts && opts.collapsed);
    let doneCnt = 0, errCnt = 0, bgCnt = 0, runCnt = 0;
    for (const s of steps) {
      if (!s.done) runCnt++;
      else if (s.bg) bgCnt++;
      else if (s.err) errCnt++;
      else doneCnt++;
    }
    const parts = [];
    if (doneCnt) parts.push(`${doneCnt} ✓`);
    if (bgCnt) parts.push(`${bgCnt} bg`);
    if (errCnt) parts.push(`${errCnt} err`);
    if (runCnt) parts.push(`${runCnt} running`);

    const card = document.createElement("div");
    card.className = "term-card";
    if (isLive) card.dataset.liveTerm = "1";

    const hdr = document.createElement("div");
    hdr.className = "term-hdr";
    hdr.innerHTML =
      `<div class="term-hdr-left">` +
      `<span class="term-title">💻 Terminal · ${steps.length} step${steps.length === 1 ? "" : "s"}</span>` +
      `<span class="term-stats mono">${esc(parts.join(" · "))}</span>` +
      `</div>` +
      `<span class="term-chev">${cardCollapsed ? "▸" : "▾"}</span>`;
    card.appendChild(hdr);

    const body = document.createElement("div");
    body.className = "term-body" + (cardCollapsed ? " hidden" : "");

    steps.forEach((s, idx) => {
      const stepEl = document.createElement("div");
      stepEl.className = "term-step";
      const liveKey = `${idx}:${s.name}:${s.label || ""}`;
      const drawerOpen = isLive ? openLiveToolKeys.has(liveKey) : false;
      const dotCls = !s.done ? "run" : s.bg ? "bg" : s.err ? "err" : "ok";
      const dotSym = !s.done ? "○" : s.bg ? "⏳" : s.err ? "✗" : "✓";
      const metaParts = [];
      if (typeof s.elapsedMs === "number" && s.elapsedMs > 0) metaParts.push(`${(s.elapsedMs / 1000).toFixed(1)}s`);
      if (s.badge) metaParts.push(s.badge);
      const expandableText = s.output || (s.command ? `$ ${s.command}` : "");
      const hasDrawer = Boolean(expandableText);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "term-step-btn";
      if (isLive) btn.dataset.liveKey = liveKey;
      btn.innerHTML =
        `<span class="t-dot ${dotCls}">${dotSym}</span>` +
        `<div class="t-main">` +
        `<div class="t-line"><span class="t-label">${esc(s.label || s.name)}</span>` +
        `${metaParts.length ? `<span class="t-meta mono">${esc(metaParts.join(" · "))}</span>` : ""}</div>` +
        `${s.preview && !drawerOpen ? `<div class="t-prev mono">→ ${esc(s.preview)}</div>` : ""}` +
        `</div>` +
        `${hasDrawer ? `<span class="t-exp">${drawerOpen ? "▾" : "▸"}</span>` : ""}`;
      stepEl.appendChild(btn);

      if (hasDrawer) {
        const drw = document.createElement("div");
        drw.className = "term-drawer" + (drawerOpen ? "" : " hidden");
        const fullDisplay = s.output
          ? (s.command && !s.output.startsWith("$ ") ? `$ ${s.command}\n────────────────────────────────────────\n${s.output}` : s.output)
          : `$ ${s.command}`;
        drw.innerHTML =
          `<div class="term-drawer-hdr mono"><span>${esc(s.name)}</span>` +
          `<button type="button" class="hdr-btn term-copy">Copy</button></div>` +
          `<pre class="term-out mono${s.err ? " err" : ""}">${esc(fullDisplay)}</pre>`;
        stepEl.appendChild(drw);
      }
      body.appendChild(stepEl);
    });

    card.appendChild(body);
    return card;
  }

  function renderMessages(msgs) {
    chatEl.innerHTML = "";
    if (!msgs || !msgs.length) {
      chatEl.innerHTML = '<div class="empty">No messages yet. Type below or enter <code>/</code> for commands.</div>';
      updateScrollBtn();
      return;
    }
    let i = 0;
    while (i < msgs.length) {
      const m = msgs[i];
      if (m.role === "user") {
        appendUser(m.text);
        i++;
      } else if (m.role === "assistant") {
        const calls = (m.tool_calls || []).map(tc => {
          const argsObj = parseArgsJS(tc.arguments);
          const cmd = typeof argsObj.command === "string" ? argsObj.command : (typeof argsObj.cmd === "string" ? argsObj.cmd : "");
          return {
            name: tc.name || "tool",
            label: describeToolActionJS(tc.name || "tool", argsObj),
            command: cmd,
            done: true,
            err: false,
            bg: false,
            badge: "",
            preview: "",
            output: ""
          };
        });
        // Consume immediately following role === "tool" results to pair with calls
        let j = i + 1;
        let tIdx = 0;
        const orphanTools = [];
        while (j < msgs.length && msgs[j].role === "tool") {
          const tm = msgs[j];
          const parsed = extractOutcomePreviewJS(tm.text || "");
          if (tIdx < calls.length) {
            calls[tIdx].err = parsed.err;
            calls[tIdx].bg = parsed.badge === "bg";
            calls[tIdx].badge = parsed.badge;
            calls[tIdx].preview = parsed.preview;
            calls[tIdx].output = parsed.full;
            tIdx++;
          } else {
            orphanTools.push({
              name: tm.tool_name || "tool",
              label: `🔧 ${tm.tool_name || "tool"}`,
              command: "",
              done: true,
              err: parsed.err,
              bg: parsed.badge === "bg",
              badge: parsed.badge,
              preview: parsed.preview,
              output: parsed.full
            });
          }
          j++;
        }
        const wrap = createAssistantWrap(m.thinking || "", m.text || "", []);
        const allSteps = calls.concat(orphanTools);
        if (allSteps.length) {
          wrap.appendChild(buildTerminalCard(allSteps, { live: false, collapsed: allSteps.length > 5 }));
        }
        i = j;
      } else if (m.role === "tool") {
        const parsed = extractOutcomePreviewJS(m.text || "");
        const card = buildTerminalCard([{
          name: m.tool_name || "tool",
          label: `🔧 ${m.tool_name || "tool"}`,
          command: "",
          done: true,
          err: parsed.err,
          bg: parsed.badge === "bg",
          badge: parsed.badge,
          preview: parsed.preview,
          output: parsed.full
        }], { live: false, collapsed: false });
        chatEl.appendChild(card);
        i++;
      } else {
        i++;
      }
    }
    renderMermaidBoxes(chatEl);
    scrollToBottom(false);
  }

  function ensureLiveWrap() {
    if (!liveWrap) {
      liveTextBuf = "";
      liveThinkBuf = "";
      liveTools = [];
      liveTermCollapsed = false;
      openLiveToolKeys.clear();
      liveWrap = document.createElement("div");
      liveWrap.className = "msg-asst-wrap";
      chatEl.appendChild(liveWrap);
    }
    return liveWrap;
  }

  function updateLiveWrap() {
    const stick = isNearBottom();
    const w = ensureLiveWrap();
    w.innerHTML = "";
    if (liveThinkBuf) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "think-btn mono";
      btn.textContent = `Thinking… (${Math.max(1, Math.round(liveThinkBuf.length / 4))} tok)`;
      w.appendChild(btn);
    }
    if (liveTools.length) {
      const steps = liveTools.map(t => ({
        name: t.name,
        label: t.label || describeToolActionJS(t.name, t.command ? { command: t.command } : null),
        command: t.command || "",
        done: Boolean(t.done),
        err: Boolean(t.err),
        bg: Boolean(t.badge && String(t.badge).startsWith("bg")),
        badge: t.badge || "",
        elapsedMs: t.elapsedMs || 0,
        preview: t.preview || "",
        output: t.output || ""
      }));
      w.appendChild(buildTerminalCard(steps, { live: true, collapsed: liveTermCollapsed }));
    }
    if (liveTextBuf) {
      const box = document.createElement("div");
      box.className = "msg-asst";
      box.innerHTML = renderMd(liveTextBuf);
      w.appendChild(box);
      renderMermaidBoxes(box);
    }
    if (stick) scrollToBottom(false);
    else { scrollBtn.classList.add("has-new"); updateScrollBtn(); }
  }

  function connectSSE() {
    if (es) es.close();
    es = new EventSource("/api/events");
    es.onopen = () => { loadState(); };
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev.type === "hud_tick") {
          applyHud(ev.hud || ev);
          if (ev.effectiveMode) applyMode(ev.effectiveMode, Boolean(ev.screenLocked));
        } else if (ev.type === "turn_start") {
          liveWrap = null; ensureLiveWrap();
          liveActiveTool = "";
          manualVerbOverride = null;
          petState = "thinking";
          setStreaming(true, ev.mode === "direct" ? "Direct Rust…" : null);
        } else if (ev.type === "thinking_delta") {
          liveThinkBuf += ev.delta || "";
          manualVerbOverride = null;
          petState = "thinking";
          renderIsland();
          updateLiveWrap();
        } else if (ev.type === "text_delta") {
          liveTextBuf += ev.delta || "";
          manualVerbOverride = null;
          petState = "generating";
          renderIsland();
          updateLiveWrap();
        } else if (ev.type === "tool_start") {
          manualVerbOverride = null;
          liveActiveTool = ev.label || ev.name || "tool";
          petState = "tool";
          liveTools.push({
            name: ev.name || "tool",
            label: ev.label || "",
            command: ev.command || "",
            preview: "",
            badge: "",
            elapsedMs: 0,
            output: "",
            done: false,
            err: false
          });
          renderIsland();
          updateLiveWrap();
        } else if (ev.type === "tool_end") {
          const hit = [...liveTools].reverse().find(t => t.name === (ev.name || t.name) && !t.done);
          if (hit) {
            hit.done = true;
            hit.err = Boolean(ev.isErr);
            if (ev.preview) hit.preview = ev.preview;
            if (ev.badge) hit.badge = ev.badge;
            if (typeof ev.elapsedMs === "number") hit.elapsedMs = ev.elapsedMs;
            if (ev.output) hit.output = ev.output;
          }
          if (liveActiveTool === (ev.name || "") || (hit && liveActiveTool === hit.label)) liveActiveTool = "";
          renderIsland();
          updateLiveWrap();
        } else if (ev.type === "turn_done") {
          liveWrap = null;
          setStreaming(false);
          loadState();
        } else if (ev.type === "queue_sync") {
          queuedMessages = ev.queuedMessages || [];
          queuePaused = Boolean(ev.queuePaused);
          renderQueueTray();
        } else if (ev.type === "queued_dispatched") {
          const empty = chatEl.querySelector(".empty");
          if (empty) empty.remove();
          const lastUser = chatEl.lastElementChild;
          const t = (ev.text || "").trim();
          if (t && (!lastUser || !lastUser.classList.contains("msg-user") || lastUser.textContent.trim() !== t)) {
            appendUser(t);
          }
          lastSendAtMs = Date.now();
          petState = "thinking";
          setStreaming(true, "Sending…");
        } else if (ev.type === "state_sync") {
          loadState();
        }
      } catch {}
    };
  }

  async function loadState() {
    const res = await fetch("/api/state", { credentials: "same-origin" });
    if (res.status === 401) {
      showGate("401", "Not Connected", "Open Colo → Remote on your Mac and scan the QR code to connect.", true);
      return false;
    }
    if (res.status === 403) {
      showGate("403", "Already Connected Elsewhere", "Another device holds the active session. Click New QR in Colo on your Mac to switch phones.", false);
      return false;
    }
    if (!res.ok) return false;
    const data = await res.json();
    titleEl.textContent = data.sessionTitle || "Colo Remote";
    applyMode(data.effectiveMode || "mirror", Boolean(data.screenLocked));
    applyHud(data.hud);
    queuedMessages = data.queuedMessages || [];
    queuePaused = Boolean(data.queuePaused);
    renderQueueTray();

    const serverStreaming = Boolean(data.isStreaming);
    renderMessages(data.messages || []);
    const hudState = data.hud && data.hud.state;
    if (serverStreaming && data.activeTurn) {
      liveWrap = null;
      liveThinkBuf = data.activeTurn.thinking || "";
      liveTextBuf = data.activeTurn.text || "";
      liveTools = (data.activeTurn.tools || []).map(t => ({
        name: t.name,
        label: t.label || "",
        command: t.command || "",
        preview: t.preview || "",
        badge: t.badge || "",
        elapsedMs: t.elapsed_ms || 0,
        output: t.output || "",
        done: Boolean(t.done),
        err: Boolean(t.is_err)
      }));
      const nextState = isActiveState(hudState) ? hudState : (liveTextBuf ? "generating" : "thinking");
      petState = nextState;
      manualVerbOverride = null;
      setStreaming(true, null);
      if (liveThinkBuf || liveTextBuf || liveTools.length) {
        updateLiveWrap();
      }
    } else if (isActiveState(hudState)) {
      liveWrap = null;
      streaming = true;
      petState = hudState;
      manualVerbOverride = null;
      stopBtn.classList.remove("hidden");
      renderIsland();
    } else {
      liveWrap = null;
      setStreaming(false);
    }
    showChat();
    return true;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      syncStreamState();
      loadState();
    } else {
      stopStream();
    }
  });
  window.addEventListener("focus", () => loadState());

  async function sendMessage(text) {
    const clean = text.trim();
    if (!clean) return;
    hideSlash();
    inputEl.value = "";
    sendBtn.disabled = true;
    const expectQueue = isModelBusyUI() || queuedMessages.length > 0;
    let optimisticEl = null;
    if (!expectQueue) {
      const empty = chatEl.querySelector(".empty");
      if (empty) empty.remove();
      const lastUser = chatEl.lastElementChild;
      if (!lastUser || !lastUser.classList.contains("msg-user") || lastUser.textContent.trim() !== clean) {
        optimisticEl = appendUser(clean);
      }
      lastSendAtMs = Date.now();
      petState = "thinking";
      setStreaming(true, "Sending…");
    }
    try {
      const clientMsgId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
      const res = await fetch("/api/send", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, client_msg_id: clientMsgId })
      });
      if (!res.ok) {
        const msg = await res.text();
        if (optimisticEl) optimisticEl.remove();
        if (!expectQueue) setStreaming(false);
        createAssistantWrap("", `Error (${res.status}): ${msg}`, []);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (data.queued) {
        if (optimisticEl) optimisticEl.remove();
        queuedMessages = data.queuedMessages || queuedMessages;
        queuePaused = Boolean(data.queuePaused);
        renderQueueTray();
      } else if (!optimisticEl && !data.dedup) {
        const empty = chatEl.querySelector(".empty");
        if (empty) empty.remove();
        appendUser(clean);
        lastSendAtMs = Date.now();
        petState = "thinking";
        setStreaming(true, "Sending…");
      }
    } catch (err) {
      if (optimisticEl) optimisticEl.remove();
      if (!expectQueue) setStreaming(false);
      createAssistantWrap("", `Network error: ${err.message}`, []);
    } finally {
      sendBtn.disabled = false;
      updateComposerBusyUI();
    }
  }

  function hideSlash() { slashPop.classList.add("hidden"); slashPop.innerHTML = ""; }
  function renderSlash() {
    const val = inputEl.value;
    if (!val.startsWith("/") || val.includes(" ")) { hideSlash(); return; }
    const needle = val.toLowerCase();
    const matches = SLASH_COMMANDS.filter(c => c.cmd.startsWith(needle));
    if (!matches.length) { hideSlash(); return; }
    slashPop.innerHTML = "";
    for (const item of matches) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "slash-item";
      btn.innerHTML = `<span class="slash-cmd mono">${esc(item.cmd)}</span><span class="slash-desc">${esc(item.desc)}</span>`;
      btn.onclick = () => {
        if (item.send) sendMessage(item.send);
        else { inputEl.value = item.insert; hideSlash(); inputEl.focus(); }
      };
      slashPop.appendChild(btn);
    }
    slashPop.classList.remove("hidden");
  }
  inputEl.addEventListener("input", renderSlash);
  inputEl.addEventListener("keydown", (e) => { if (e.key === "Escape") hideSlash(); });
  document.addEventListener("click", (e) => { if (!footerEl.contains(e.target)) hideSlash(); });

  chatEl.addEventListener("click", (e) => {
    const th = e.target.closest(".term-hdr");
    if (th) {
      const card = th.closest(".term-card");
      const body = card?.querySelector(".term-body");
      const chev = th.querySelector(".term-chev");
      if (card && body) {
        const closed = body.classList.toggle("hidden");
        if (chev) chev.textContent = closed ? "▸" : "▾";
        if (card.dataset.liveTerm === "1") liveTermCollapsed = closed;
      }
      return;
    }
    const tcopy = e.target.closest(".term-copy");
    if (tcopy) {
      const pre = tcopy.closest(".term-drawer")?.querySelector("pre");
      if (pre && navigator.clipboard) navigator.clipboard.writeText(pre.textContent || "").catch(() => {});
      tcopy.textContent = "Copied";
      setTimeout(() => (tcopy.textContent = "Copy"), 1100);
      return;
    }
    const tstep = e.target.closest(".term-step-btn");
    if (tstep) {
      const stepEl = tstep.closest(".term-step");
      const drw = stepEl?.querySelector(".term-drawer");
      if (drw) {
        const closed = drw.classList.toggle("hidden");
        const exp = tstep.querySelector(".t-exp");
        if (exp) exp.textContent = closed ? "▸" : "▾";
        const key = tstep.dataset.liveKey;
        if (key) {
          if (closed) openLiveToolKeys.delete(key);
          else openLiveToolKeys.add(key);
        }
      }
      return;
    }
    const cp = e.target.closest(".copy-btn");
    if (cp) {
      const pre = cp.closest(".code-box, .mermaid-box")?.querySelector("pre");
      if (pre && navigator.clipboard) navigator.clipboard.writeText(pre.textContent || "").catch(() => {});
      cp.textContent = "Copied";
      setTimeout(() => (cp.textContent = "Copy"), 1100);
      return;
    }
    const tg = e.target.closest(".mm-toggle");
    if (tg) {
      const box = tg.closest(".mermaid-box");
      if (!box) return;
      const svgDiv = box.querySelector(".mermaid-svg");
      const pre = box.querySelector("pre");
      const showingSource = !pre.classList.contains("hidden");
      pre.classList.toggle("hidden", showingSource);
      svgDiv.classList.toggle("hidden", !showingSource);
      tg.textContent = showingSource ? "Source" : "Diagram";
    }
  });

  stopBtn.onclick = async () => {
    await fetch("/api/stop", { method: "POST", credentials: "same-origin" }).catch(() => {});
    setStreaming(false);
    manualVerbOverride = "Stopped";
    renderIsland();
    setTimeout(() => {
      if (manualVerbOverride === "Stopped") {
        manualVerbOverride = null;
        renderIsland();
      }
    }, 1500);
  };
  document.getElementById("form").onsubmit = (e) => { e.preventDefault(); sendMessage(inputEl.value); };

  async function boot() {
    const hash = location.hash || "";
    const m = /^#t=([a-fA-F0-9]{32,128})$/.exec(hash);
    if (m) {
      const token = m[1];
      history.replaceState(null, "", "/");
      const pairRes = await fetch("/api/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token })
      });
      if (pairRes.status === 403) {
        showGate("403", "Already Connected Elsewhere", "Another device holds the active session. Click New QR in Colo on your Mac to switch phones.", false);
        return;
      }
      if (!pairRes.ok) {
        showGate("401", "QR Expired or Invalid", "Tap New QR inside Colo → Remote on your Mac and scan again.", true);
        return;
      }
    }
    const ok = await loadState();
    if (ok) connectSSE();
  }
  boot();
})();
</script>
</body>
</html>
"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_html_includes_markdown_mermaid_and_slash_menu() {
        assert!(REMOTE_MOBILE_HTML.contains(".md-table"));
        assert!(REMOTE_MOBILE_HTML.contains("blockquote"));
        assert!(REMOTE_MOBILE_HTML.contains("securityLevel: \"strict\""));
        assert!(REMOTE_MOBILE_HTML.contains("mermaid@11/dist/mermaid.min.js"));
        assert!(REMOTE_MOBILE_HTML.contains("mermaidSvgCache"));
        assert!(REMOTE_MOBILE_HTML.contains("slash-pop"));
        assert!(REMOTE_MOBILE_HTML.contains("colo-island"));
        assert!(REMOTE_MOBILE_HTML.contains("magic-stream"));
        assert!(REMOTE_MOBILE_HTML.contains("SPINNER_VERBS"));
        assert!(REMOTE_MOBILE_HTML.contains("prefillProgress"));
        assert!(REMOTE_MOBILE_HTML.contains("queue-tray"));
        assert!(REMOTE_MOBILE_HTML.contains("/api/queue/"));
        assert!(REMOTE_MOBILE_HTML.contains("queue_sync"));
        assert!(REMOTE_MOBILE_HTML.contains("scroll-bottom"));
        assert!(REMOTE_MOBILE_HTML.contains("term-card"));
        assert!(REMOTE_MOBILE_HTML.contains("describeToolActionJS"));
        assert!(REMOTE_MOBILE_HTML.contains("term-out"));
    }
}
