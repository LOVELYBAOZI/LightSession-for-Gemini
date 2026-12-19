/* LightSession for Gemini — 内容脚本
 * 功能：
 * 1. 渲染裁剪防卡顿：只保留最近 N 条消息渲染，其余隐藏/移除（快照先存，数据不丢）
 * 2. 提示词索引：右侧面板列出当前对话所有提问，点击跳转
 * 3. 在本次对话中查找（含模型回复）
 * 4. 自动快照 → IndexedDB（阅读页/全局搜索的数据源）
 */
(() => {
  if (window.__lsgGeminiInjected) return;
  window.__lsgGeminiInjected = true;

  const MAX_MSG_LEN = 20000;
  const MAX_MSGS = 600;
  const NEW_CHAT = /^(新聊天|new chat|untitled)/i;

  /* ---------- 设置 ---------- */
  let autoCapture = true;
  let trimEnabled = true;
  let keepLast = 60;
  let trimMode = 'hide'; // 'hide' | 'detach'
  let hideBall = false;  // 隐藏页面上的 ⚡ 悬浮球（只能在弹窗设置里恢复）

  chrome.storage.local.get(
    { autoCapture: true, trimEnabled: true, keepLast: 60, trimMode: 'hide', hideBall: false },
    (r) => {
      autoCapture = !!r.autoCapture;
      trimEnabled = !!r.trimEnabled;
      keepLast = Number(r.keepLast) || 60;
      trimMode = r.trimMode === 'detach' ? 'detach' : 'hide';
      hideBall = !!r.hideBall;
      applyHide();
    }
  );
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if ('hideBall' in changes) { hideBall = !!changes.hideBall.newValue; applyHide(); }
    let changed = false;
    if ('autoCapture' in changes) { autoCapture = !!changes.autoCapture.newValue; changed = true; }
    if ('trimEnabled' in changes) { trimEnabled = !!changes.trimEnabled.newValue; changed = true; }
    if ('keepLast' in changes) { keepLast = Number(changes.keepLast.newValue) || 60; changed = true; }
    if ('trimMode' in changes) { trimMode = changes.trimMode.newValue === 'detach' ? 'detach' : 'hide'; changed = true; }
    if (!changed) return;
    lastTrimCount = -1; // 设置变更后强制重算裁剪
    if (!trimEnabled) restoreAll();
    applyTrim();
  });

  /* ---------- 悬浮球显示 / 隐藏 ---------- */
  function applyHide() {
    const el = $('lsg-panel');
    if (!el) return;
    el.classList.toggle('lsg-hidden', hideBall);
    if (hideBall) hideTip(); // 隐藏时提示气泡不能留在页面上
  }

  /* ---------- 运行状态 ---------- */
  let items = [];            // 提示词索引 {el, text}
  let searchMatches = [];    // 查找命中 {el, role, text}
  let matchPos = -1;
  let pendingMessages = [];  // URL 还没有会话 id 时的暂存消息
  let rebuildTimer = 0;
  let saveTimer = 0;
  let trimTimer = 0;
  let trimPausedUntil = 0;   // 滚回顶部查看旧消息时暂停裁剪
  let detached = [];         // detach 模式下被移除的节点
  let lastSig = '';
  let lastHref = location.href;
  let lastScroller = null;
  let lastMutationAt = 0;     // 最近一次 DOM 变化时间（判断是否在流式输出）
  let dirtySinceSave = false; // 上次落库后是否有新变更
  let lastTrimCount = -1;     // 消息数没变就跳过重裁（流式期间省掉大排序）
  let msgObserver = null;     // 全局 observer，ensureScroller 里重挂到会话容器

  const $ = (id) => document.getElementById(id);

  /* ---------- URL / 标题 ---------- */
  function chatIdFromUrl() {
    const m = location.pathname.match(/\/app\/([^\/?#]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  function pageTitle() {
    return (document.title || '')
      .replace(/\s*[-–—]\s*(Google\s*)?Gemini\s*$/i, '')
      .trim();
  }

  /* ---------- DOM 提取 ---------- */
  function pick(primary, fallbacks) {
    let els = document.querySelectorAll(primary);
    if (els.length) return [...els];
    for (const f of fallbacks) {
      els = document.querySelectorAll(f);
      if (els.length) return [...els];
    }
    return [];
  }
  function userEls() {
    return pick('user-query', ['.user-query-container', '[data-test-id="user-query"]']);
  }
  function modelEls() {
    return pick('model-response', ['.model-response-container', '.conversation-container > .response-container']);
  }
  function messageEls() {
    const all = [...userEls(), ...modelEls()];
    all.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
    return all;
  }

  /* ---------- 突变相关性过滤 + 脏消息标记 ----------
   * Gemini 输入框是 contenteditable：每敲一个字都会产生大量 DOM 突变。
   * 两层防御：
   * 1. 观察范围收窄到会话滚动容器（ensureScroller 重挂）——打字的突变根本不会产生记录；
   * 2. 相关性过滤兜底——只有落在消息节点内或整条消息增删的变化才调度任务，
   *    同时把受影响的消息根节点标进 dirtyMsgEls，保存时只重提取这些节点。
   */
  const MSG_SEL =
    'user-query, model-response, .user-query-container, .model-response-container, [data-test-id="user-query"]';
  const dirtyMsgEls = new Set(); // observer 标记“文本已变化”的消息节点
  function msgRootOf(n) {
    while (n && n !== document.body) {
      if (n.nodeType === 1 && n.matches && n.matches(MSG_SEL)) return n;
      n = n.parentElement;
    }
    return null;
  }
  function msgNodeHit(n) {
    return n.nodeType === 1 && (n.matches(MSG_SEL) || n.querySelector(MSG_SEL));
  }
  function mutationRelevant(muts) {
    let rel = false;
    for (const m of muts) {
      if (m.type === 'characterData') {
        const root = msgRootOf(m.target);
        if (root) { dirtyMsgEls.add(root); rel = true; }
        continue;
      }
      let hit = false;
      for (const n of m.addedNodes) {
        if (msgNodeHit(n)) { hit = true; break; }
      }
      if (!hit) {
        for (const n of m.removedNodes) {
          if (msgNodeHit(n)) { hit = true; break; }
        }
      }
      if (hit) { rel = true; continue; }
      const root = msgRootOf(m.target);
      if (root) { dirtyMsgEls.add(root); rel = true; }
    }
    return rel;
  }

  function cleanClone(el) {
    const c = el.cloneNode(true);
    c.querySelectorAll(
      'button, [role="button"], [class*="footer"], [class*="feedback"], [class*="actions"], [class*="chip"]'
    ).forEach((n) => n.remove());
    return c;
  }
  function normalizeText(t) {
    return ((t || '') + '').replace(/\n{3,}/g, '\n\n').trim();
  }
  function textOf(el, preferSel) {
    // 定点提取：直接读文本容器的 innerText，不再克隆整条消息的大 DOM（KaTeX 场景一个回复可达数万节点）
    if (preferSel) {
      try {
        const inner = el.querySelector(preferSel);
        if (inner) return normalizeText(inner.innerText).slice(0, MAX_MSG_LEN);
      } catch (e) { /* fallthrough */ }
    }
    // 兜底：小范围克隆后清洗（沿用旧逻辑）
    const c = cleanClone(el);
    const inner = preferSel ? c.querySelector(preferSel) : null;
    return normalizeText((inner || c).innerText).slice(0, MAX_MSG_LEN);
  }
  /* 缓存策略：由 observer 标记“脏”消息，保存时只重提取脏节点；
   * 不再对全部消息读 textContent 做代理比较（长对话单次快照可省几十至上百毫秒） */
  const textCache = new WeakMap();
  function textOfCached(el, preferSel) {
    const c = textCache.get(el);
    if (c && !dirtyMsgEls.has(el)) return c.text;
    const t = textOf(el, preferSel);
    textCache.set(el, { text: t });
    dirtyMsgEls.delete(el);
    return t;
  }
  function userText(el) { return textOfCached(el, '.query-text'); }
  function modelText(el) { return textOfCached(el, '.response-container'); }

  function extractAll() {
    const users = userEls();
    const models = modelEls();
    if (!users.length && !models.length) return null;
    const messages = [];
    users.forEach((el, i) => {
      const t = userText(el);
      if (t) messages.push({ role: 'user', index: i, text: t });
    });
    models.forEach((el, i) => {
      const t = modelText(el);
      if (t) messages.push({ role: 'model', index: i, text: t });
    });
    if (messages.length > MAX_MSGS) messages.length = MAX_MSGS;
    return messages;
  }

  /* ---------- 渲染裁剪（防"页面无响应"核心） ---------- */
  function trimmedCount() {
    let n = 0;
    userEls().forEach((el) => { if (el.__lsgTrimmed) n++; });
    modelEls().forEach((el) => { if (el.__lsgTrimmed) n++; });
    return n + detached.length;
  }

  function restoreAll() {
    messageEls().forEach((el) => {
      if (el.__lsgTrimmed) {
        el.style.display = '';
        el.__lsgTrimmed = false;
      }
    });
    while (detached.length) {
      const d = detached.pop();
      try {
        if (d.parent && d.el) {
          if (d.next && d.next.parentNode === d.parent) d.parent.insertBefore(d.el, d.next);
          else d.parent.appendChild(d.el);
        }
      } catch (e) { /* 节点已被框架接管，忽略 */ }
      if (d.el) d.el.__lsgTrimmed = false;
    }
    lastTrimCount = -1; // 已还原，允许后续重新裁剪
    updateTrimBadge();
  }

  function applyTrim() {
    if (!trimEnabled) { lastTrimCount = Number.MAX_SAFE_INTEGER; updateTrimBadge(); return; } // 置哨兵，避免 700ms 巡检空跑
    if (Date.now() < trimPausedUntil) { updateTrimBadge(); return; }
    const n = userEls().length + modelEls().length; // 廉价计数，先不做全量排序
    if (n === lastTrimCount) { updateTrimBadge(); return; } // 消息数没变就跳过重裁
    lastTrimCount = n;
    if (n <= keepLast) { updateTrimBadge(); return; }
    // detach 模式依赖快照兜底，自动保存关闭时降级为隐藏，避免数据丢失
    const mode = trimMode === 'detach' && autoCapture ? 'detach' : 'hide';
    const els = messageEls(); // 只在真正要裁剪时才做全量排序
    const old = els.slice(0, els.length - keepLast);
    let did = false;
    for (const el of old) {
      if (el.__lsgTrimmed) continue;
      el.__lsgTrimmed = true;
      did = true;
      if (mode === 'detach' && el.parentNode) {
        detached.push({ el, parent: el.parentNode, next: el.nextSibling });
        try { el.parentNode.removeChild(el); } catch (e) { /* 忽略 */ }
      } else {
        el.style.display = 'none';
      }
    }
    if (did) updateTrimBadge();
  }

  function updateTrimBadge() {
    const badge = $('lsg-trim');
    if (!badge) return;
    const n = trimmedCount();
    if (n > 0) {
      badge.style.display = '';
      badge.textContent = '⚡ 已裁剪 ' + n + ' 条旧消息 · 完整内容见阅读页';
    } else {
      badge.style.display = 'none';
    }
  }

  /* 滚回顶部 → 暂时还原旧消息供查看 */
  function onScrollerScroll() {
    const sc = lastScroller;
    if (!sc) return;
    if (sc.scrollTop < 80) {
      trimPausedUntil = Date.now() + 15000;
      restoreAll();
    }
  }

  function findScroller() {
    const start = userEls()[0] || modelEls()[0]; // 只需第一条消息，免去全量排序
    let n = start;
    while (n && n !== document.body) {
      const s = getComputedStyle(n);
      if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 100) {
        return n;
      }
      n = n.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function ensureScroller() {
    const sc = findScroller();
    if (sc && sc !== lastScroller) {
      if (lastScroller) lastScroller.removeEventListener('scroll', onScrollerScroll);
      lastScroller = sc;
      sc.addEventListener('scroll', onScrollerScroll, { passive: true });
      // 观察范围收窄到会话滚动容器：输入框打字不再产生任何 MutationRecord
      if (msgObserver) {
        msgObserver.disconnect();
        msgObserver.observe(sc, { childList: true, subtree: true, characterData: true });
        // 重挂窗口期可能漏观察，全量标记一次，下轮保存兜底重提取
        userEls().forEach((el) => dirtyMsgEls.add(el));
        modelEls().forEach((el) => dirtyMsgEls.add(el));
      }
    }
  }

  /* ---------- 快照保存 ---------- */
  function mergeArr(prev, next) {
    const map = new Map();
    const put = (m) => {
      const k = m.role + ':' + m.index;
      const o = map.get(k);
      if (!o || (m.text || '').length > (o.text || '').length) map.set(k, m);
    };
    (prev || []).forEach(put);
    (next || []).forEach(put);
    return [...map.values()].sort(
      (a, b) => a.index - b.index || (a.role === 'user' ? -1 : 1)
    );
  }

  function doSave(manual) {
    if (!autoCapture && !manual) return;
    let messages = extractAll();
    if (!messages || !messages.length) return;
    dirtySinceSave = false; // 本次变更已落库
    if (pendingMessages.length) {
      messages = mergeArr(pendingMessages, messages);
      pendingMessages = [];
    }
    const id = chatIdFromUrl();
    if (!id) { pendingMessages = messages; return; }
    const t = pageTitle();
    const firstUser = messages.find((m) => m.role === 'user');
    const chat = {
      id,
      title:
        t && !NEW_CHAT.test(t)
          ? t
          : (firstUser ? firstUser.text.slice(0, 60) : '') || '未命名对话',
      url: location.origin + location.pathname,
      updatedAt: Date.now(),
      messages
    };
    try { chrome.runtime.sendMessage({ type: 'LSG_SAVE', chat }); } catch (e) { /* 上下文失效 */ }
  }

  function scheduleSave(manual) {
    clearTimeout(saveTimer);
    // 流式输出期间（1.5s 内持续有 DOM 变化）防抖拉长到 3.5s，停稳后恢复 900ms；
    // 长流式期间的增量由 start() 里的 10s 兜底存档保证
    const streaming = Date.now() - lastMutationAt < 1500;
    saveTimer = setTimeout(() => doSave(manual), manual ? 0 : (streaming ? 3500 : 900));
  }
  function scheduleTrim() {
    clearTimeout(trimTimer);
    trimTimer = setTimeout(applyTrim, 1600); // 晚于快照(900ms)，保证先存后裁
  }

  /* ---------- 面板拖动 + 位置记忆 ---------- */
  let panelPos = null;       // {x, y} 视口坐标（面板左上角），null = 用 CSS 默认位置
  let dragJustMoved = false; // 拖动结束后抑制下一次 click，避免拖完误触收起

  function applyPos() {
    const el = $('lsg-panel');
    if (!el || !panelPos) return;
    el.style.right = 'auto';
    el.style.transform = 'none';
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(0, panelPos.x), Math.max(0, window.innerWidth - r.width));
    const y = Math.min(Math.max(0, panelPos.y), Math.max(0, window.innerHeight - r.height));
    panelPos = { x, y };
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    updateDir();
  }

  /* 依据按钮贴近的屏幕边，决定面板往中心方向展开（四边自适应） */
  function updateDir() {
    const el = $('lsg-panel');
    const body = $('lsg-body');
    if (!el || !body) return;
    const r = el.getBoundingClientRect();
    const W = window.innerWidth, H = window.innerHeight;
    const openRight = (W - r.right) >= r.left; // 右侧空间更大 → 向右展开
    const openDown = (H - r.bottom) >= r.top;  // 下侧空间更大 → 向下展开
    el.classList.toggle('lsg-x-left', openRight);
    el.classList.toggle('lsg-x-right', !openRight);
    el.classList.toggle('lsg-y-top', openDown);
    el.classList.toggle('lsg-y-bottom', !openDown);
    // 限制面板尺寸：朝中心展开时完整可见，不被屏幕边缘裁切
    const maxW = Math.max(180, Math.min(274, openRight ? W - r.left - 50 : r.left - 16));
    const maxH = Math.max(140, Math.min(H * 0.66, openDown ? H - r.top - 8 : r.bottom - 8));
    body.style.maxWidth = maxW + 'px';
    body.style.maxHeight = maxH + 'px';
  }
  function savePos() {
    try { chrome.storage.local.set({ panelPos }); } catch (e) { /* 上下文失效 */ }
  }
  function loadPos() {
    try {
      chrome.storage.local.get({ panelPos: null }, (r) => {
        if (r.panelPos && Number.isFinite(r.panelPos.x) && Number.isFinite(r.panelPos.y)) {
          panelPos = { x: r.panelPos.x, y: r.panelPos.y };
          applyPos();
        }
      });
    } catch (e) { /* 忽略 */ }
  }
  function resetPos() {
    panelPos = null;
    try { chrome.storage.local.remove('panelPos'); } catch (e) { /* 忽略 */ }
    const el = $('lsg-panel');
    if (el) el.style.left = el.style.top = el.style.right = el.style.transform = '';
    updateDir(); // 回到默认位置（右侧居中）后同步展开方向
  }

  function initDrag() {
    const panel = $('lsg-panel');
    let drag = null;
    const startDrag = (e) => {
      if (e.button !== 0) return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false };
      panelPos = { x: r.left, y: r.top };
      applyPos(); // 从 CSS 默认位置切换到 JS 像素定位，后续拖动不跳变
      panel.classList.add('lsg-dragging');
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      e.preventDefault(); // 防止拖动时选中文字
    };
    const onMove = (e) => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return;
      drag.moved = true;
      panelPos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
      applyPos();
    };
    const endDrag = () => {
      if (!drag) return;
      panel.classList.remove('lsg-dragging');
      if (drag.moved) {
        dragJustMoved = true;
        savePos(); // 松手即存，下次打开还在这个位置
        setTimeout(() => { dragJustMoved = false; }, 0); // click 事件先于此回调派发，保证抑制生效后自动复位
      }
      drag = null;
    };
    // ⚡ 与标题栏都可按住拖动。
    // 双击复位只绑在标题栏上：悬浮球快速连点本身就是「展开/收起」，
    // 若也绑双击复位，连点第二下会触发 dblclick → resetPos()，
    // 表现为「收起后再点一下，面板跳回默认位置并展开」。
    [$('lsg-toggle'), $('lsg-head')].forEach((h) => {
      if (h) h.addEventListener('pointerdown', startDrag);
    });
    const headEl = $('lsg-head');
    if (headEl) headEl.addEventListener('dblclick', (ev) => { ev.preventDefault(); resetPos(); }); // 双击标题栏复位到默认位置
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('resize', () => {
      if (panelPos) { applyPos(); savePos(); }
      updateDir(); // 默认位置（未拖动过）也随窗口重算展开方向
    });
  }

  /* ---------- 点击面板外的空白处自动收起 ---------- */
  function initOutsideClick() {
    const panel = $('lsg-panel');
    window.addEventListener('click', (e) => {
      if (panel.classList.contains('lsg-min')) return; // 已收起则不处理
      if (dragJustMoved) return;                        // 刚拖完的那次 click 不算
      const t = e.target;
      if (t && t.nodeType === 1 && (panel.contains(t) || t.closest('#lsg-tip'))) return; // 点在面板/提示气泡内不收起
      panel.classList.add('lsg-min');
      $('lsg-toggle').textContent = '⚡';
      hideTip();
    }, true); // 捕获阶段：即使页面阻止了冒泡也能收到
  }

  /* ---------- 悬浮提示：自定义气泡，悬停即弹（比原生 title 快且明显） ---------- */
  let tipEl = null;
  let tipTimer = 0;
  function ensureTip() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.id = 'lsg-tip';
    tipEl.setAttribute('role', 'tooltip');
    document.documentElement.appendChild(tipEl);
    return tipEl;
  }
  function showTip(el) {
    const tip = ensureTip();
    tip.textContent = el.dataset.tip || '';
    tip.style.visibility = 'hidden'; // 先隐藏测量尺寸，避免定位闪跳
    tip.classList.add('lsg-tip-show');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = r.left + r.width / 2 - tw / 2;
    x = Math.min(Math.max(6, x), Math.max(6, window.innerWidth - tw - 6));
    let y = r.bottom + 8;
    if (y + th > window.innerHeight - 6) y = r.top - th - 8; // 底部放不下 → 弹在上方
    tip.style.left = x + 'px';
    tip.style.top = Math.max(6, y) + 'px';
    tip.style.visibility = '';
  }
  function hideTip() {
    clearTimeout(tipTimer);
    if (tipEl) tipEl.classList.remove('lsg-tip-show');
  }
  function initTips() {
    const panel = $('lsg-panel');
    panel.addEventListener('mouseover', (e) => {
      const t = e.target.closest('[data-tip]');
      if (!t) return;
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => showTip(t), 100); // 停留 100ms 再弹，扫过不闪
    });
    panel.addEventListener('mouseout', (e) => {
      const from = e.target.closest('[data-tip]');
      if (!from) return;
      const to = e.relatedTarget;
      if (to && to.nodeType === 1 && to.closest('[data-tip]') === from) return; // 同一控件内部移动不隐藏
      clearTimeout(tipTimer);
      hideTip();
    });
    window.addEventListener('scroll', hideTip, true); // 滚动即隐藏，避免提示悬空
    window.addEventListener('blur', hideTip);
  }

  /* ---------- 侧边面板 ---------- */
  function ensurePanel() {
    if ($('lsg-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'lsg-panel';
    panel.innerHTML = [
      '<button id="lsg-toggle" data-tip="点击：展开 / 收起面板&#10;点面板外空白处：自动收起&#10;按住：拖动位置（自动记忆）">⚡</button>',
      '<div id="lsg-body">',
      '<div id="lsg-head" data-tip="按住：拖动面板&#10;双击：复位位置&#10;右侧数字＝当前对话提问条数"><span class="lsg-grip">⋮⋮</span><span>提示词索引</span><span id="lsg-count">0</span></div>',
      '<input id="lsg-search" type="text" placeholder="在本次对话中查找…" data-tip="在当前对话内查找（含 AI 回复）&#10;输入关键词列出命中消息&#10;Enter：循环跳到下一条　Esc：清空">',
      '<div id="lsg-list"></div>',
      '<div id="lsg-trim"></div>',
      '<div id="lsg-foot"><button id="lsg-reader" data-tip="打开独立全文阅读页：完整浏览对话、跨对话全局搜索、导出 Markdown（快捷键 Alt+Shift+G）">📖 阅读全文</button><button id="lsg-save" data-tip="立即把当前对话完整存入本地快照（平时自动保存，一般不用点）">💾 保存快照</button></div>',
      '</div>'
    ].join('');
    document.documentElement.appendChild(panel);
    panel.classList.add('lsg-min'); // 打开页面时默认收起索引面板，不自动展开
    if (hideBall) panel.classList.add('lsg-hidden'); // 上次设置为隐藏 → 悬浮球不出现

    $('lsg-toggle').addEventListener('click', () => {
      if (dragJustMoved) { dragJustMoved = false; return; } // 刚拖动完，不触发展开/收起
      panel.classList.toggle('lsg-min');
      $('lsg-toggle').textContent = panel.classList.contains('lsg-min') ? '⚡' : '»';
      hideTip(); // 收起面板后提示气泡跟着消失
    });
    let searchTimer = 0;
    $('lsg-search').addEventListener('input', (e) => {
      const v = e.target.value; // 150ms 防抖：长对话连续输入不卡
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => renderList(v), 150);
    });
    $('lsg-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && searchMatches.length) {
        matchPos = (matchPos + 1) % searchMatches.length;
        jumpTo(searchMatches[matchPos].el);
      } else if (e.key === 'Escape') {
        e.target.value = '';
        clearTimeout(searchTimer);
        renderList('');
      }
    });
    $('lsg-reader').addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'LSG_OPEN_READER', chatId: chatIdFromUrl() || '' });
      } catch (e) { /* 忽略 */ }
    });
    $('lsg-save').addEventListener('click', () => {
      doSave(true);
      const b = $('lsg-save');
      b.textContent = '已保存 ✓';
      setTimeout(() => { b.textContent = '💾 保存快照'; }, 1200);
    });
    initDrag();
    initTips(); // 悬停弹出功能说明
    initOutsideClick(); // 展开状态下点击面板外空白处自动收起
    applyPos(); // 兜底：storage 回调先于面板创建完成时也能恢复位置
    updateDir(); // 未拖动过（默认位置）时也确定展开方向
    updateTrimBadge();
  }

  function jumpTo(el) {
    if (!el) return;
    if (el.__lsgTrimmed) {
      trimPausedUntil = Date.now() + 15000;
      restoreAll();
      setTimeout(() => {
        try {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.add('lsg-flash');
          setTimeout(() => el.classList.remove('lsg-flash'), 1400);
        } catch (e) { /* 忽略 */ }
      }, 80);
      return;
    }
    try {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('lsg-flash');
      setTimeout(() => el.classList.remove('lsg-flash'), 1400);
    } catch (e) { /* 忽略 */ }
  }

  function makeRow(num, numText, text, onClick, fullText) {
    const row = document.createElement('div');
    row.className = 'lsg-item';
    const numEl = document.createElement('span');
    numEl.className = 'lsg-num';
    numEl.textContent = numText;
    const txt = document.createElement('span');
    txt.className = 'lsg-text';
    txt.textContent = text;
    row.append(numEl, txt);
    row.dataset.tip = (fullText || text) + '\n—— 点击跳转到该消息'; // 悬停弹出完整原文
    row.addEventListener('click', onClick);
    return row;
  }

  function renderList(filter) {
    if (!$('lsg-panel')) return;
    const list = $('lsg-list');
    const f = (filter || '').trim().toLowerCase();
    searchMatches = [];
    matchPos = -1;
    list.innerHTML = '';
    if (f) {
      const all = [];
      userEls().forEach((el) => all.push({ el, role: 'user', text: userText(el) }));
      modelEls().forEach((el) => all.push({ el, role: 'model', text: modelText(el) }));
      all.filter((x) => x.text && x.text.toLowerCase().includes(f)).forEach((x) => {
        searchMatches.push(x);
        list.appendChild(
          makeRow('你/AI', x.role === 'user' ? '你' : 'AI', x.text.slice(0, 140), () => jumpTo(x.el), x.text)
        );
      });
      $('lsg-count').textContent = searchMatches.length + ' 处';
    } else {
      items.forEach((x, i) => {
        list.appendChild(
          makeRow(i, String(i + 1).padStart(2, '0'), x.text.slice(0, 140), () => jumpTo(x.el), x.text)
        );
      });
      $('lsg-count').textContent = items.length + ' 条';
    }
    $('lsg-panel').style.display = (items.length || searchMatches.length) ? 'flex' : 'none';
  }

  function rebuildItems() {
    ensurePanel();
    const us = userEls();
    const ms = modelEls();
    const sig = us.length + '|' + ms.length;
    if (sig === lastSig) return;
    lastSig = sig;
    ensureScroller(); // 仅消息数变化时重找滚动容器，避免打字后反复 getComputedStyle
    items = us.map((el) => ({ el, text: userText(el) })).filter((x) => x.text);
    const searching = $('lsg-search') && $('lsg-search').value.trim();
    if (!searching) renderList('');
    applyTrim();
  }

  function rebuildSoon() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuildItems, 250);
  }

  /* ---------- 启动 ---------- */
  function start() {
    ensurePanel();
    loadPos(); // 恢复上次保存的面板位置
    // 先建 observer（先挂 body 兜底），ensureScroller 首次运行时再收窄到会话容器
    msgObserver = new MutationObserver((muts) => {
      if (!mutationRelevant(muts)) return; // 无关变化：完全不调度
      lastMutationAt = Date.now();
      dirtySinceSave = true;
      rebuildSoon();
      scheduleSave(false);
    });
    msgObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    rebuildItems();
    doSave(false);

    setInterval(() => {
      if (lastScroller && !lastScroller.isConnected) { lastScroller = null; ensureScroller(); }
      if (lastTrimCount === -1) applyTrim(); // 还原旧消息/改设置后，无需等 DOM 变化也能重新裁剪
      if (location.href === lastHref) return;
      const hadId = /\/app\/[^\/?#]+/.test(lastHref);
      lastHref = location.href;
      lastSig = '';
      rebuildSoon();
      if (!hadId && chatIdFromUrl()) scheduleSave(true); // 冲flush暂存消息
    }, 700);

    // 流式兜底存档：每 10s 落一次增量，长回答期间页面崩溃也不丢已生成内容
    setInterval(() => {
      if (dirtySinceSave) doSave(false);
    }, 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
