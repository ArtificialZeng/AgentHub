import { $, $$, clicks, connect, esc, label, loadHome, loadState, nav, on, pref, S, toast } from './core.js';
import chat from './chat.js';
import tasks from './tasks.js';
import code from './code.js';
import term from './term.js';
import auto from './auto.js';
import usage from './usage.js';
import settings from './settings.js';

const views = [chat, tasks, code, term, auto, usage, settings]; const mounted = new Set(); let cur;
nav.go = (id, p) => {
  const v = views.find((x) => x.id === id) ?? chat; const el = $(`#v-${v.id}`);
  if (cur && cur !== v) { $(`#v-${cur.id}`).hidden = true; cur.hide?.(); }
  cur = v; el.hidden = false; if (!mounted.has(v.id)) { mounted.add(v.id); v.mount(el); }
  Promise.resolve(v.show?.(p)).catch((e) => toast(e.message, true)); pref.set('view', v.id);
  $$('#rail button').forEach((b) => b.classList.toggle('on', b.dataset.v === v.id));
};
$('#rail').innerHTML = `<div class="logo">AgentHub</div>${views.map((v) => `<button data-do="go" data-v="${v.id}"><span>${v.icon}</span>${v.label}<em hidden></em></button>`).join('')}<span class="grow"></span><a href="pair.html"><span>📱</span>手机配对</a>`;
$('#views').innerHTML = views.map((v) => `<div class="view" id="v-${v.id}" hidden></div>`).join('');
clicks($('#rail'), { go: (b) => nav.go(b.dataset.v) });

const badge = () => { const n = S.home.gates.length + S.home.runs.filter((r) => r.state === 'review').length; const e = $('#rail [data-v=tasks] em'); e.hidden = !n; e.textContent = n; document.title = n ? `(${n}) AgentHub` : 'AgentHub'; };
on('home', badge); let t; on('wb', (x) => { if (['runs', 'gates', 'projects', 'agents', 'automations'].includes(x)) { clearTimeout(t); t = setTimeout(() => loadHome().catch(() => {}), 250); } });
on('reconnected', () => loadHome().catch(() => {}));
on('wbnotify', (n) => toast(n.text)); on('attention', (a) => { if (a.kind !== 'done') toast(`${label(a.agent)} 在等你：${String(a.text).slice(0, 160)}`); });
Promise.all([loadState(), loadHome()]).then(() => { nav.go(pref.get('view', 'chat')); connect(); }).catch((e) => { $('#views').innerHTML = `<div class="empty">无法连接 AgentHub：${esc(e.message)}</div>`; });
