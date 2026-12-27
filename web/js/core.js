// Shared by all views: talking to the hub, live events, small helpers. No framework and no build step.
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- access: #token=… in the address (once) -> localStorage
let token = '';
{
  const m = location.hash.match(/token=([^&]+)/);
  try {
    if (m) { localStorage.setItem('agenthub.token', m[1]); history.replaceState(null, '', location.pathname); }
    token = localStorage.getItem('agenthub.token') || '';
  } catch { token = m ? m[1] : ''; }
  if (!token) token = prompt('AgentHub token（见 ~/AgentHub-data/config.json）') || '';
}
export const pref = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(`agenthub.${k}`)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(`agenthub.${k}`, JSON.stringify(v)); } catch {} } };

export async function api(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  if (r.status === 401) { try { localStorage.removeItem('agenthub.token'); } catch {} throw new Error('token 无效，请重新打开启动时显示的地址'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
/** A workbench method, see src/workbench/index.ts. */
export async function rpc(m, p = {}) { const j = await api('/api/rpc', { m, p }); if (!j.ok) throw new Error(j.error); return j.r; }

// ---- live events
const listeners = new Map();
export const on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); };
export const emit = (ev, d) => { for (const fn of listeners.get(ev) ?? []) { try { fn(d); } catch (e) { console.error(e); } } };
export function connect() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  for (const ev of ['item', 'delta', 'status', 'thread', 'turnDone', 'threadGone', 'attention', 'wb', 'wbnotify']) es.addEventListener(ev, (e) => emit(ev, JSON.parse(e.data)));
  let lost = false;
  es.onopen = () => { $('#offline').hidden = true; if (lost) emit('reconnected'); lost = false; };
  es.onerror = () => { lost = true; $('#offline').hidden = false; if (es.readyState === 2) { es.close(); setTimeout(connect, 3000); } };
}

// ---- what every view knows
export const S = { agents: [], threads: [], master: '', gateway: null, home: { projects: [], runs: [], gates: [], agents: [], more: [] } };
export async function loadState() { const s = await api('/api/state'); S.agents = s.agents; S.threads = s.threads; S.master = s.master; S.gateway = s.gateway; emit('state'); }
export async function loadHome() { S.home = await rpc('home'); emit('home'); }
export const label = (id) => id === 'hub' ? 'AgentHub' : S.agents.find((a) => a.id === id)?.label ?? S.home.more.find((a) => a.id === id)?.label ?? id;
export const thread = (a, id) => S.threads.find((t) => t.agent === a && t.id === id);
export const titleOf = (t) => (t?.alias || t?.title || t?.id || '').replace(/^🖥\s*/, '').replace(/^AgentHub · /, '') || '新对话';
export const folderAgents = () => S.home.agents.filter((a) => a.folder);

// ---- navigation between views: go('code', { id })
export const nav = { go: () => {} };

// ---- small pieces of UI
export const avatar = (id, size = '') => `<span class="av ${size}" data-a="${esc(id)}">${esc((label(id) || '?').replace(/[^A-Za-z一-龥]/g, '').slice(0, size === 's' ? 1 : 2) || '?')}</span>`;
export const time = (ts) => new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function ago(ts) {
  if (!ts) return ''; const s = (Date.now() - ts) / 1000;
  if (s < 60) return '刚刚'; if (s < 3600) return `${Math.floor(s / 60)} 分钟前`; if (s < 86400) return `${Math.floor(s / 3600)} 小时前`; if (s < 7 * 86400) return `${Math.floor(s / 86400)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
export const num = (n) => (n >= 1e8 ? `${(n / 1e8).toFixed(1)}亿` : n >= 1e4 ? `${(n / 1e4).toFixed(n >= 1e6 ? 0 : 1)}万` : String(n));
export function toast(text, bad = false) {
  const el = document.createElement('div'); el.className = `toast${bad ? ' bad' : ''}`; el.textContent = text; $('#toasts').append(el);
  setTimeout(() => el.remove(), bad ? 9000 : 4500); el.onclick = () => el.remove();
}
/** Run an action of a button: disabled while it runs, errors shown. */
export async function act(btn, fn, done) {
  if (btn) btn.disabled = true;
  try { const r = await fn(); if (done) toast(typeof done === 'function' ? done(r) : done); return r; } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}
/** A dialog: `body` is HTML with form fields; resolves with their values, or undefined when it was closed. */
export function ask({ title, body = '', ok = '确定', danger = false, ready }) {
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog"><h3>${esc(title)}</h3>${body}<div class="row end"><button type="button" class="cancel">取消</button><button value="yes" class="${danger ? 'danger' : 'primary'}">${esc(ok)}</button></div></form>`;
  $('.cancel', d).onclick = () => d.close('no'); // not a submit button, or Enter in a field would press it
  d.showModal(); ready?.(d); $('input,textarea,select', d)?.focus();
  return new Promise((r) => { d.onclose = () => { const f = new FormData($('form', d)); r(d.returnValue === 'yes' ? Object.fromEntries([...f.keys()].map((k) => [k, f.getAll(k).length > 1 ? f.getAll(k) : f.get(k)])) : undefined); d.returnValue = ''; }; });
}
/** Click handling for a whole view: elements with data-do="name" call handlers.name(element, event). */
export function clicks(root, handlers) {
  root.addEventListener('click', (e) => { const el = e.target.closest('[data-do]'); if (!el || !root.contains(el) || el.disabled) return; const fn = handlers[el.dataset.do]; if (fn) fn(el, e); });
}
export const agentOptions = (list, sel) => list.map((a) => `<option value="${esc(a.id)}"${a.id === sel ? ' selected' : ''}>${esc(a.label)}</option>`).join('');

// ---- Markdown, the part agents use. Everything is escaped first; only our own tags come out.
const inline = (s) => {
  const code = [];
  s = esc(s).replace(/`([^`]+)`/g, (_, c) => { code.push(c); return `\u0000${code.length - 1}\u0000`; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(（])\*([^*\s][^*]*)\*(?=$|[\s,.;:!?)，。；：！？）])/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
    .replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer noopener">$2</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${code[i]}</code>`);
};
export function md(text) {
  const out = []; const lines = String(text ?? '').split('\n'); let list = '';
  const end = () => { if (list) { out.push(`</${list}>`); list = ''; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; let m;
    if ((m = l.match(/^\s*```(\S*)/))) { end(); const b = []; while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) b.push(lines[i]); out.push(`<pre class="codeblock"><code>${esc(b.join('\n'))}</code></pre>`); continue; }
    if ((m = l.match(/^(#{1,4})\s+(.*)/))) { end(); out.push(`<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      end(); const cells = (x) => x.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      out.push(`<div class="tablewrap"><table><tr>${cells(l).map((c) => `<th>${c}</th>`).join('')}</tr>`); i++;
      while (/^\s*\|.*\|\s*$/.test(lines[i + 1] ?? '')) out.push(`<tr>${cells(lines[++i]).map((c) => `<td>${c}</td>`).join('')}</tr>`);
      out.push('</table></div>'); continue;
    }
    if ((m = l.match(/^\s*(?:[-*•]|(\d+)[.)])\s+(.*)/))) { const k = m[1] ? 'ol' : 'ul'; if (list !== k) { end(); out.push(k === 'ol' ? `<ol start="${m[1]}">` : '<ul>'); list = k; } out.push(`<li>${inline(m[2])}</li>`); continue; }
    if (!l.trim()) { if (!/^\s*(?:[-*•]|\d+[.)])\s+/.test(lines[i + 1] ?? '')) end(); continue; }
    end(); if (/^(-{3,}|\*{3,})$/.test(l.trim())) { out.push('<hr>'); continue; }
    out.push(`<p>${inline(l)}</p>`);
  }
  end(); return out.join('');
}
