/* LightSession for Gemini — 全文阅读页 */
'use strict';
const $ = (id) => document.getElementById(id);
let chats = [];
let current = null;
let findTimer = 0;

/* ---------- 工具 ---------- */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* 轻量 Markdown：代码块 / 行内代码 / 加粗 / 标题；其余按换行渲染 */
function mdLite(s) {
  let h = esc(s);
  const pres = [];
  h = h.replace(/```[^\n]*\n?([\s\S]*?)```/g, (m, code) => {
    pres.push('<pre><code>' + code.replace(/\n+$/, '') + '</code></pre>');
    return '\u0000PRE' + (pres.length - 1) + '\u0000';
  });
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/^\s*#{1,4}\s+(.*)$/gm, '<h3>$1</h3>');
  h = h.replace(/\n/g, '<br>');
  h = h.replace(/\u0000PRE(\d+)\u0000/g, (m, i) => '<br>' + pres[+i] + '<br>');
  return h;
}

function fmt(ts) {
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

function sortedMsgs(chat) {
  return (chat.messages || []).slice().sort(
    (a, b) => a.index - b.index || (a.role === 'user' ? -1 : 1)
  );
}

/* ---------- 查找高亮 ---------- */
function clearMarks() {
  $('messages').querySelectorAll('mark').forEach((m) => {
    const p = m.parentNode;
    m.replaceWith(document.createTextNode(m.textContent));
    if (p) p.normalize();
  });
}

function applyFind(q) {
  clearMarks();
  q = (q || '').trim();
  if (!q) { $('find-count').textContent = ''; return; }
  const root = $('messages');
  const ql = q.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(ql)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);
  let n = 0;
  for (const node of targets) {
    const text = node.nodeValue;
    const lower = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let i = 0;
    let pos;
    while ((pos = lower.indexOf(ql, i)) !== -1) {
      if (pos > i) frag.appendChild(document.createTextNode(text.slice(i, pos)));
      const mark = document.createElement('mark');
      mark.textContent = text.slice(pos, pos + q.length);
      frag.appendChild(mark);
      n++;
      i = pos + q.length;
    }
    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
    node.parentNode.replaceChild(frag, node);
  }
  $('find-count').textContent = n ? n + ' 处' : '无结果';
  const first = root.querySelector('mark');
  if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------- 渲染 ---------- */
function renderIndex() {
  const list = $('idx-list');
  list.innerHTML = '';
  const rows = [...$('messages').querySelectorAll('.msg.user')];
  rows.forEach((row, i) => {
    const item = document.createElement('div');
    item.className = 'idx-item';
    const num = document.createElement('span');
    num.textContent = String(i + 1).padStart(2, '0');
    const t = document.createElement('span');
    t.className = 't';
    const bubble = row.querySelector('.bubble');
    t.textContent = bubble ? bubble.textContent.slice(0, 90) : '';
    item.append(num, t);
    item.addEventListener('click', () => {
      row.scrollIntoView({ behavior: 'smooth', block: 'start' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1200);
    });
    list.appendChild(item);
  });
  $('idx-count').textContent = rows.length + ' 问';
}

function openChat(chat, q) {
  current = chat;
  $('chat-title').textContent = chat.title || '未命名对话';
  const link = $('open-in-gemini');
  if (chat.url) { link.href = chat.url; link.style.display = ''; }
  else { link.style.display = 'none'; }

  const box = $('messages');
  box.innerHTML = '';
  let userN = 0;
  const msgs = sortedMsgs(chat);
  if (!msgs.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = '这个快照是空的。';
    box.appendChild(d);
  }
  for (const m of msgs) {
    const row = document.createElement('div');
    if (m.role === 'user') {
      userN++;
      row.className = 'msg user';
      row.innerHTML =
        '<div class="who">你 · #' + String(userN).padStart(2, '0') + '</div>' +
        '<div class="bubble">' + mdLite(m.text) + '</div>';
    } else {
      row.className = 'msg model';
      row.innerHTML =
        '<div class="who gemini">✦ Gemini</div>' +
        '<div class="answer">' + mdLite(m.text) + '</div>';
    }
    box.appendChild(row);
  }
  renderIndex();
  $('find-count').textContent = '';
  box.scrollTop = 0;
  if (q) applyFind(q);
}

/* ---------- 左侧对话列表 ---------- */
function matchChat(c, fl) {
  if ((c.title || '').toLowerCase().includes(fl)) return true;
  return (c.messages || []).some((m) => (m.text || '').toLowerCase().includes(fl));
}

function firstSnippet(c, fl) {
  for (const m of c.messages || []) {
    const i = (m.text || '').toLowerCase().indexOf(fl);
    if (i !== -1) return m.text.slice(Math.max(0, i - 24), i + 50);
  }
  return '';
}

function renderChatList(fl) {
  const list = $('chat-list');
  list.innerHTML = '';
  const shown = fl ? chats.filter((c) => matchChat(c, fl)) : chats;
  if (!shown.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = fl
      ? '没有匹配的对话'
      : '还没有保存的对话。去 gemini.google.com 聊几句，快照会自动保存到这里。';
    list.appendChild(d);
  }
  for (const c of shown.slice(0, 120)) {
    const row = document.createElement('div');
    row.className = 'chat-row' + (current && current.id === c.id ? ' active' : '');
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = c.title || '未命名对话';
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.title = '删除此快照';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('删除快照「' + (c.title || '未命名对话') + '」？（不影响 Gemini 云端历史）')) return;
      await LSG_DB.deleteChat(c.id);
      chats = await LSG_DB.getAllChats();
      if (current && current.id === c.id) {
        current = null;
        $('messages').innerHTML = '';
        $('chat-title').textContent = '选择一个对话';
        $('idx-list').innerHTML = '';
        $('idx-count').textContent = '0 问';
        $('open-in-gemini').style.display = 'none';
      }
      renderChatList(fl);
    });
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = fl
      ? firstSnippet(c, fl)
      : (c.messages || []).length + ' 条消息 · ' + fmt(c.updatedAt);
    row.append(t, del, sub);
    row.addEventListener('click', () => {
      openChat(c, fl || '');
      [...list.children].forEach((r) => r.classList.remove('active'));
      row.classList.add('active');
    });
    list.appendChild(row);
  }
  $('stat').textContent =
    '共 ' + chats.length + ' 个对话' + (fl ? ' · 匹配 ' + shown.length : '');
}

/* ---------- 导出 ---------- */
$('export-btn').addEventListener('click', () => {
  if (!current) return;
  const lines = [
    '# ' + (current.title || '未命名对话'),
    '',
    '- 来源：' + (current.url || 'gemini.google.com'),
    '- 导出时间：' + new Date().toLocaleString('zh-CN'),
    ''
  ];
  let n = 0;
  for (const m of sortedMsgs(current)) {
    if (m.role === 'user') {
      n++;
      lines.push('## 🧑 你 #' + String(n).padStart(2, '0'), '', m.text, '');
    } else {
      lines.push('### ✦ Gemini', '', m.text, '');
    }
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download =
    (current.title || 'gemini-chat').replace(/[\\/:*?"<>|]/g, '_').slice(0, 50) + '.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
});

/* ---------- 事件 ---------- */
$('global-search').addEventListener('input', () =>
  renderChatList($('global-search').value.trim().toLowerCase())
);

$('find-input').addEventListener('input', () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => applyFind($('find-input').value), 200);
});
$('find-input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const marks = [...$('messages').querySelectorAll('mark')];
  if (!marks.length) return;
  let i = marks.findIndex((m) => m.classList.contains('cur'));
  if (i === -1) {
    i = 0;
  } else {
    marks[i].classList.remove('cur');
    i = (i + 1) % marks.length;
  }
  marks[i].classList.add('cur');
  marks[i].scrollIntoView({ behavior: 'smooth', block: 'center' });
});

/* ---------- 启动 ---------- */
(async () => {
  chats = await LSG_DB.getAllChats();
  renderChatList('');
  const params = new URLSearchParams(location.search);
  const q = params.get('q') || '';
  const chatId = params.get('chat');
  if (q) $('find-input').value = q;
  let target = null;
  if (chatId) target = chats.find((c) => c.id === chatId) || (await LSG_DB.getChat(chatId));
  if (target) openChat(target, q);
  else if (chats.length) openChat(chats[0], q);
})();
