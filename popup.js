/* LightSession for Gemini — 弹窗 */
'use strict';
const $ = (id) => document.getElementById(id);
let chats = [];

/* 设置加载 */
chrome.storage.local.get(
  {
    autoCapture: true, trimEnabled: true, keepLast: 60, trimMode: 'detach',
    hideBall: false, cvEnabled: true, noBlur: true
  },
  (r) => {
    $('auto').checked = !!r.autoCapture;
    $('trim').checked = !!r.trimEnabled;
    $('keep').value = String(Number(r.keepLast) || 60);
    $('mode').value = r.trimMode === 'hide' ? 'hide' : 'detach';
    $('hide-ball').checked = !!r.hideBall;
    $('cv').checked = r.cvEnabled !== false;
    $('noblur').checked = r.noBlur !== false;
  }
);
$('auto').addEventListener('change', () => chrome.storage.local.set({ autoCapture: $('auto').checked }));
$('hide-ball').addEventListener('change', () => chrome.storage.local.set({ hideBall: $('hide-ball').checked })); // 页面脚本监听 onChanged 即时生效
$('trim').addEventListener('change', () => chrome.storage.local.set({ trimEnabled: $('trim').checked }));
$('keep').addEventListener('change', () => chrome.storage.local.set({ keepLast: Number($('keep').value) || 60 }));
$('mode').addEventListener('change', () => chrome.storage.local.set({ trimMode: $('mode').value }));
$('cv').addEventListener('change', () => chrome.storage.local.set({ cvEnabled: $('cv').checked }));
$('noblur').addEventListener('change', () => chrome.storage.local.set({ noBlur: $('noblur').checked }));

$('open-reader').addEventListener('click', () =>
  chrome.tabs.create({ url: chrome.runtime.getURL('reader.html') })
);

/* 全局搜索 */
$('q').addEventListener('input', () => renderLists($('q').value.trim().toLowerCase()));

function fmt(ts) {
  return new Date(ts).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

function snippet(c, fl) {
  for (const m of c.messages || []) {
    const i = (m.text || '').toLowerCase().indexOf(fl);
    if (i !== -1) return m.text.slice(Math.max(0, i - 30), i + 60);
  }
  return '';
}

function matchChat(c, fl) {
  if ((c.title || '').toLowerCase().includes(fl)) return true;
  return (c.messages || []).some((m) => (m.text || '').toLowerCase().includes(fl));
}

function rowFor(c, fl) {
  const row = document.createElement('div');
  row.className = 'item';
  const t = document.createElement('div');
  t.className = 'title';
  t.textContent = c.title || '未命名对话';
  const s = document.createElement('div');
  s.className = 'sub';
  s.textContent = fl ? snippet(c, fl) : `${(c.messages || []).length} 条消息 · ${fmt(c.updatedAt)}`;
  row.append(t, s);
  row.addEventListener('click', () =>
    chrome.tabs.create({
      url: chrome.runtime.getURL('reader.html') + '?chat=' + encodeURIComponent(c.id)
    })
  );
  return row;
}

function renderLists(fl) {
  $('results').innerHTML = '';
  $('recent').innerHTML = '';
  if (fl) {
    $('recent-label').style.display = 'none';
    const list = chats.filter((c) => matchChat(c, fl)).slice(0, 8);
    if (!list.length) {
      const d = document.createElement('div');
      d.className = 'empty';
      d.textContent = '没有匹配的对话';
      $('results').appendChild(d);
    }
    list.forEach((c) => $('results').appendChild(rowFor(c, fl)));
  } else {
    $('recent-label').style.display = '';
    if (!chats.length) {
      const d = document.createElement('div');
      d.className = 'empty';
      d.textContent = '还没有保存的对话。去 gemini.google.com 聊几句，快照会自动保存。';
      $('recent').appendChild(d);
    }
    chats.slice(0, 6).forEach((c) => $('recent').appendChild(rowFor(c, '')));
  }
}

(async () => {
  chats = await LSG_DB.getAllChats();
  renderLists('');
})();
