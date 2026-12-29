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
  .hdr-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .hdr-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
  #pet { width: 30px; height: 30px; image-rendering: pixelated; flex-shrink: 0; }
  .title-wrap { min-width: 0; }
  .title-line { display: flex; align-items: center; gap: 6px; font-size: 15px; font-weight: 600; }
  .dot { width: 7px; height: 7px; border-radius: 99px; background: var(--emerald); flex-shrink: 0; }
  .dot.pulse { animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
  .verb { font-size: 12px; color: var(--sky); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge {
    font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 99px;
    border: 1px solid rgba(46,232,182,0.35); background: rgba(46,232,182,0.14); color: var(--emerald);
    white-space: nowrap; flex-shrink: 0;
  }
  .badge.direct { border-color: rgba(56,189,248,0.35); background: rgba(56,189,248,0.14); color: var(--sky); }
  .ctx-row {
    display: flex; justify-content: space-between; align-items: center;
    margin-top: 8px; font-size: 11px; color: var(--muted); gap: 8px;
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
  .bar-fill.warn { background: var(--amber); }
  .bar-fill.crit { background: var(--rose); }
  .banner {
    padding: 7px 14px; font-size: 12px; text-align: center; flex-shrink: 0;
    background: rgba(56,189,248,0.14); border-bottom: 1px solid rgba(56,189,248,0.28); color: #BAE6FD;
  }
  .hidden { display: none !important; }
  #chat {
    flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch;
    padding: 14px 12px; display: flex; flex-direction: column; gap: 12px;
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
  .footer {
    position: relative; background: var(--bar); border-top: 1px solid var(--border);
    padding: 8px 12px max(10px, env(safe-area-inset-bottom)); flex-shrink: 0;
  }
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
  .chips {
    display: flex; gap: 6px; overflow-x: auto; padding-bottom: 8px; scrollbar-width: none;
  }
  .chips::-webkit-scrollbar { display: none; }
  .chip {
    padding: 5px 11px; border-radius: 99px; font-size: 12px; white-space: nowrap; flex-shrink: 0;
    background: rgba(255,255,255,0.06); border: 1px solid var(--border); color: var(--text); cursor: pointer;
  }
  .chip.approve { background: rgba(46,232,182,0.14); border-color: rgba(46,232,182,0.34); color: var(--emerald); }
  .chip.stop { background: rgba(251,113,133,0.16); border-color: rgba(251,113,133,0.36); color: #FECDD3; }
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
  }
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
    <div class="hdr-row">
      <div class="hdr-left">
        <canvas id="pet" width="16" height="16"></canvas>
        <div class="title-wrap">
          <div class="title-line">
            <span id="session-title">Colo Remote</span>
            <span id="conn-dot" class="dot pulse"></span>
          </div>
          <div id="verb" class="verb mono">Connecting…</div>
        </div>
      </div>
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

  <main id="chat"></main>

  <footer id="footer" class="footer hidden">
    <div id="slash-pop" class="slash-pop hidden" role="listbox" aria-label="Slash commands"></div>
    <div class="chips mono">
      <button type="button" class="chip approve" data-send="/approve">/approve</button>
      <button type="button" class="chip" data-insert="/plan ">/plan</button>
      <button type="button" class="chip" data-send="/sleep">/sleep</button>
      <button type="button" class="chip" data-send="/compact">/compact</button>
      <button type="button" class="chip" data-send="/status">/status</button>
      <button type="button" id="stop-btn" class="chip stop hidden">■ Stop</button>
    </div>
    <form id="form" class="composer">
      <input id="input" type="text" autocomplete="off" autocapitalize="sentences" placeholder="Message or type / for commands…" />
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

  const petCanvas = document.getElementById("pet");
  const chatEl = document.getElementById("chat");
  const gateEl = document.getElementById("gate");
  const footerEl = document.getElementById("footer");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const stopBtn = document.getElementById("stop-btn");
  const slashPop = document.getElementById("slash-pop");
  const verbEl = document.getElementById("verb");
  const titleEl = document.getElementById("session-title");
  const modeBadge = document.getElementById("mode-badge");
  const lockedBanner = document.getElementById("locked-banner");
  const ctxLabel = document.getElementById("ctx-label");
  const metaLabel = document.getElementById("meta-label");
  const ctxBar = document.getElementById("ctx-bar");

  let petState = "idle";
  let petTick = 0;
  let streaming = false;
  let liveWrap = null;
  let liveTextBuf = "";
  let liveThinkBuf = "";
  let liveTools = [];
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

  function drawPet() {
    const ctx = petCanvas.getContext("2d");
    ctx.clearRect(0, 0, 16, 16);
    const r = (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(x, y, w, h); };
    const map = { thinking: "#B880FF", generating: "#3DEBB8", tool: "#FFB838", loop_caught: "#FF8524", idle: "#73D1FF" };
    const ac = map[petState] || map.idle;
    const bob = (petState === "generating" || petState === "tool") && (petTick % 2 === 1) ? 1 : 0;
    r(7, 1, 2, 1, "#5C6375"); r(petTick % 6 === 0 ? 9 : 8, 0, 1, 1, ac); r(7, 2, 1, 2, "#3B404D");
    r(3, 4, 10, 7, "#242630"); r(4, 3, 8, 1, "#5C6375");
    r(2, 5, 1, 5, "#3B404D"); r(13, 5, 1, 5, "#3B404D"); r(4, 11, 8, 1, "#242630"); r(4, 5, 8, 5, "#0D0F14");
    if (petState === "thinking") {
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
  setInterval(drawPet, 250);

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
    if (label) verbEl.textContent = label;
    if (!on) { petState = "idle"; verbEl.textContent = "Connected · Ready"; }
  }

  function applyMode(effectiveMode, screenLocked) {
    const direct = effectiveMode === "direct" || screenLocked;
    modeBadge.textContent = direct ? "Direct Rust" : "Live Mirror";
    modeBadge.className = "badge mono" + (direct ? " direct" : "");
    lockedBanner.classList.toggle("hidden", !direct);
  }

  function applyHud(h) {
    if (!h) return;
    const pct = Math.max(0, Math.min(100, Math.round(h.contextPct || 0)));
    ctxBar.style.width = pct + "%";
    ctxBar.className = "bar-fill" + (pct >= 80 ? " crit" : pct >= 65 ? " warn" : "");
    const tok = h.contextTokens ? `${Math.round(h.contextTokens / 1000)}k` : "—";
    const len = h.contextLength ? `${Math.round(h.contextLength / 1000)}k` : "—";
    ctxLabel.textContent = `${pct}% · ${tok} / ${len}`;
    const kv = h.kvKeepPct != null ? `KV ~${Math.round(h.kvKeepPct)}%` : "KV —";
    const tps = h.tokensPerSec != null ? `${Number(h.tokensPerSec).toFixed(1)} t/s` : "— t/s";
    metaLabel.textContent = `${kv} · ${tps}`;
    if (h.state && !streaming) petState = h.state;
  }

  function appendUser(text) {
    const el = document.createElement("div");
    el.className = "msg-user";
    el.textContent = text;
    chatEl.appendChild(el);
    chatEl.scrollTop = chatEl.scrollHeight;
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
    chatEl.appendChild(wrap);
    chatEl.scrollTop = chatEl.scrollHeight;
    return wrap;
  }

  function renderMessages(msgs) {
    chatEl.innerHTML = "";
    if (!msgs || !msgs.length) {
      chatEl.innerHTML = '<div class="empty">No messages yet. Type below or enter <code>/</code> for commands.</div>';
      return;
    }
    for (const m of msgs) {
      if (m.role === "user") appendUser(m.text);
      else if (m.role === "assistant") {
        const tools = (m.tool_calls || []).map(tc => ({ name: tc.name, done: true, err: false }));
        createAssistantWrap(m.thinking || "", m.text || "", tools);
      } else if (m.role === "tool") {
        const tr = document.createElement("div");
        tr.className = "tool-row mono";
        const p = document.createElement("span");
        p.className = "tool-pill done";
        p.textContent = `${m.tool_name || "tool"} result ✓`;
        tr.appendChild(p);
        chatEl.appendChild(tr);
      }
    }
    renderMermaidBoxes(chatEl);
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function ensureLiveWrap() {
    if (!liveWrap) {
      liveTextBuf = "";
      liveThinkBuf = "";
      liveTools = [];
      liveWrap = document.createElement("div");
      liveWrap.className = "msg-asst-wrap";
      chatEl.appendChild(liveWrap);
    }
    return liveWrap;
  }

  function updateLiveWrap() {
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
      const tr = document.createElement("div");
      tr.className = "tool-row mono";
      for (const t of liveTools) {
        const p = document.createElement("span");
        p.className = "tool-pill " + (t.err ? "err" : t.done ? "done" : "");
        p.textContent = `${t.name}${t.done ? (t.err ? " ✗" : " ✓") : "…"}`;
        tr.appendChild(p);
      }
      w.appendChild(tr);
    }
    if (liveTextBuf) {
      const box = document.createElement("div");
      box.className = "msg-asst";
      box.innerHTML = renderMd(liveTextBuf);
      w.appendChild(box);
      renderMermaidBoxes(box);
    }
    chatEl.scrollTop = chatEl.scrollHeight;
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
          setStreaming(true, ev.mode === "direct" ? "Direct Rust…" : "Thinking…");
          petState = "thinking";
        } else if (ev.type === "thinking_delta") {
          liveThinkBuf += ev.delta || "";
          petState = "thinking";
          verbEl.textContent = "Cogitating…";
          updateLiveWrap();
        } else if (ev.type === "text_delta") {
          liveTextBuf += ev.delta || "";
          petState = "generating";
          verbEl.textContent = "Composing…";
          updateLiveWrap();
        } else if (ev.type === "tool_start") {
          petState = "tool";
          verbEl.textContent = `Running ${ev.name || "tool"}…`;
          liveTools.push({ name: ev.name || "tool", done: false, err: false });
          updateLiveWrap();
        } else if (ev.type === "tool_end") {
          const hit = [...liveTools].reverse().find(t => t.name === (ev.name || t.name) && !t.done);
          if (hit) { hit.done = true; hit.err = Boolean(ev.isErr); }
          updateLiveWrap();
        } else if (ev.type === "turn_done") {
          liveWrap = null;
          setStreaming(false);
          loadState();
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

    const serverStreaming = Boolean(data.isStreaming);
    renderMessages(data.messages || []);
    if (serverStreaming && data.activeTurn) {
      liveWrap = null;
      liveThinkBuf = data.activeTurn.thinking || "";
      liveTextBuf = data.activeTurn.text || "";
      liveTools = (data.activeTurn.tools || []).map(t => ({ name: t.name, done: Boolean(t.done), err: Boolean(t.is_err) }));
      setStreaming(true, liveTextBuf ? "Composing…" : "Thinking…");
      petState = liveTextBuf ? "generating" : "thinking";
      if (liveThinkBuf || liveTextBuf || liveTools.length) {
        updateLiveWrap();
      }
    } else {
      liveWrap = null;
      setStreaming(false);
    }
    showChat();
    return true;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") loadState();
  });
  window.addEventListener("focus", () => loadState());

  async function sendMessage(text) {
    const clean = text.trim();
    if (!clean) return;
    hideSlash();
    inputEl.value = "";
    sendBtn.disabled = true;
    const empty = chatEl.querySelector(".empty");
    if (empty) empty.remove();
    const lastUser = chatEl.lastElementChild;
    if (!lastUser || !lastUser.classList.contains("msg-user") || lastUser.textContent.trim() !== clean) {
      appendUser(clean);
    }
    setStreaming(true, "Sending…");
    petState = "thinking";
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
        setStreaming(false);
        createAssistantWrap("", `Error (${res.status}): ${msg}`, []);
      }
    } catch (err) {
      setStreaming(false);
      createAssistantWrap("", `Network error: ${err.message}`, []);
    } finally {
      sendBtn.disabled = false;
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

  document.querySelectorAll(".chip[data-send]").forEach(b => b.onclick = () => sendMessage(b.dataset.send));
  document.querySelectorAll(".chip[data-insert]").forEach(b => b.onclick = () => {
    inputEl.value = b.dataset.insert; inputEl.focus(); hideSlash();
  });
  stopBtn.onclick = async () => {
    await fetch("/api/stop", { method: "POST", credentials: "same-origin" }).catch(() => {});
    setStreaming(false);
    verbEl.textContent = "Stopped";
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
    }
}
