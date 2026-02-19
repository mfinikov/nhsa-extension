(function () {
  "use strict";

  // ── State ──────────────────────────────────────────────────────────────
  let capturedQuestions = [];
  let panelVisible = false;
  let interceptedUrls = new Set();
  let isRefreshing = false;

  // ── DOM helpers: extract questions visible on the page ──────────────
  function getPageQuestions() {
    const pageTexts = [];
    // The quiz question text is usually in the page body
    document.querySelectorAll('body *').forEach(el => {
      if (el.children.length === 0 || el.tagName === 'P' || el.tagName === 'SPAN' || el.tagName === 'DIV' || el.tagName === 'LABEL') {
        const text = (el.textContent || '').trim();
        // Questions often contain ___ or ? or are longer than 15 chars
        if (text.length > 15 && (text.includes('___') || text.includes('?') || text.includes('________'))) {
          pageTexts.push(text);
        }
      }
    });
    return pageTexts;
  }

  function normalizeText(str) {
    return (str || '').replace(/\s+/g, ' ').replace(/[_]+/g, '___').trim().toLowerCase();
  }

  function doesQuestionMatchPage(questionText, pageTexts) {
    const normQ = normalizeText(questionText);
    return pageTexts.some(pt => {
      const normP = normalizeText(pt);
      // Check if question is contained in page text or vice versa
      return normP.includes(normQ) || normQ.includes(normP) ||
             similarity(normQ, normP) > 0.6;
    });
  }

  // Simple word-overlap similarity
  function similarity(a, b) {
    const wordsA = new Set(a.split(/\s+/).filter(w => w.length > 2));
    const wordsB = new Set(b.split(/\s+/).filter(w => w.length > 2));
    if (wordsA.size === 0 || wordsB.size === 0) return 0;
    let overlap = 0;
    wordsA.forEach(w => { if (wordsB.has(w)) overlap++; });
    return overlap / Math.max(wordsA.size, wordsB.size);
  }

  // ── Intercept helpers ──────────────────────────────────────────────────
  function tryParseQuestions(text) {
    try {
      const data = JSON.parse(text);
      extractQuestions(data);
    } catch (_) {
      /* not JSON – ignore */
    }
  }

  function extractQuestions(obj) {
    if (!obj || typeof obj !== "object") return;

    // If this object has a Questions array, collect them
    if (Array.isArray(obj.Questions)) {
      obj.Questions.forEach((q) => {
        if (!q || !q.Question || !Array.isArray(q.Answers)) return;

        const correct = q.Answers.filter((a) => a.IsCorrect).map((a) => a.Answer);
        if (correct.length === 0) return;

        // Avoid duplicates
        const exists = capturedQuestions.some(
          (existing) => existing.question === q.Question
        );
        if (!exists) {
          capturedQuestions.push({
            question: q.Question,
            correctAnswers: correct,
            responseHtml: q.ResponseHtml || null,
            allAnswers: q.Answers.map((a) => ({
              text: a.Answer,
              isCorrect: a.IsCorrect,
            })),
          });
          updatePanel();
          pulseButton();
        }
      });
    }

    // If this object has a Test with Questions, dig in
    if (obj.Test && Array.isArray(obj.Test.Questions)) {
      extractQuestions(obj.Test);
    }

    // Recurse into known container keys
    const containers = [
      "PreviousNode",
      "CurrentNode",
      "NextNode",
      "Children",
    ];
    containers.forEach((key) => {
      if (obj[key]) {
        if (Array.isArray(obj[key])) {
          obj[key].forEach((item) => extractQuestions(item));
        } else {
          extractQuestions(obj[key]);
        }
      }
    });
  }

  // ── Hook XMLHttpRequest ────────────────────────────────────────────────
  const origXHROpen = XMLHttpRequest.prototype.open;
  const origXHRSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this._nhsa_url = url;
    return origXHROpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    this.addEventListener("load", function () {
      try {
        if (this._nhsa_url) interceptedUrls.add(this._nhsa_url);
        if (this.responseText) {
          tryParseQuestions(this.responseText);
        }
      } catch (_) {}
    });
    return origXHRSend.apply(this, arguments);
  };

  // ── Hook fetch ─────────────────────────────────────────────────────────
  const origFetch = window.fetch;
  window.fetch = function () {
    const urlArg = arguments[0];
    return origFetch.apply(this, arguments).then((response) => {
      try {
        const u = typeof urlArg === 'string' ? urlArg : urlArg?.url || response.url;
        if (u) interceptedUrls.add(u);
      } catch(_) {}
      const clone = response.clone();
      clone
        .text()
        .then((text) => tryParseQuestions(text))
        .catch(() => {});
      return response;
    });
  };

  // ── Refresh: re-scan for quiz data ─────────────────────────────────────
  async function refreshAnswers() {
    if (isRefreshing) return;
    isRefreshing = true;
    updatePanel();

    // Clear old questions — we want only what matches the CURRENT page
    capturedQuestions = [];

    // Collect all GetNode URLs from performance entries (these are the key API calls)
    const getNodeUrls = new Set();

    try {
      const entries = performance.getEntriesByType('resource');
      entries.forEach(e => {
        if (e.initiatorType === 'xmlhttprequest' || e.initiatorType === 'fetch') {
          if (e.name.includes('GetNode')) {
            getNodeUrls.add(e.name);
          }
        }
      });
    } catch (_) {}

    // Also add any GetNode URLs we intercepted via hooks
    interceptedUrls.forEach(url => {
      if (url.includes('GetNode')) {
        getNodeUrls.add(url);
      }
    });

    console.log('[NHSA Helper] Found GetNode URLs:', [...getNodeUrls]);

    // Re-fetch each GetNode URL and extract questions
    for (const url of getNodeUrls) {
      try {
        const resp = await origFetch.call(window, url, { credentials: 'include' });
        const text = await resp.text();
        tryParseQuestions(text);
        interceptedUrls.add(url);
      } catch (err) {
        console.log('[NHSA Helper] Failed to fetch:', url, err);
      }
    }

    // Now validate: keep only questions that match what's shown on the page
    const pageTexts = getPageQuestions();
    console.log('[NHSA Helper] Page texts found:', pageTexts);

    if (pageTexts.length > 0 && capturedQuestions.length > 0) {
      const matched = capturedQuestions.filter(q => doesQuestionMatchPage(q.question, pageTexts));
      if (matched.length > 0) {
        // We found matching questions — show only those
        capturedQuestions = matched;
        console.log('[NHSA Helper] Matched questions:', matched.length);
      } else {
        // No text match — could be different formatting, keep all as fallback
        console.log('[NHSA Helper] No direct match, showing all', capturedQuestions.length, 'questions found');
      }
    }

    // Also try to match page answer options to further confirm
    if (capturedQuestions.length > 1) {
      const pageAnswerTexts = getPageAnswerTexts();
      if (pageAnswerTexts.length > 0) {
        const betterMatched = capturedQuestions.filter(q =>
          q.allAnswers.some(a => pageAnswerTexts.some(pa =>
            normalizeText(a.text) === normalizeText(pa)
          ))
        );
        if (betterMatched.length > 0) {
          capturedQuestions = betterMatched;
          console.log('[NHSA Helper] Answer-matched questions:', betterMatched.length);
        }
      }
    }

    isRefreshing = false;
    updatePanel();

    if (capturedQuestions.length > 0) {
      pulseButton();
    }
  }

  // Get answer option texts from the page (radio buttons, labels, etc.)
  function getPageAnswerTexts() {
    const texts = [];
    // Common patterns: radio button labels, list items in quiz forms
    document.querySelectorAll('label, .answer, [class*="answer"], [class*="option"], [class*="choice"]').forEach(el => {
      const text = (el.textContent || '').trim();
      if (text.length > 0 && text.length < 200) {
        texts.push(text);
      }
    });
    // Also check for radio/checkbox inputs with adjacent text
    document.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach(input => {
      const label = input.closest('label') || input.parentElement;
      if (label) {
        const text = (label.textContent || '').trim();
        if (text.length > 0) texts.push(text);
      }
    });
    return [...new Set(texts)];
  }

  // ── UI: inject styles ─────────────────────────────────────────────────
  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap');

      #nhsa-helper-btn {
        position: fixed;
        bottom: 20px;
        right: 20px;
        z-index: 999999;
        width: 40px;
        height: 40px;
        border-radius: 10px;
        background: #18181b;
        color: #a1a1aa;
        border: 1px solid #27272a;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.2s ease;
      }
      #nhsa-helper-btn:hover {
        background: #27272a;
        color: #fff;
        border-color: #3f3f46;
      }
      #nhsa-helper-btn.has-answers { color: #22c55e; }

      #nhsa-helper-badge {
        position: absolute;
        top: -6px;
        right: -6px;
        background: #22c55e;
        color: #000;
        font-size: 10px;
        font-weight: 600;
        font-family: 'Inter', sans-serif;
        min-width: 16px;
        height: 16px;
        border-radius: 8px;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0 4px;
        line-height: 1;
      }

      #nhsa-panel {
        position: fixed;
        bottom: 68px;
        right: 20px;
        z-index: 999998;
        width: 340px;
        max-height: 60vh;
        background: #09090b;
        border: 1px solid #27272a;
        border-radius: 12px;
        overflow: hidden;
        transform: translateY(8px) scale(0.98);
        opacity: 0;
        pointer-events: none;
        transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
        font-family: 'Inter', system-ui, sans-serif;
      }
      #nhsa-panel.visible {
        transform: translateY(0) scale(1);
        opacity: 1;
        pointer-events: auto;
      }

      #nhsa-panel-header {
        padding: 12px 16px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        border-bottom: 1px solid #27272a;
      }
      #nhsa-panel-header h3 {
        color: #fafafa;
        font-size: 13px;
        font-weight: 600;
        margin: 0;
        letter-spacing: -0.01em;
      }
      .nhsa-header-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .nhsa-header-actions button {
        background: none;
        border: none;
        color: #71717a;
        width: 28px;
        height: 28px;
        border-radius: 6px;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.15s;
      }
      .nhsa-header-actions button:hover {
        background: #27272a;
        color: #fafafa;
      }
      .nhsa-header-actions button.spinning svg {
        animation: nhsa-spin 0.6s linear infinite;
      }
      @keyframes nhsa-spin {
        to { transform: rotate(360deg); }
      }

      #nhsa-panel-body {
        padding: 8px;
        overflow-y: auto;
        max-height: calc(60vh - 50px);
      }
      #nhsa-panel-body::-webkit-scrollbar { width: 4px; }
      #nhsa-panel-body::-webkit-scrollbar-track { background: transparent; }
      #nhsa-panel-body::-webkit-scrollbar-thumb { background: #27272a; border-radius: 2px; }

      .nhsa-q-text {
        color: #71717a;
        font-size: 12px;
        line-height: 1.5;
        margin-bottom: 10px;
      }

      .nhsa-correct {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 14px;
        font-weight: 500;
        background: rgba(34, 197, 94, 0.08);
        color: #4ade80;
      }
      .nhsa-correct-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #22c55e;
        flex-shrink: 0;
      }

      .nhsa-empty {
        text-align: center;
        padding: 32px 16px;
      }
      .nhsa-empty-text {
        color: #52525b;
        font-size: 13px;
        line-height: 1.6;
        margin-bottom: 16px;
      }
      #nhsa-refresh-big {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 8px 16px;
        background: #18181b;
        border: 1px solid #27272a;
        color: #a1a1aa;
        border-radius: 8px;
        cursor: pointer;
        font-size: 12px;
        font-weight: 500;
        font-family: 'Inter', sans-serif;
        transition: all 0.15s;
      }
      #nhsa-refresh-big:hover {
        background: #27272a;
        color: #fafafa;
        border-color: #3f3f46;
      }
      #nhsa-refresh-big.spinning svg {
        animation: nhsa-spin 0.6s linear infinite;
      }

      .nhsa-footer {
        display: flex;
        padding: 8px;
        border-top: 1px solid #27272a;
      }
      .nhsa-footer button {
        flex: 1;
        padding: 6px;
        background: none;
        border: none;
        color: #52525b;
        font-size: 11px;
        font-weight: 500;
        font-family: 'Inter', sans-serif;
        cursor: pointer;
        border-radius: 6px;
        transition: all 0.15s;
      }
      .nhsa-footer button:hover {
        background: #18181b;
        color: #a1a1aa;
      }
    `;
    document.head.appendChild(style);
  }

  // ── UI: create floating button and panel ───────────────────────────────
  function createUI() {
    const btn = document.createElement("button");
    btn.id = "nhsa-helper-btn";
    btn.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
           stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>
        <circle cx="12" cy="12" r="10"/>
        <line x1="12" y1="17" x2="12.01" y2="17"/>
      </svg>
      <span id="nhsa-helper-badge" style="display:none">0</span>
    `;
    btn.addEventListener("click", togglePanel);
    document.body.appendChild(btn);

    const panel = document.createElement("div");
    panel.id = "nhsa-panel";
    panel.innerHTML = `
      <div id="nhsa-panel-header">
        <h3>Answers</h3>
        <div class="nhsa-header-actions">
          <button id="nhsa-refresh-btn" title="Scan">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 4 23 10 17 10"/>
              <polyline points="1 20 1 14 7 14"/>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
            </svg>
          </button>
          <button id="nhsa-close-btn" title="Close">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
      </div>
      <div id="nhsa-panel-body"></div>
    `;
    document.body.appendChild(panel);

    document.getElementById("nhsa-close-btn").addEventListener("click", togglePanel);
    document.getElementById("nhsa-refresh-btn").addEventListener("click", async () => {
      const b = document.getElementById("nhsa-refresh-btn");
      b.classList.add("spinning");
      await refreshAnswers();
      b.classList.remove("spinning");
    });

    updatePanel();
  }

  function togglePanel() {
    panelVisible = !panelVisible;
    const panel = document.getElementById("nhsa-panel");
    if (panel) panel.classList.toggle("visible", panelVisible);
    if (panelVisible && capturedQuestions.length === 0 && !isRefreshing) {
      refreshAnswers();
    }
  }

  function pulseButton() {
    const btn = document.getElementById("nhsa-helper-btn");
    if (btn) btn.classList.add("has-answers");
  }

  function updatePanel() {
    const body = document.getElementById("nhsa-panel-body");
    const badge = document.getElementById("nhsa-helper-badge");
    if (!body) return;

    // Find which questions match the current screen
    const pTexts = getPageQuestions();
    const pAnswers = getPageAnswerTexts();

    const onScreen = capturedQuestions.filter(q => {
      const qMatch = pTexts.length > 0 && doesQuestionMatchPage(q.question, pTexts);
      const aMatch = pAnswers.length > 0 && q.allAnswers.some(a =>
        pAnswers.some(p => normalizeText(a.text) === normalizeText(p))
      );
      return qMatch || aMatch;
    });

    if (badge) {
      const count = onScreen.length > 0 ? onScreen.length : capturedQuestions.length;
      badge.style.display = count > 0 ? "flex" : "none";
      badge.textContent = count;
    }

    // Show only the on-screen question; if none matched, fallback to all
    const toShow = onScreen.length > 0 ? onScreen : capturedQuestions;

    if (toShow.length === 0) {
      body.innerHTML = `
        <div class="nhsa-empty">
          <div class="nhsa-empty-text">
            ${isRefreshing ? 'Scanning...' : 'No questions found yet.'}
          </div>
          ${!isRefreshing ? `
            <button id="nhsa-refresh-big">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="23 4 23 10 17 10"/>
                <polyline points="1 20 1 14 7 14"/>
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
              </svg>
              Scan
            </button>
          ` : ''}
        </div>
      `;
      document.getElementById('nhsa-refresh-big')?.addEventListener('click', async () => {
        const b = document.getElementById('nhsa-refresh-big');
        if (b) b.classList.add('spinning');
        await refreshAnswers();
        if (b) b.classList.remove('spinning');
      });
      return;
    }

    let html = "";
    toShow.forEach(q => {
      const correct = q.allAnswers.filter(a => a.isCorrect);
      html += `<div style="padding: 12px;">
        <div class="nhsa-q-text">${escapeHtml(q.question)}</div>
        ${correct.map(a => `
          <div class="nhsa-correct">
            <span class="nhsa-correct-dot"></span>
            ${escapeHtml(a.text)}
          </div>
        `).join('')}
      </div>`;
    });

    body.innerHTML = html;
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  // ── Init ───────────────────────────────────────────────────────────────
  function init() {
    injectStyles();
    createUI();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
