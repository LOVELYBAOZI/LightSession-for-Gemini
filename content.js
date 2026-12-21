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
  let trimMode = 'detach'; // 'hide' | 'detach'（默认移除：DOM 总量最小，最省内存）
  let hideBall = false;  // 隐藏页面上的 ⚡ 悬浮球（只能在弹窗设置里恢复）
  let cvEnabled = true;  // 视口外消息跳过渲染（content-visibility）
  let noBlur = true;     // 流式输出期间关闭页面模糊层（backdrop-filter 是 GPU 大户）
  let diagOn = true;     // 性能诊断日志（弹窗可关 / 可导出）

  chrome.storage.local.get(
    {
      autoCapture: true, trimEnabled: true, keepLast: 60, trimMode: 'detach',
      hideBall: false, cvEnabled: true, noBlur: true, diag: true
    },
    (r) => {
      autoCapture = !!r.autoCapture;
      trimEnabled = !!r.trimEnabled;
      keepLast = Number(r.keepLast) || 60;
      trimMode = r.trimMode === 'hide' ? 'hide' : 'detach';
      hideBall = !!r.hideBall;
      cvEnabled = r.cvEnabled !== false;
      noBlur = r.noBlur !== false;
      diagOn = r.diag !== false;
      applyHide();
      applyRenderMode();
    }
  );
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if ('hideBall' in changes) { hideBall = !!changes.hideBall.newValue; applyHide(); }
    if ('cvEnabled' in changes) { cvEnabled = changes.cvEnabled.newValue !== false; applyRenderMode(); }
    if ('diag' in changes) { diagOn = !!changes.diag.newValue; if (!diagOn) flushDiag(); }
    if ('noBlur' in changes) {
      noBlur = changes.noBlur.newValue !== false;
      if (!noBlur) document.documentElement.classList.remove('lsg-streaming', 'lsg-split');
    }
    let changed = false;
    if ('autoCapture' in changes) { autoCapture = !!changes.autoCapture.newValue; changed = true; }
    if ('trimEnabled' in changes) { trimEnabled = !!changes.trimEnabled.newValue; changed = true; }
    if ('keepLast' in changes) { keepLast = Number(changes.keepLast.newValue) || 60; changed = true; }
    if ('trimMode' in changes) { trimMode = changes.trimMode.newValue === 'hide' ? 'hide' : 'detach'; changed = true; }
    if (!changed) return;
    lastTrimCount = -1; // 设置变更后强制重算裁剪
    if (!trimEnabled) restoreAll();
    applyTrim();
  });

  /* ---------- 渲染模式开关 ---------- */
  function applyRenderMode() {
    // html.lsg-cv：屏幕外的消息跳过样式/布局/绘制（content-visibility: auto，见 content.css）
    document.documentElement.classList.toggle('lsg-cv', !!cvEnabled);
  }

  /* ---------- 性能诊断日志 ----------
   * 记录四类数据，供离线分析“卡在哪一步、卡多久、是谁的锅”：
   *  - loaf/lt：长任务（>50ms 的帧），含耗时最长的脚本来源（扩展自身 or Gemini 脚本）与样式/布局耗时
   *  - ev：响应超过 16ms 的输入事件（滚轮/按键/点击），含输入延迟
   *  - 自身操作：mut 突变批次、trim 裁剪、save 存档、idx 索引重建、text 文本提取、restore 还原
   *  - 标记：sOn/sOff 流式开始/结束（含模糊层开关）、ui 停止键→麦克风切换、vis 前后台、env/stat 环境与规模
   * 每条都带 s=1/0（当时是否在流式输出），存在 chrome.storage.local 的 lsgDiag 里，弹窗可导出/清空。
   */
  const DIAG_KEY = 'lsgDiag';
  const DIAG_MAX = 4000;
  let diagBuf = [];
  let diagFlushTimer = 0;
  let streamStartedAt = 0;
  let lastBusyAt = 0; // 最近一次长动画帧时间：收尾时等主线程空闲再恢复毛玻璃
  const recentLoaf = []; // 最近的长帧 {t, d}，用于汇总“分屏打开后 3s”的长帧总量
  // 输入专项聚合（每分钟随 stat 落库后清零）：只记次数/耗时分桶，不记按键内容
  const KEY_BUCKETS = [16, 50, 100, 300]; // <16 / 16-50 / 50-100 / 100-300 / >=300 ms
  const keyHist = { c: [0, 0, 0, 0, 0], n: [0, 0, 0, 0, 0] }; // c=组词标记键(isComposing/229)，n=普通键
  const keyRegion = { c: 0, p: 0, o: 0 }; // 输入框 / 本扩展面板 / 页面其他位置
  let keyTotal = 0, keyComp = 0, compStart = 0, compEnd = 0;
  let keyRepeat = 0, keyIsComp = 0, key229 = 0; // 长按重复 / 浏览器组词态 / keyCode229（三者可能重叠）
  const inputTypeHist = [0, 0, 0, 0, 0]; // input 事件：组词 / 普通插入 / 删除 / 粘贴拖拽 / 其他
  let compDurMs = 0, compMaxMs = 0, compT0 = 0; // 单次组词会话时长合计与峰值
  let mutBatches = 0, mutRecords = 0, mutTimeMs = 0; // observer 全量回调统计（含未达单条日志阈值的快批次）
  // 打字减压：仅在“输入框内持续按键”后的短窗口内挂 lsg-typing，并延后本扩展的索引/存档调度
  const TYPING_TAIL = 700;
  let typingUntil = 0, typingTimer = 0, typingWorkDeferred = false;
  let typingIdleHook = null;
  function isUserTyping() { return Date.now() < typingUntil; }
  function isComposerEl(t) {
    return !!(t && t.nodeType === 1 && t.closest && t.closest('textarea, input, [contenteditable=""], [contenteditable="true"]'));
  }
  function pokeTyping(inComposer) {
    if (!inComposer) return;
    typingUntil = Date.now() + TYPING_TAIL;
    try { document.documentElement.classList.add('lsg-typing'); } catch (e) { /* ignore */ }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      typingUntil = 0;
      try { document.documentElement.classList.remove('lsg-typing'); } catch (e) { /* ignore */ }
      if (typingWorkDeferred && typeof typingIdleHook === 'function') {
        typingWorkDeferred = false;
        try { typingIdleHook(); } catch (e) { /* ignore */ }
      }
    }, TYPING_TAIL + 80);
  }
  function keyBucketIndex(ms) { for (let i = 0; i < KEY_BUCKETS.length; i++) if (ms < KEY_BUCKETS[i]) return i; return KEY_BUCKETS.length; }
  function initInputProbe() {
    // bubble 阶段：窗口 bubble 晚于 Gemini 根节点的事件处理，timeStamp 到现在近似“排队+页面处理”耗时（不含绘制）
    window.addEventListener('keydown', (e) => {
      try {
        const ms = performance.now() - e.timeStamp;
        const composing = e.isComposing || e.keyCode === 229;
        keyTotal++;
        if (composing) keyComp++;
        if (e.repeat) keyRepeat++;
        if (e.isComposing) keyIsComp++;
        if (e.keyCode === 229) key229++;
        keyHist[composing ? 'c' : 'n'][keyBucketIndex(ms)]++;
        const t = e.target;
        let inComposer = false;
        if (t && t.nodeType === 1 && t.closest) {
          if (t.closest('#lsg-panel')) keyRegion.p++;
          else if (isComposerEl(t)) { keyRegion.c++; inComposer = true; }
          else keyRegion.o++;
        } else keyRegion.o++;
        pokeTyping(inComposer);
      } catch (x) { /* 忽略统计异常 */ }
    });
    // input 事件带 inputType，能区分拼音组词提交、普通上屏、退格长按、粘贴；只记类别次数
    window.addEventListener('input', (e) => {
      try {
        const it = String(e.inputType || '');
        if (/composition/i.test(it)) inputTypeHist[0]++;
        else if (/^delete/.test(it)) inputTypeHist[2]++;
        else if (/paste|drop/i.test(it)) inputTypeHist[3]++;
        else if (/^insert/.test(it)) inputTypeHist[1]++;
        else inputTypeHist[4]++;
        if (isComposerEl(e.target)) pokeTyping(true);
      } catch (x) { /* ignore */ }
    }, true);
    // 用 window 捕获（比 document 更早），避免页面在捕获链上 stopPropagation 后漏统计
    window.addEventListener('compositionstart', () => {
      compStart++; compT0 = performance.now();
    }, true);
    window.addEventListener('compositionend', () => {
      compEnd++;
      if (compT0) {
        const d = performance.now() - compT0;
        compDurMs += d;
        if (d > compMaxMs) compMaxMs = d;
        compT0 = 0;
      }
      pokeTyping(true);
    }, true);
  }
  function isStreamingNow() { return Date.now() - lastMutationAt < 1500; }
  function diag(kind, d, extra, tAbs) {
    if (!diagOn) return;
    const e = { t: tAbs || Math.round(performance.timeOrigin + performance.now()), k: kind, s: isStreamingNow() ? 1 : 0 };
    if (d !== undefined && d !== null) e.d = Math.max(0, Math.round(d));
    if (extra) Object.assign(e, extra);
    diagBuf.push(e);
    if (diagBuf.length > 300) flushDiag();
    else if (!diagFlushTimer) diagFlushTimer = setTimeout(flushDiag, 15000);
  }
  function flushDiag() {
    clearTimeout(diagFlushTimer);
    diagFlushTimer = 0;
    if (!diagBuf.length) return;
    const chunk = diagBuf;
    diagBuf = [];
    try {
      chrome.storage.local.get({ [DIAG_KEY]: null }, (r) => {
        const data = r[DIAG_KEY] || { v: 1, since: Date.now(), entries: [] };
        data.entries = (data.entries || []).concat(chunk);
        if (data.entries.length > DIAG_MAX) data.entries = data.entries.slice(-DIAG_MAX);
        chrome.storage.local.set({ [DIAG_KEY]: data });
      });
    } catch (e) { /* 上下文失效时丢弃 */ }
  }
  function shortUrl(u) {
    if (!u) return '';
    if (u.indexOf('chrome-extension://') === 0) return 'ext:' + u.split('/').pop().split('?')[0];
    const m = String(u).match(/\/([^\/?#]+)(?:[?#].*)?$/);
    return m ? m[1].slice(0, 40) : String(u).slice(0, 40);
  }
  function initDiag() {
    if (!window.PerformanceObserver) return;
    let supported = [];
    try { supported = PerformanceObserver.supportedEntryTypes || []; } catch (e) { supported = []; }
    try {
      if (supported.indexOf('long-animation-frame') !== -1) {
        // 长动画帧：带脚本归因，能区分“扩展的 content.js”和“Gemini 自己的脚本”
        new PerformanceObserver((list) => {
          for (const en of list.getEntries()) {
            lastBusyAt = Date.now();
            const tAbs = Math.round(performance.timeOrigin + en.startTime);
            recentLoaf.push({ t: tAbs, d: en.duration });
            if (recentLoaf.length > 300) recentLoaf.shift();
            let top = null;
            for (const sc of en.scripts || []) if (!top || sc.duration > top.duration) top = sc;
            const lay = en.styleAndLayoutStart ? Math.max(0, en.startTime + en.duration - en.styleAndLayoutStart) : 0;
            diag('loaf', en.duration, {
              b: Math.round(en.blockingDuration || 0), lay: Math.round(lay),
              sc: top ? shortUrl(top.sourceURL) : '', inv: top ? String(top.invoker || top.sourceFunctionName || '').slice(0, 30) : '',
              sd: top ? Math.round(top.duration) : 0
            }, tAbs);
          }
        }).observe({ type: 'long-animation-frame', buffered: false });
      } else {
        new PerformanceObserver((list) => {
          for (const en of list.getEntries()) diag('lt', en.duration, null, Math.round(performance.timeOrigin + en.startTime));
        }).observe({ type: 'longtask', buffered: false });
      }
      if (supported.indexOf('event') !== -1) {
        // 输入响应：滚轮/按键等事件从发生到处理完超过 16ms 的记录下来，直接反映“滚轮卡不卡”
        new PerformanceObserver((list) => {
          for (const en of list.getEntries()) {
            if (!/^(wheel|scroll|keydown|pointerdown|pointerup|input|click)$/.test(en.name)) continue;
            diag('ev', en.duration, { n: en.name, dl: Math.round(en.processingStart - en.startTime) },
              Math.round(performance.timeOrigin + en.startTime));
          }
        }).observe({ type: 'event', buffered: false, durationThreshold: 16 });
      }
    } catch (e) { /* 浏览器不支持时静默 */ }
    document.addEventListener('visibilitychange', () => diag('vis', undefined, { h: document.hidden ? 1 : 0 }));
    window.addEventListener('pagehide', flushDiag);
  }
  /* Gemini 收尾动作探测：流式期间每 250ms 看一次“停止键”是否还在，消失即记录时间点 */
  const STOP_BTN_SEL = 'button[aria-label*="停止"], button[aria-label*="Stop"], button[aria-label*="stop"], button[data-test-id*="stop"]';
  function watchStopButton() {
    let had = !!document.querySelector(STOP_BTN_SEL);
    const t0 = Date.now();
    const iv = setInterval(() => {
      const has = !!document.querySelector(STOP_BTN_SEL);
      if (has !== had) { had = has; diag('ui', undefined, { stop: has ? 1 : 0 }); }
      if (Date.now() - t0 > 6000 || (!isStreamingNow() && Date.now() - t0 > 2500)) clearInterval(iv);
    }, 250);
  }

  /* ---------- 流式输出期间关闭模糊层 ---------- */
  // 模糊层会随内容逐帧变化反复采样重绘，是长对话掉帧的 GPU 大户；
  // AI 回答期间给 <html> 加 lsg-streaming，整页 backdrop-filter 临时失效（含本扩展面板）。
  // 恢复时机不能写死 1.2s：长回答停字后 Gemini 还要做 Markdown/代码高亮/操作按钮挂载，
  // 此时重新启用整页毛玻璃会和它的收尾渲染叠加成新的长帧。改为轮询等待主线程与滚动都空闲，
  // 并设硬上限避免玻璃质感长时间不恢复。
  let streamTimer = 0;
  let blurPollTimer = 0;
  const BLUR_MIN_AFTER_MUT = 1200; // 最后一次内容变化后至少等待（原固定值）
  const IDLE_MS = 400;             // 连续 400ms 无长动画帧、无滚动，才算主线程空闲
  const HARD_CAP = 8000;           // 距基准时刻最多 8s 必须恢复，避免玻璃质感长时间缺席
  /* 空闲判定：流式收尾与分屏关闭后的毛玻璃恢复共用 */
  function calmState(since, minWait) {
    const now = Date.now();
    if (now - since >= HARD_CAP) return 'cap';
    if (now - since >= minWait && now - lastBusyAt >= IDLE_MS && now - lastScrollAt >= IDLE_MS) return 'calm';
    return '';
  }
  function markStreaming() {
    if (!noBlur) return;
    const root = document.documentElement;
    if (!root.classList.contains('lsg-streaming')) {
      root.classList.add('lsg-streaming');
      streamStartedAt = Date.now();
      diag('sOn');
      watchStopButton();
    }
    clearTimeout(streamTimer);
    clearTimeout(blurPollTimer);
    streamTimer = setTimeout(waitBlurCalm, BLUR_MIN_AFTER_MUT);
  }
  function waitBlurCalm() {
    clearTimeout(blurPollTimer);
    const tick = () => {
      const why = calmState(lastMutationAt, BLUR_MIN_AFTER_MUT);
      if (why) restoreBlur(why); else blurPollTimer = setTimeout(tick, 250);
    };
    tick();
  }
  function restoreBlur(why) {
    clearTimeout(streamTimer);
    clearTimeout(blurPollTimer);
    const root = document.documentElement;
    if (!root.classList.contains('lsg-streaming')) return;
    const t0 = performance.now();
    root.classList.remove('lsg-streaming');
    diag('sOff', performance.now() - t0, {
      len: Math.round((Date.now() - streamStartedAt) / 1000),
      wait: Math.round(Date.now() - lastMutationAt), // 距最后一次内容变化的实际恢复延迟
      why
    });
  }

  /* ---------- 文件链接分屏预览：探针 + 分屏期间关闭模糊层 ----------
   * 点击回答里引用的文件后，Gemini 会在页内拉开预览分屏，会话区宽度骤减并触发大面积重排。
   * 探针（只记域名/扩展名/尺寸/耗时，不记文件名与内容）：
   *  - flk：点击了文件类链接（域名、扩展名、是否在回答内）
   *  - net：点击后 10s 内耗时 ≥50ms 或 ≥50KB 的网络请求
   *  - split / splitOff：会话区宽度骤减/恢复（分屏开/关），含与最近一次点击的间隔
   *  - splitSum：分屏打开后 3s 内的长帧数量与总耗时
   *  - splitBlurOff：分屏关闭后毛玻璃恢复的实际延迟与原因
   * 缓解：分屏期间给 <html> 打 lsg-split，整页 backdrop-filter 临时失效（同流式输出），
   * 分屏关闭后等主线程与滚动空闲再恢复。
   */
  let lastFlkAt = 0;
  let splitOpen = false;
  let splitSince = 0;
  let splitClosedAt = 0;
  let splitBaseW = 0;
  let splitPollTimer = 0;
  let splitSumTimer = 0;
  let lastResizeAt = 0;
  let splitRO = null;
  const SPLIT_OPEN_RATIO = 0.85;
  const SPLIT_CLOSE_RATIO = 0.92;
  function extOf(pathname) {
    const m = String(pathname || '').match(/\.([a-z0-9]{1,5})$/i);
    return m ? m[1].toLowerCase() : '';
  }
  function initFileLinkProbe() {
    // 捕获阶段：Gemini 可能阻止冒泡
    window.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || t.nodeType !== 1 || t.closest('#lsg-panel')) return;
      const a = t.closest('a[href]');
      if (a) {
        let u = null;
        try { u = new URL(a.getAttribute('href'), location.href); } catch (x) { u = null; }
        if (!u) return;
        const ext = extOf(u.pathname);
        const fileLike = u.hostname !== location.hostname &&
          (ext !== '' || /drive|docs|file|attach|lh3|googleusercontent|storage/i.test(u.hostname));
        if (!fileLike) return;
        lastFlkAt = Date.now();
        diag('flk', undefined, {
          h: shortUrl(u.hostname), x: ext, tg: a.target === '_blank' ? 1 : 0,
          in: a.closest('model-response, .model-response-container, .response-container') ? 1 : 0
        });
        return;
      }
      // 文件“卡片”也可能不是 <a>：只记测试 id，不记文本
      const el = t.closest('[data-test-id*="file" i], [aria-label*="file" i], [data-test-id*="attach" i]');
      if (el) {
        lastFlkAt = Date.now();
        diag('flk', undefined, { h: '', x: '', tg: 0, in: 0, id: String(el.getAttribute('data-test-id') || '').slice(0, 30) });
      }
    }, true);
    try {
      new PerformanceObserver((list) => {
        if (!lastFlkAt || Date.now() - lastFlkAt > 10000) return;
        for (const en of list.getEntries()) {
          const tAbs = Math.round(performance.timeOrigin + en.startTime);
          if (tAbs < lastFlkAt || tAbs > lastFlkAt + 10000) continue;
          if (en.duration < 50 && en.encodedBodySize < 50000) continue;
          let h = '', x = '';
          try { const u = new URL(en.name); h = shortUrl(u.hostname); x = extOf(u.pathname); } catch (z) { /* ignore */ }
          diag('net', en.duration, { h, x, sz: en.encodedBodySize || en.transferSize || 0, it: String(en.initiatorType || '').slice(0, 12) }, tAbs);
        }
      }).observe({ type: 'resource', buffered: false });
    } catch (e) { /* 浏览器不支持时忽略 */ }
  }
  function onSplitWidth(w) {
    if (!w) return;
    if (!splitBaseW) { splitBaseW = w; return; }
    if (!splitOpen) {
      if (w > splitBaseW) { splitBaseW = w; return; }
      if (w >= splitBaseW * SPLIT_OPEN_RATIO) return;
      splitOpen = true;
      splitSince = Date.now();
      clearTimeout(splitPollTimer);
      if (noBlur) document.documentElement.classList.add('lsg-split');
      diag('split', undefined, {
        w0: Math.round(splitBaseW), w1: Math.round(w),
        fl: lastFlkAt ? splitSince - lastFlkAt : -1,          // 距最近一次文件链接点击（-1 = 无点击）
        rs: Date.now() - lastResizeAt < 1000 ? 1 : 0          // 1 = 可能只是用户缩放窗口
      });
      const t0 = splitSince;
      clearTimeout(splitSumTimer);
      splitSumTimer = setTimeout(() => {
        const hit = recentLoaf.filter((x) => x.t >= t0 && x.t <= t0 + 3000);
        diag('splitSum', undefined, {
          n: hit.length, tot: Math.round(hit.reduce((a, x) => a + x.d, 0)),
          max: hit.length ? Math.round(Math.max(...hit.map((x) => x.d))) : 0
        });
      }, 3200);
      return;
    }
    if (w < splitBaseW * SPLIT_CLOSE_RATIO) return;
    splitOpen = false;
    splitClosedAt = Date.now();
    if (w > splitBaseW) splitBaseW = w;
    diag('splitOff', undefined, { w1: Math.round(w), len: Math.round((splitClosedAt - splitSince) / 1000) });
    clearTimeout(splitPollTimer);
    const tick = () => {
      const why = calmState(splitClosedAt, 600);
      if (!why) { splitPollTimer = setTimeout(tick, 250); return; }
      const t0 = performance.now();
      document.documentElement.classList.remove('lsg-split');
      diag('splitBlurOff', performance.now() - t0, { wait: Date.now() - splitClosedAt, why });
    };
    tick();
  }
  function resetSplitProbe() {
    splitOpen = false;
    splitBaseW = 0;
    clearTimeout(splitPollTimer);
    clearTimeout(splitSumTimer);
    document.documentElement.classList.remove('lsg-split');
  }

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
  let detachedItems = [];    // detach 模式下被移除的提问 {el, text}——保证索引不丢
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
  const USER_SEL = 'user-query, .user-query-container, [data-test-id="user-query"]';
  const MODEL_SEL = 'model-response, .model-response-container, .conversation-container > .response-container';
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
  /* 同一批突变里连续记录往往落在同一个文本节点上（流式追加），记住上一次的结果免得反复向上爬 */
  let memoTarget = null;
  let memoRoot = null;
  function msgRootFast(n) {
    if (n === memoTarget) return memoRoot;
    const r = msgRootOf(n);
    memoTarget = n;
    memoRoot = r;
    return r;
  }
  function mutationRelevant(muts) {
    let rel = false;
    for (const m of muts) {
      if (m.type === 'characterData') {
        const root = msgRootFast(m.target);
        if (root) { dirtyMsgEls.add(root); rel = true; }
        continue;
      }
      /* 变化发生在某条消息内部（流式期间 Gemini 会整段替换 Markdown 子树）：
         直接把该消息标脏即可，不再用 querySelector 扫描新增/删除的子树——
         那是一次 O(子树节点数) 的遍历，长回答每秒可达上万节点 */
      const root = msgRootFast(m.target);
      if (root) { dirtyMsgEls.add(root); rel = true; continue; }
      /* 变化发生在消息之外（会话容器层）：只可能是整条消息的增删 */
      let hit = false;
      for (const n of m.addedNodes) {
        if (msgNodeHit(n)) { hit = true; break; }
      }
      if (!hit) {
        for (const n of m.removedNodes) {
          if (msgNodeHit(n)) { hit = true; break; }
        }
      }
      if (hit) rel = true;
    }
    memoTarget = null; // 跨批次 DOM 可能已变，缓存作废
    return rel;
  }

  function cleanClone(el) {
    const c = el.cloneNode(true);
    c.querySelectorAll(
      'button, [role="button"], [class*="footer"], [class*="feedback"], [class*="actions"], [class*="chip"]'
    ).forEach((n) => n.remove());
    return c;
  }
  /* 文本提取：innerText 的无重排替代品。
     innerText 依赖布局信息，长对话里每次提取都会强制同步重排（流式期间尤其明显）；
     这里直接遍历文本节点，并在块级元素边界补换行，保持段落结构。
     跳过 KaTeX 隐藏的 MathML 副本、aria-hidden 与 script/style。 */
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'PRE', 'BLOCKQUOTE', 'TR', 'TABLE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER'
  ]);
  function fastText(root, limit) {
    let out = '';
    const walk = (node) => {
      if (out.length >= limit) return;
      const t = node.nodeType;
      if (t === 3) { out += node.nodeValue; return; }
      if (t !== 1) return;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
      if (tag === 'BR') { out += '\n'; return; }
      if (node.namespaceURI && node.namespaceURI.indexOf('MathML') !== -1) return;
      if (node.ariaHidden === 'true') return;
      const block = BLOCK_TAGS.has(tag);
      if (block && out && out.charCodeAt(out.length - 1) !== 10) out += '\n';
      for (let c = node.firstChild; c && out.length < limit; c = c.nextSibling) walk(c);
      if (block && out && out.charCodeAt(out.length - 1) !== 10) out += '\n';
    };
    walk(root);
    return out.replace(/\n{3,}/g, '\n\n').trim();
  }
  function timedText(root) {
    const t0 = performance.now();
    const out = fastText(root, MAX_MSG_LEN);
    const dt = performance.now() - t0;
    if (dt > 4) diag('text', dt, { ch: out.length }); // 单条提取超过 4ms 才记
    return out;
  }
  function textOf(el, preferSel) {
    // 定点提取：直接读文本容器，不再克隆整条消息的大 DOM（KaTeX 场景一个回复可达数万节点）
    if (preferSel) {
      try {
        const inner = el.querySelector(preferSel);
        if (inner) return timedText(inner);
      } catch (e) { /* fallthrough */ }
    }
    // 兜底：小范围克隆后清洗（沿用旧逻辑）
    const c = cleanClone(el);
    const inner = preferSel ? c.querySelector(preferSel) : null;
    return timedText(inner || c).slice(0, MAX_MSG_LEN);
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
    const t0 = performance.now();
    const n = restoreAllInner();
    diag('restore', performance.now() - t0, { n });
  }
  function restoreAllInner() {
    messageEls().forEach((el) => {
      if (el.__lsgTrimmed) {
        el.style.display = '';
        el.__lsgTrimmed = false;
      }
    });
    const n = detached.length;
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
    detachedItems = []; // 节点已回到 DOM，索引改由 items 提供
    lastTrimCount = -1; // 已还原，允许后续重新裁剪
    updateTrimBadge();
    return n;
  }

  function applyTrim() {
    const t0 = performance.now();
    const info = applyTrimInner();
    if (info) diag('trim', performance.now() - t0, info);
  }
  function applyTrimInner() {
    if (!trimEnabled) { lastTrimCount = Number.MAX_SAFE_INTEGER; updateTrimBadge(); return null; } // 置哨兵，避免 700ms 巡检空跑
    if (Date.now() < trimPausedUntil) { updateTrimBadge(); return null; }
    // 流式输出中：等停稳再裁剪——边生成边改布局会造成额外抖动
    if (Date.now() - lastMutationAt < 1500) { scheduleTrim(); updateTrimBadge(); return null; }
    const n = userEls().length + modelEls().length; // 廉价计数，先不做全量排序
    if (n === lastTrimCount) { updateTrimBadge(); return null; } // 消息数没变就跳过重裁
    lastTrimCount = n;
    if (n <= keepLast) { updateTrimBadge(); return null; }
    // detach 模式依赖快照兜底，自动保存关闭时降级为隐藏，避免数据丢失
    const mode = trimMode === 'detach' && autoCapture ? 'detach' : 'hide';
    // 先存后裁：移除前先同步落一次库，保证即将被移除的节点已进入快照
    // （文本有缓存，这次提取基本只走内存，代价很小）
    if (mode === 'detach') doSave(false);
    const els = messageEls(); // 只在真正要裁剪时才做全量排序
    const old = els.slice(0, els.length - keepLast);
    let did = false;
    for (const el of old) {
      if (el.__lsgTrimmed) continue;
      el.__lsgTrimmed = true;
      did = true;
      if (mode === 'detach' && el.parentNode) {
        detached.push({ el, parent: el.parentNode, next: el.nextSibling });
        // 被移除的提问先记进索引，detach 后右侧列表不丢条目
        if (el.matches(USER_SEL)) {
          const t = userText(el);
          if (t) detachedItems.push({ el, text: t });
        }
        try { el.parentNode.removeChild(el); } catch (e) { /* 忽略 */ }
      } else {
        el.style.display = 'none';
      }
    }
    if (did) { topRestored = false; updateTrimBadge(); return { n: old.length, m: mode }; }
    return null;
  }

  let badgeKey = '';
  function updateTrimBadge() {
    const badge = $('lsg-trim');
    if (!badge) return;
    // 700ms 巡检会反复调用：状态没变就不碰 DOM，避免无意义的样式/布局失效
    const key = lastTrimCount + '|' + detached.length + '|' + trimEnabled + '|' + trimMode + '|' + keepLast;
    if (key === badgeKey) return;
    badgeKey = key;
    const n = trimmedCount();
    if (n > 0) {
      badge.style.display = '';
      badge.textContent = '⚡ 已裁剪 ' + n + ' 条旧消息 · 完整内容见阅读页';
    } else {
      badge.style.display = 'none';
    }
  }

  /* ---------- 滚动状态 ---------- */
  let lastScrollAt = 0;    // 最近一次滚动时间：滚动中不做快照提取等重活
  let topRestored = false; // 顶部还原只做一次，避免停在顶部时每个滚动事件都重算
  /* 滚回顶部 → 暂时还原旧消息供查看 */
  function onScrollerScroll() {
    const sc = lastScroller;
    if (!sc) return;
    lastScrollAt = Date.now();
    if (sc.scrollTop < 80) {
      trimPausedUntil = Date.now() + 15000;
      if (!topRestored) { topRestored = true; restoreAll(); }
    } else if (sc.scrollTop > 240) {
      topRestored = false;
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
      // 分屏探针：观察会话容器宽度，骤减 = 预览分屏打开
      resetSplitProbe();
      if (window.ResizeObserver) {
        if (!splitRO) splitRO = new ResizeObserver((entries) => { for (const en of entries) onSplitWidth(en.contentRect.width); });
        splitRO.disconnect();
        splitRO.observe(sc);
      }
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
    const t0 = performance.now();
    let messages = extractAll();
    const tExtract = performance.now() - t0;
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
    let chars = 0;
    for (const m of messages) chars += (m.text || '').length;
    diag('save', performance.now() - t0, { n: messages.length, ch: chars, ex: Math.round(tExtract) });
  }

  function scheduleSave(manual) {
    clearTimeout(saveTimer);
    // 流式输出期间（1.5s 内持续有 DOM 变化）防抖拉长到 3.5s，停稳后恢复 900ms；
    // 长流式期间的增量由 start() 里的 10s 兜底存档保证
    const streaming = Date.now() - lastMutationAt < 1500;
    saveTimer = setTimeout(() => {
      if (manual) { doSave(true); return; }
      runSaveWhenCalm();
    }, streaming ? 3500 : 900);
  }
  /* 自动存档避开用户正在滚动的时刻：流式期间主线程本就繁忙，滚动中再遍历 DOM 提取文本会直接掉帧；
     等滚动停稳 400ms 后再挪到浏览器空闲帧执行 */
  function runSaveWhenCalm() {
    if (isUserTyping()) { saveTimer = setTimeout(runSaveWhenCalm, 500); return; }
    if (Date.now() - lastScrollAt < 400) { saveTimer = setTimeout(runSaveWhenCalm, 600); return; }
    if (!window.requestIdleCallback) { doSave(false); return; }
    window.requestIdleCallback(() => {
      if (Date.now() - lastScrollAt < 400) runSaveWhenCalm();
      else doSave(false);
    }, { timeout: 2000 });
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
      lastResizeAt = Date.now();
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
        jumpToItem(searchMatches[matchPos]);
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

  /* 索引数据源：DOM 中的提问 + detach 掉的提问（移除模式下条目不丢，点击时先还原再跳转） */
  function indexItems() {
    return detachedItems.length ? detachedItems.concat(items) : items;
  }
  function jumpToItem(x) {
    if (!x || !x.el) return;
    if (x.el.isConnected) { jumpTo(x.el); return; }
    trimPausedUntil = Date.now() + 15000; // 还原期间不再裁剪
    restoreAll();
    rebuildSoon(); // 重新建立索引（含刚还原的旧消息）
    setTimeout(() => jumpTo(x.el), 150);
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
      detachedItems.forEach((x) => all.push({ el: x.el, role: 'user', text: x.text }));
      all.filter((x) => x.text && x.text.toLowerCase().includes(f)).forEach((x) => {
        searchMatches.push(x);
        list.appendChild(
          makeRow('你/AI', x.role === 'user' ? '你' : 'AI', x.text.slice(0, 140), () => jumpToItem(x), x.text)
        );
      });
      $('lsg-count').textContent = searchMatches.length + ' 处';
    } else {
      const listItems = indexItems();
      listItems.forEach((x, i) => {
        list.appendChild(
          makeRow(i, String(i + 1).padStart(2, '0'), x.text.slice(0, 140), () => jumpToItem(x), x.text)
        );
      });
      $('lsg-count').textContent = listItems.length + ' 条';
    }
    $('lsg-panel').style.display = (indexItems().length || searchMatches.length) ? 'flex' : 'none';
  }

  /* 节点序号：detach 模式下消息总数可能不变（裁一条、来一条），仅靠数量判断会漏掉新消息 */
  let nodeSeq = 0;
  const nodeId = new WeakMap();
  function idOf(el) {
    let id = nodeId.get(el);
    if (!id) { id = ++nodeSeq; nodeId.set(el, id); }
    return id;
  }
  function rebuildItems() {
    const t0 = performance.now();
    ensurePanel();
    const us = userEls();
    const ms = modelEls();
    const sig = us.length + '|' + ms.length + '|' +
      (us.length ? idOf(us[us.length - 1]) : 0) + '|' + (ms.length ? idOf(ms[ms.length - 1]) : 0);
    if (sig === lastSig) return;
    lastSig = sig;
    markNearRendered(us, ms);
    ensureScroller(); // 仅消息数变化时重找滚动容器，避免打字后反复 getComputedStyle
    items = us.map((el) => ({ el, text: userText(el) })).filter((x) => x.text);
    const searching = $('lsg-search') && $('lsg-search').value.trim();
    if (!searching) renderList('');
    applyTrim();
    const dt = performance.now() - t0;
    if (dt > 2) diag('idx', dt, { u: us.length, m: ms.length });
  }

  function rebuildSoon() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuildItems, 250);
  }

  /* 视口跳过渲染的例外：最近 4 轮（8 条）始终保持渲染。
     流式期间用户上下滚动最频繁的就是底部这一段，不让它们在滚动过程中再做“首次渲染” */
  const NEAR_COUNT = 4;
  function markNearRendered(us, ms) {
    for (let i = 0; i < us.length; i++) us[i].classList.toggle('lsg-near', i >= us.length - NEAR_COUNT);
    for (let i = 0; i < ms.length; i++) ms[i].classList.toggle('lsg-near', i >= ms.length - NEAR_COUNT);
  }

  /* ---------- 启动 ---------- */
  function start() {
    ensurePanel();
    loadPos(); // 恢复上次保存的面板位置
    initDiag();
    initFileLinkProbe();
    initInputProbe();
    typingIdleHook = () => { rebuildSoon(); scheduleSave(false); };
    diag('env', undefined, {
      p: location.pathname.slice(0, 80), ua: String(navigator.userAgent).slice(-60),
      hc: navigator.hardwareConcurrency || 0, dm: navigator.deviceMemory || 0,
      cv: cvEnabled ? 1 : 0, nb: noBlur ? 1 : 0, kp: keepLast, m: trimMode, tr: trimEnabled ? 1 : 0,
      ver: (function () { try { return chrome.runtime.getManifest().version; } catch (e) { return ''; } })(),
      nodes: document.getElementsByTagName('*').length
    });
    // 每 60s 记一次规模与输入聚合：DOM 节点数 / 消息数 / 按键分桶 / observer 全量开销
    setInterval(() => {
      diag('stat', undefined, {
        nodes: document.getElementsByTagName('*').length,
        u: userEls().length, m: modelEls().length, dt: detached.length, hid: document.hidden ? 1 : 0,
        ce: document.querySelectorAll('[contenteditable]').length,
        mb: mutBatches, mn: mutRecords, mt: Math.round(mutTimeMs),
        kt: keyTotal, kc: keyComp, cs: compStart, ce2: compEnd,
        rp: keyRepeat, ic: keyIsComp, k2: key229,
        it: inputTypeHist.slice(), cd: Math.round(compDurMs), cx: Math.round(compMaxMs),
        hc: keyHist.c.slice(), hn: keyHist.n.slice(), kr: [keyRegion.c, keyRegion.p, keyRegion.o]
      });
      mutBatches = 0; mutRecords = 0; mutTimeMs = 0;
      keyTotal = 0; keyComp = 0; compStart = 0; compEnd = 0;
      keyRepeat = 0; keyIsComp = 0; key229 = 0;
      inputTypeHist[0] = inputTypeHist[1] = inputTypeHist[2] = inputTypeHist[3] = inputTypeHist[4] = 0;
      compDurMs = 0; compMaxMs = 0;
      keyHist.c = [0, 0, 0, 0, 0]; keyHist.n = [0, 0, 0, 0, 0];
      keyRegion.c = 0; keyRegion.p = 0; keyRegion.o = 0;
    }, 60000);
    // 先建 observer（先挂 body 兜底），ensureScroller 首次运行时再收窄到会话容器
    msgObserver = new MutationObserver((muts) => {
      const t0 = performance.now();
      const rel = mutationRelevant(muts);
      const dt = performance.now() - t0;
      mutBatches++; mutRecords += muts.length; mutTimeMs += dt;
      if (dt > 2 || muts.length > 300) diag('mut', dt, { n: muts.length, r: rel ? 1 : 0 });
      if (!rel) return; // 无关变化：完全不调度
      lastMutationAt = Date.now();
      markStreaming(); // 流式期间整页关闭模糊层（可关闭）
      dirtySinceSave = true;
      // 用户正在输入框打字时，索引重建/存档一律延后到停键，避免和 Gemini 编辑器抢主线程
      if (isUserTyping()) { typingWorkDeferred = true; return; }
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
      // 切换会话后，被移除的旧节点若父容器已不在页面里就丢弃引用，避免索引里残留上一段对话的条目
      if (detached.length) {
        if (detached.some((d) => d.parent && d.parent.isConnected)) restoreAll();
        else { detached = []; detachedItems = []; lastTrimCount = -1; updateTrimBadge(); }
      }
      rebuildSoon();
      if (!hadId && chatIdFromUrl()) scheduleSave(true); // 冲flush暂存消息
    }, 700);

    // 流式兜底存档：每 10s 落一次增量，长回答期间页面崩溃也不丢已生成内容（用户正在滚动时跳过本轮）
    setInterval(() => {
      if (dirtySinceSave && Date.now() - lastScrollAt >= 400 && !isUserTyping()) doSave(false);
    }, 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
