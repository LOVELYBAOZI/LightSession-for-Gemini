/* LightSession for Gemini — 后台：快照合并入库 + 打开阅读页 */
'use strict';
importScripts('db.js');

const NEW_CHAT = /^(新聊天|new chat|untitled)/i;

function firstUserPrompt(chat) {
  const m = (chat.messages || []).find((x) => x.role === 'user');
  return m ? (m.text || '未命名对话').slice(0, 60) : '未命名对话';
}

/* 按角色+序号合并新旧消息：同一位置保留更完整（更长）的文本，实现"随滚动累积补全" */
function mergeMessages(prev, next) {
  const map = new Map();
  const put = (m) => {
    const k = m.role + ':' + m.index;
    const old = map.get(k);
    if (!old || (m.text || '').length > (old.text || '').length) map.set(k, m);
  };
  (prev || []).forEach(put);
  (next || []).forEach(put);
  return [...map.values()].sort(
    (a, b) => a.index - b.index || (a.role === 'user' ? -1 : 1)
  );
}

function goodTitle(prevTitle, nextTitle, chat) {
  const t = (nextTitle || '').trim();
  if (t && !NEW_CHAT.test(t)) return t;
  const p = (prevTitle || '').trim();
  if (p && !NEW_CHAT.test(p)) return p;
  return firstUserPrompt(chat);
}

async function handleSave(chat) {
  if (!chat || !chat.id || !chat.messages || !chat.messages.length) return;
  const prev = await LSG_DB.getChat(chat.id);
  const merged = {
    id: chat.id,
    title: goodTitle(prev && prev.title, chat.title, chat),
    url: chat.url || (prev && prev.url) || '',
    updatedAt: Date.now(),
    createdAt: (prev && prev.createdAt) || Date.now(),
    messages: mergeMessages(prev && prev.messages, chat.messages)
  };
  await LSG_DB.putChat(merged);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'LSG_SAVE' && msg.chat) {
    handleSave(msg.chat)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // 异步
  }
  if (msg && msg.type === 'LSG_OPEN_READER') {
    const chatId = (msg.chatId || '').trim();
    const url =
      chrome.runtime.getURL('reader.html') +
      (chatId ? '?chat=' + encodeURIComponent(chatId) : '');
    chrome.tabs.create({ url });
    sendResponse({ ok: true });
    return;
  }
  if (msg && msg.type === 'LSG_PING') {
    sendResponse({ ok: true });
    return;
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'open-reader') {
    chrome.tabs.create({ url: chrome.runtime.getURL('reader.html') });
  }
});
