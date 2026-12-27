// AgentHub web UI — vanilla JS, live via Server-Sent Events.
(() => {
  const ORIGIN_BADGE = { phone: '📱', web: '🌐', app: '🖥', api: '⚙', agent: '🤖' };
  const STATE_TEXT = { idle: '空闲', running: '运行中', error: '出错', starting: '启动中', disabled: '已停用' };

  // ---- token: #token=… in the URL (once) -> localStorage ----
  let token = '';
  try {
    const m = location.hash.match(/token=([^&]+)/);
    if (m) { localStorage.setItem('agenthub.token', m[1]); history.replaceState(null, '', location.pathname); }
    token = localStorage.getItem('agenthub.token') || '';
  } catch { const m = location.hash.match(/token=([^&]+)/); token = m ? m[1] : ''; }
  if (!token) token = prompt('AgentHub token（见 ~/AgentHub-data/config.json）') || '';

  const api = async (path, opts = {}) => {
    const r = await fetch(path, { ...opts, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.headers || {}) } });
    if (r.status === 401) { try { localStorage.removeItem('agenthub.token'); } catch {} throw new Error('token 无效'); }
    return r.json();
  };

  const state = { agents: [], threads: [], current: {}, master: '', cols: new Map(), lastId: 0 };
  const $ = (s, el = document) => el.querySelector(s);

  // ---- columns ----
  function buildColumns() {
    const root = $('#columns'); root.innerHTML = '';
    for (const a of state.agents) {
      const el = $('#colTpl').content.firstElementChild.cloneNode(true);
      el.dataset.agent = a.id;
      $('.name', el).textContent = a.label + (a.id === state.master ? ' ★' : '');
      $('.via', el).textContent = `读：${a.read} · 写：${a.write}`;
      $('.via', el).title = $('.via', el).textContent;
      const col = { el, agent: a.id, threadId: state.current[a.id] || null, armedNew: false, live: new Map() };
      state.cols.set(a.id, col);
      $('.threads', el).addEventListener('change', async (e) => {
        col.threadId = e.target.value || null;
        if (col.threadId) await api('/api/current', { method: 'POST', body: JSON.stringify({ agent: a.id, threadId: col.threadId }) }).catch(() => {});
        loadThread(col);
      });
      $('.new', el).addEventListener('click', () => { col.armedNew = !col.armedNew; $('.new', el).classList.toggle('armed', col.armedNew); });
      const form = $('.col-form', el), ta = $('textarea', form);
      const submit = async () => {
        const text = ta.value.trim(); if (!text) return;
        ta.value = '';
        const r = await api('/api/send', { method: 'POST', body: JSON.stringify({ text, agent: a.id, threadId: col.armedNew ? undefined : col.threadId, newThread: col.armedNew }) }).catch((e) => ({ error: e.message }));
        col.armedNew = false; $('.new', el).classList.remove('armed');
        showDispatch(r);
        const res = r.results?.[0];
        if (res?.threadId && res.threadId !== col.threadId) { col.threadId = res.threadId; await refreshState(); loadThread(col); }
      };
      form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });
      root.appendChild(el);
    }
  }

  function renderStatus(agentId, status, detail) {
    const col = state.cols.get(agentId); if (!col) return;
    const dot = $('.dot', col.el); dot.className = `dot ${status}`;
    $('.state', col.el).textContent = STATE_TEXT[status] || status;
    $('.state', col.el).title = detail || '';
  }

  function renderThreads() {
    for (const col of state.cols.values()) {
      const sel = $('.threads', col.el);
      const ts = state.threads.filter((t) => t.agent === col.agent);
      if (!col.threadId && ts.length) col.threadId = (ts.find((t) => t.owner === 'hub') || ts[0]).id;
      const opts = ts.map((t) => `<option value="${esc(t.id)}">${t.owner === 'hub' ? '◆' : '◇'} ${esc((t.title || t.id).slice(0, 60))}</option>`);
      if (col.threadId && !ts.some((t) => t.id === col.threadId)) opts.unshift(`<option value="${esc(col.threadId)}">${esc(col.threadId)}</option>`);
      if (!opts.length) opts.push('<option value="">（还没有线程，发一条消息就会创建）</option>');
      sel.innerHTML = opts.join('');
      if (col.threadId) sel.value = col.threadId;
    }
  }

  async function loadThread(col) {
    const box = $('.msgs', col.el); box.innerHTML = ''; col.live.clear();
    if (!col.threadId) { box.innerHTML = '<div class="empty">在下面输入消息，开始一个由 Hub 托管的线程</div>'; return; }
    const items = await api(`/api/items?agent=${col.agent}&thread=${encodeURIComponent(col.threadId)}&limit=300`).catch(() => []);
    if (!items.length) box.innerHTML = '<div class="empty">暂无消息</div>';
    for (const it of items) appendItem(col, it, false);
    box.scrollTop = box.scrollHeight;
  }

  function appendItem(col, it, scroll = true) {
    const box = $('.msgs', col.el);
    $('.empty', box)?.remove();
    if (it.role === 'agent' || it.role === 'reasoning') {
      for (const [k, el] of col.live) if (el.dataset.role === it.role) { el.remove(); col.live.delete(k); }
    }
    let el;
    if (it.role === 'reasoning') {
      el = document.createElement('details'); el.className = 'msg reasoning';
      const s = document.createElement('summary'); s.textContent = firstLine(it.text); el.appendChild(s);
      el.appendChild(document.createTextNode(it.text));
    } else {
      el = document.createElement('div'); el.className = `msg ${it.role}${it.final ? ' final' : ''}`;
      const meta = document.createElement('span'); meta.className = 'meta';
      meta.textContent = `${it.origin ? (ORIGIN_BADGE[it.origin] || '') + ' ' : ''}${time(it.ts)}`;
      el.appendChild(meta); el.appendChild(document.createTextNode(it.text));
    }
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.appendChild(el);
    if (scroll && near) box.scrollTop = box.scrollHeight;
  }

  function onDelta(d) {
    const col = state.cols.get(d.agent); if (!col || col.threadId !== d.threadId) return;
    let el = col.live.get(d.key);
    if (!el) {
      el = document.createElement('div'); el.className = `msg ${d.role === 'reasoning' ? 'system' : 'agent'} live`; el.dataset.role = d.role;
      col.live.set(d.key, el); $('.msgs', col.el).appendChild(el);
    }
    el.textContent = d.append ? el.textContent + d.text : d.text;
    const box = $('.msgs', col.el); box.scrollTop = box.scrollHeight;
  }

  // ---- global composer ----
  const gi = $('#globalInput');
  const sendGlobal = async () => {
    const text = gi.value.trim(); if (!text) return;
    gi.value = '';
    const r = await api('/api/send', { method: 'POST', body: JSON.stringify({ text }) }).catch((e) => ({ error: e.message }));
    showDispatch(r);
    let changed = false;
    for (const res of r.results || []) {
      const col = state.cols.get(res.agent);
      if (col && res.threadId && res.threadId !== col.threadId) { col.threadId = res.threadId; changed = true; }
    }
    if (changed) { await refreshState(); for (const c of state.cols.values()) loadThread(c); }
  };
  $('#globalForm').addEventListener('submit', (e) => { e.preventDefault(); sendGlobal(); });
  gi.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendGlobal(); } });

  function showDispatch(r) {
    const el = $('#dispatch');
    if (r.error) { el.textContent = `✗ ${r.error}`; return; }
    el.textContent = (r.results || []).map((x) => x.error ? `✗ ${x.agent}: ${x.error}` : `✓ → ${x.agent}`).join('   ');
  }

  // ---- search ----
  let st;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(st);
    const q = e.target.value.trim(); const box = $('#searchResults');
    if (!q) { box.hidden = true; return; }
    st = setTimeout(async () => {
      const hits = await api(`/api/search?q=${encodeURIComponent(q.replace(/["*]/g, ' '))}`).catch(() => []);
      box.hidden = false;
      box.innerHTML = hits.length ? hits.map((h) => `<div class="hit"><b>${esc(h.agent)}</b>${esc(time(h.ts))} · ${esc(h.text.slice(0, 280))}</div>`).join('') : '<div class="hit">没有结果</div>';
    }, 250);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#searchResults').hidden = true; });

  // ---- live events ----
  function connect() {
    const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    es.addEventListener('item', (e) => {
      const it = JSON.parse(e.data);
      const col = state.cols.get(it.agent);
      if (col && col.threadId === it.threadId) appendItem(col, it);
    });
    es.addEventListener('delta', (e) => onDelta(JSON.parse(e.data)));
    es.addEventListener('status', (e) => { const s = JSON.parse(e.data); renderStatus(s.agent, s.status, s.detail); });
    let tt;
    es.addEventListener('thread', () => { clearTimeout(tt); tt = setTimeout(refreshState, 1500); });
    es.onerror = () => { es.close(); setTimeout(connect, 3000); };
  }

  async function refreshState() {
    const s = await api('/api/state');
    state.threads = s.threads; state.master = s.master;
    $('#gateway').textContent = `📱 ${s.gateway.enabled ? s.gateway.detail : '手机入口未启用：' + (s.gateway.detail || '')}`;
    for (const a of s.agents) renderStatus(a.id, a.status, a.detail);
    renderThreads();
    return s;
  }

  // ---- helpers ----
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function time(ts) { const d = new Date(ts); return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  function firstLine(t) { const l = (t || '').split('\n').find((x) => x.trim()) || ''; return l.length > 70 ? l.slice(0, 70) + '…' : l; }

  // ---- boot ----
  (async () => {
    try {
      const s = await api('/api/state');
      state.agents = s.agents; state.current = s.current;
      buildColumns();
      await refreshState();
      for (const c of state.cols.values()) loadThread(c);
      connect();
    } catch (e) {
      document.body.innerHTML = `<p style="padding:24px">无法连接 AgentHub：${esc(e.message)}</p>`;
    }
  })();
})();
