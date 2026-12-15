'use strict';

window.writingMessages = function writingMessages({ get, account, store, panel, collab }) {
  const path = '/api/writing/messages';
  const inbox = get('unread');
  let lastInbox = '';
  let refreshing = false;
  const threads = new Map();
  const drafts = new Map();
  const { errorText } = window.UI;

  async function refresh() {
    if (!account || refreshing || !panel.isConnected || document.hidden) return;
    refreshing = true;
    try {
      for (const [id, thread] of threads) {
        if (!thread.details.isConnected) threads.delete(id);
        else if (collab.open && thread.details.open) await thread.read();
      }
      const { items } = await window.API.get(path);
      const signature = JSON.stringify(items);
      if (lastInbox === signature) return;
      lastInbox = signature;
      inbox.replaceChildren();
      for (const item of items) {
        const button = document.createElement('button');
        button.className = 'btn small ghost';
        button.textContent = item.unread + ' 条未读 · ' + item.sender + ' · ' + (item.title || '未命名草稿');
        button.onclick = async () => {
          await get('review').onclick();
          const thread = threads.get(item.id);
          if (!thread) return;
          thread.details.open = true;
          thread.input.focus();
          thread.input.scrollIntoView({ block: 'nearest' });
        };
        inbox.append(button);
      }
    } catch (error) {
      lastInbox = '';
      inbox.textContent = errorText(error);
    } finally {
      refreshing = false;
    }
  }

  function attach(details, item) {
    const box = document.createElement('section');
    box.className = 'w-thread';
    box.innerHTML = '<strong>版本讨论</strong><div class="w-thread-log" role="log"></div>' +
      '<textarea class="input" rows="2" maxlength="1000" placeholder="回复此版本" aria-label="回复此版本"></textarea>' +
      '<button type="button" class="btn small">发送回复</button><span role="status"></span>';
    details.append(box);
    const log = box.querySelector('[role=log]');
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'input';
    search.placeholder = '搜索已加载的讨论';
    const filter = () => {
      for (const entry of log.children) {
        entry.hidden = !entry.textContent.toLowerCase().includes(search.value.trim().toLowerCase());
      }
    };
    search.oninput = filter;
    log.before(search);
    const input = box.querySelector('textarea');
    const button = box.querySelector('button');
    const status = box.querySelector('[role=status]');
    const id = item.id;
    input.value = drafts.get(id) || '';
    let requestId = '';
    let cursor = 0;
    let reading = false;
    let unread = 0;
    input.oninput = () => {
      drafts.set(id, input.value);
      requestId = '';
    };
    async function read() {
      if (reading || !details.open || !collab.open || document.hidden) return;
      reading = true;
      try {
        const { items } = await window.API.get(path + '?id=' + encodeURIComponent(id) + '&after=' + cursor);
        if (!box.isConnected || !details.open || !collab.open || document.hidden) return;
        const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 24;
        for (const message of items) {
          const label = document.createElement('small');
          label.textContent = (message.sender === account ? '我' : message.sender) + ' · ' + new Date(message.created).toLocaleString();
          const text = document.createElement('p');
          text.textContent = message.content;
          const entry = document.createElement('div');
          entry.append(label, text);
          log.append(entry);
          cursor = message.seq;
          if (!message.seen && message.sender !== account) unread = cursor;
        }
        if (search.value) filter();
        if (atBottom) log.scrollTop = log.scrollHeight;
        if (unread) {
          await window.API.post(path, { id, seen: unread });
          unread = 0;
        }
      } catch (error) { status.textContent = errorText(error); }
      finally { reading = false; }
    }
    button.onclick = async () => {
      if (!input.value.trim() || button.disabled) return;
      if (!requestId) requestId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      button.disabled = input.disabled = true;
      try {
        await window.API.post(path, { id, requestId, content: input.value });
        drafts.delete(id);
        input.value = requestId = '';
        status.textContent = '已发送';
        await read();
      } catch (error) { status.textContent = errorText(error); }
      finally { button.disabled = input.disabled = false; }
    };
    details.addEventListener('toggle', read);
    threads.set(id, { details, input, read });
  }

  if (account) {
    store.timer = setInterval(refresh, 4000);
    refresh();
  }
  return { refresh, attach };
};
