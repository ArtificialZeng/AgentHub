// Conversations of all agents: a list on the left, up to four of them open side by side.
import { $, $$, act, agentOptions, ago, api, avatar, clicks, esc, folderAgents, label, loadState, md, on, pref, rpc, S, thread, time, titleOf, toast } from './core.js';

const BADGE = { phone: '📱', web: '🌐', app: '🖥', api: '⚙', agent: '🤖' };
let root, filter = '', openSubs = new Set(), panes = [], options = {};
const key = (t) => `${t.agent}:${t.id}`;

export default {
  id: 'chat', label: '对话', icon: '💬',
  mount(el) {
    root = el;
    el.innerHTML = `<aside class="side"><div class="side-head"><input type="search" id="q" placeholder="搜索所有对话" autocomplete="off"><button class="primary" data-do="new">新对话</button></div><div class="chips" id="agentChips"></div><div class="list" id="threads"></div></aside><div class="panes" id="panes"></div>`;
    clicks(el, {
      new: () => open(null),
      filter: (b) => { filter = filter === b.dataset.a ? '' : b.dataset.a; list(); },
      open: (b, e) => { if (e.target.closest('[data-do="subs"]')) return; open({ agent: b.dataset.a, thread: b.dataset.t }, e.metaKey || e.ctrlKey || e.shiftKey); },
      subs: (b) => { openSubs.has(b.dataset.k) ? openSubs.delete(b.dataset.k) : openSubs.add(b.dataset.k); list(); },
      close: (b) => { const p = paneOf(b); p.el.remove(); panes = panes.filter((x) => x !== p); if (!panes.length) open(null); save(); list(); },
      stop: (b) => { const p = paneOf(b); act(b, () => rpc('agent.stop', { agent: p.agent, thread: p.thread }), '已发出停止请求'); },
      pick: (b) => { b.classList.toggle('on'); },
      copy: (b) => navigator.clipboard.writeText(b.closest('.msg')._text ?? '').then(() => toast('已复制')),
    });
    let t; $('#q', el).addEventListener('input', () => { clearTimeout(t); t = setTimeout(search, 250); });
    on('state', list); on('item', onItem); on('delta', onDelta); on('status', () => { list(); panes.forEach(head); });
    let r; on('thread', () => { clearTimeout(r); r = setTimeout(() => loadState().catch(() => {}), 1200); });
    on('threadGone', () => loadState().catch(() => {})); on('reconnected', () => { loadState().catch(() => {}); panes.forEach(load); });
    api('/api/options').then((o) => { options = o; panes.forEach(models); }).catch(() => {});
    for (const p of pref.get('panes', [])) if (thread(p.agent, p.thread)) open(p, true);
    if (!panes.length) { const t0 = S.threads.filter((x) => !x.parent && x.agent !== 'hub').sort((a, b) => b.updatedAt - a.updatedAt)[0]; open(t0 ? { agent: t0.agent, thread: t0.id } : null); }
    list();
  },
  show(p) { if (p?.agent) open(p); },
};

const paneOf = (el) => panes.find((p) => p.el.contains(el));
const save = () => pref.set('panes', panes.filter((p) => p.thread).map((p) => ({ agent: p.agent, thread: p.thread })));

function list() {
  if (!root || $('#q', root).value.trim()) return;
  const used = new Set(S.threads.map((t) => t.agent));
  $('#agentChips', root).innerHTML = S.agents.filter((a) => used.has(a.id) || a.status !== 'disabled').map((a) => `<button class="chip${filter === a.id ? ' on' : ''}" data-do="filter" data-a="${esc(a.id)}" title="${esc(a.detail || a.status)}"><i class="dot ${a.status}"></i>${esc(a.label)}</button>`).join('');
  const subs = new Map(); for (const t of S.threads) if (t.parent) { const k = `${t.agent}:${t.parent}`; subs.set(k, [...(subs.get(k) ?? []), t]); }
  const top = S.threads.filter((t) => (!t.parent || !thread(t.agent, t.parent)) && (!filter || t.agent === filter)).sort((a, b) => (b.pinned || 0) - (a.pinned || 0) || b.updatedAt - a.updatedAt).slice(0, 300);
  const shown = new Set(panes.map((p) => `${p.agent}:${p.thread}`));
  const row = (t, d = 0) => {
    const kids = subs.get(key(t)) ?? [];
    return `<div class="item${shown.has(key(t)) ? ' on' : ''}" style="padding-left:${12 + d * 18}px" data-do="open" data-a="${esc(t.agent)}" data-t="${esc(t.id)}" title="按住 ⌘/Ctrl 点击：并排打开">${avatar(t.agent)}<div class="grow"><div class="l1"><b>${t.pinned ? '📌 ' : ''}${esc(titleOf(t))}</b><time>${ago(t.updatedAt)}</time></div><div class="l2">${t.status === 'running' ? '<i class="dot running"></i>' : ''}${esc(t.sub || label(t.agent))}${t.cwd ? ` · ${esc(t.cwd.split('/').pop())}` : ''}${kids.length ? ` · <a data-do="subs" data-k="${esc(key(t))}">${kids.length} 个子对话</a>` : ''}</div></div></div>${openSubs.has(key(t)) && d < 6 ? kids.map((k) => row(k, d + 1)).join('') : ''}`;
  };
  $('#threads', root).innerHTML = top.map((t) => row(t)).join('') || '<div class="empty">还没有对话</div>';
}
async function search() {
  const q = $('#q', root).value.trim(); if (!q) return list();
  const byTitle = S.threads.filter((t) => titleOf(t).toLowerCase().includes(q.toLowerCase())).slice(0, 20);
  const hits = await api(`/api/search?q=${encodeURIComponent(q.replace(/["*]/g, ' '))}`).catch(() => []);
  $('#threads', root).innerHTML = [...byTitle.map((t) => ({ agent: t.agent, threadId: t.id, ts: t.updatedAt, text: '' })), ...hits].map((h) => `<div class="item" data-do="open" data-a="${esc(h.agent)}" data-t="${esc(h.threadId)}">${avatar(h.agent)}<div class="grow"><div class="l1"><b>${esc(titleOf(thread(h.agent, h.threadId)))}</b><time>${ago(h.ts)}</time></div><div class="l2 two">${esc(h.text.slice(0, 160))}</div></div></div>`).join('') || '<div class="empty">没有结果</div>';
}

/** Show a conversation (null: a new one). `beside`: next to what is open instead of in its place. */
function open(t, beside = false) {
  if (t) { const have = panes.find((p) => p.agent === t.agent && p.thread === t.thread); if (have) { have.el.scrollIntoView({ inline: 'nearest' }); $('textarea', have.el)?.focus(); return; } }
  const el = document.createElement('section'); el.className = 'pane';
  const p = { el, agent: t?.agent, thread: t?.thread, live: new Map() };
  if (beside && panes.length < 4 || !panes.length) { $('#panes', root).append(el); panes.push(p); }
  else { const i = Math.max(0, panes.findIndex((x) => x.el.contains(document.activeElement))); panes[i].el.replaceWith(el); panes[i] = p; }
  if (t) {
    el.innerHTML = `<header></header><div class="msgs"></div><form class="composer"><textarea rows="2" placeholder="${t.agent === 'hub' ? '@codex @claude 可以同时发给几个 agent，不写 @ 就发给主 agent' : `发给 ${esc(label(t.agent))}…  Enter 发送，Shift+Enter 换行`}"></textarea><div class="row"><select class="model" title="模型" hidden></select><select class="effort" title="思考强度" hidden></select><span class="grow"></span><button type="submit" class="primary">发送</button></div></form>`;
    head(p); models(p); load(p);
  } else {
    el.innerHTML = `<header><b class="grow">新对话</b>${panes.length > 1 ? '<button class="icon" data-do="close" title="关闭">✕</button>' : ''}</header><div class="msgs newchat"><p class="muted">发给谁？可以选多个，每个 agent 各开一个对话。</p><div class="chips big">${S.agents.filter((a) => a.status !== 'disabled').map((a) => `<button type="button" class="chip" data-do="pick" data-a="${esc(a.id)}">${avatar(a.id, 's')}${esc(a.label)}</button>`).join('')}</div>
      <label>在哪里工作 <select class="where"><option value="">不指定（只聊天）</option>${S.home.projects.map((x) => `<option value="m:${esc(x.id)}">${esc(x.name)} · 项目目录</option><option value="w:${esc(x.id)}">${esc(x.name)} · 新建独立工作区</option>`).join('')}</select></label></div><form class="composer"><textarea rows="4" placeholder="要做什么？"></textarea><div class="row"><span class="grow"></span><button type="submit" class="primary">开始</button></div></form>`;
  }
  const ta = $('textarea', el);
  $('form', el).addEventListener('submit', (e) => { e.preventDefault(); t ? send(p, ta) : start(p, ta); });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $('form', el).requestSubmit(); } });
  save(); list(); if (t) ta.focus({ preventScroll: true });
}
function head(p) {
  if (!p.agent) return; const t = thread(p.agent, p.thread);
  $('header', p.el).innerHTML = `${avatar(p.agent)}<div class="grow"><b>${esc(titleOf(t))}</b><small>${esc(label(p.agent))}${t?.cwd ? ` · ${esc(t.cwd)}` : ''}</small></div>${t?.status === 'running' ? '<i class="dot running"></i><button data-do="stop" title="停止这一轮">停止</button>' : ''}<button class="icon" data-do="close" title="关闭">✕</button>`;
}
function models(p) {
  const o = options[p.agent]; const m = $('.model', p.el), f = $('.effort', p.el); if (!m || !o) return;
  const fill = (el, list, name) => { el.hidden = !list?.length; el.innerHTML = `<option value="">${name}：默认</option>${(list ?? []).map((x) => { const v = typeof x === 'string' ? x : x.id; return `<option value="${esc(v)}">${esc(typeof x === 'string' ? x : x.label ?? x.id)}</option>`; }).join('')}`; };
  fill(m, o.models, '模型'); const eff = () => fill(f, o.models?.find((x) => x.id === m.value)?.efforts ?? o.efforts, '思考'); eff(); m.onchange = eff;
}
async function load(p) {
  if (!p.thread) return; const box = $('.msgs', p.el);
  let items; try { items = await api(`/api/items?agent=${encodeURIComponent(p.agent)}&thread=${encodeURIComponent(p.thread)}&limit=300`); } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  box.innerHTML = items.length ? '' : '<div class="empty">暂无消息</div>'; p.live.clear(); p.seen = new Set();
  for (const it of items) add(p, it); box.scrollTop = box.scrollHeight;
}
function add(p, it) {
  if (it.id) { if (p.seen?.has(it.id)) return; p.seen?.add(it.id); }
  const box = $('.msgs', p.el); $('.empty', box)?.remove();
  if (it.role === 'agent' || it.role === 'reasoning') for (const [k, el] of p.live) if (el.dataset.role === it.role) { el.remove(); p.live.delete(k); }
  let el; const first = (it.text || '').split('\n').find((x) => x.trim()) || '';
  if (it.role === 'reasoning' || it.role === 'tool') { el = document.createElement('details'); el.className = `msg ${it.role}`; el.innerHTML = `<summary>${it.role === 'tool' ? '' : '思考 · '}${esc(first.slice(0, 110))}</summary><pre>${esc(it.text)}</pre>`; }
  else { el = document.createElement('div'); el.className = `msg ${it.role}`; el.innerHTML = `<div class="body">${it.role === 'agent' ? md(it.text) : esc(it.text)}</div><div class="meta">${BADGE[it.origin] ?? ''} ${time(it.ts)} <a data-do="copy">复制</a></div>`; }
  el._text = it.text; const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120; box.append(el); if (near) box.scrollTop = box.scrollHeight;
}
const onItem = (it) => { for (const p of panes) if (p.agent === it.agent && p.thread === it.threadId) add(p, it); };
function onDelta(d) {
  for (const p of panes) {
    if (p.agent !== d.agent || p.thread !== d.threadId) continue;
    let el = p.live.get(d.key); const box = $('.msgs', p.el);
    if (!el) { el = document.createElement('div'); el.className = `msg live ${d.role}`; el.dataset.role = d.role; el._raw = ''; p.live.set(d.key, el); box.append(el); }
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    el._raw = d.append ? el._raw + d.text : d.text; el.textContent = el._raw; if (near) box.scrollTop = box.scrollHeight;
  }
}
async function send(p, ta) {
  const text = ta.value.trim(); if (!text) return; ta.value = '';
  try {
    const r = (await api('/api/send', { text, ...(p.agent === 'hub' ? {} : { agent: p.agent, threadId: p.thread }), model: $('.model', p.el).value || undefined, effort: $('.effort', p.el).value || undefined })).results?.[0];
    if (r?.error) throw new Error(r.error);
    if (r?.queued) toast('它正忙，这一轮结束后会自动送达');
  } catch (e) { toast(e.message, true); if (!ta.value) ta.value = text; }
}
async function start(p, ta) {
  const text = ta.value.trim(); const who = $$('.chip.on', p.el).map((b) => b.dataset.a); const [kind, project] = $('.where', p.el).value.split(':');
  if (!text) return; if (!who.length) return toast('先选一个 agent', true);
  const btn = $('button[type=submit]', p.el); btn.disabled = true;
  const got = await Promise.all(who.map(async (agent) => {
    try {
      let r;
      if (kind === 'w') r = await rpc('worktree.create', { project, title: text.split('\n')[0].slice(0, 40), agent, prompt: text });
      else if (kind === 'm') { const w = (await rpc('worktrees', { project }))[0].worktrees[0]; const x = await rpc('worktree.send', { id: w.id, agent, text }); r = { thread: x.threadId }; }
      else { const x = (await api('/api/send', { text, agent, newThread: true })).results[0]; r = { thread: x.threadId, error: x.error }; }
      if (r.error) throw new Error(r.error);
      return { agent, thread: r.thread };
    } catch (e) { toast(`${label(agent)}：${e.message}`, true); }
  }));
  btn.disabled = false; const ok = got.filter(Boolean); if (!ok.length) return;
  await loadState(); ta.focus(); ok.forEach((t, i) => open(t, i > 0));
}
