// Work on a schedule.
import { $, act, agentOptions, ago, ask, avatar, clicks, esc, folderAgents, label, nav, on, rpc, S, time } from './core.js';

let root, items = [];
const W = ['日', '一', '二', '三', '四', '五', '六'];
export function words(cron) {
  const [m, h, d, mo, w] = cron.split(/\s+/); const at = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && d === '*' && mo === '*') { if (w === '*') return `每天 ${at}`; if (w === '1-5') return `工作日 ${at}`; if (/^\d(,\d)*$/.test(w)) return `每周${w.split(',').map((x) => W[x % 7]).join('、')} ${at}`; }
  if (/^\d+$/.test(m) && h === '*' && d === '*' && mo === '*' && w === '*') return `每小时的第 ${m} 分钟`;
  return cron;
}
export default {
  id: 'auto', label: '自动化', icon: '⏰',
  mount(el) {
    root = el; el.innerHTML = '<div class="main"><div class="page" id="auto"></div></div>';
    clicks(el, {
      new: () => edit({}), edit: (b) => edit(items.find((x) => x.id === b.dataset.id)),
      run: (b) => act(b, () => rpc('automation.run', { id: b.dataset.id }), '已经开始').then(load),
      del: async (b) => { if (await ask({ title: '删除这个自动化？', ok: '删除', danger: true })) act(b, () => rpc('automation.remove', { id: b.dataset.id })).then(load); },
      on: (b) => act(b, () => rpc('automation.save', { id: b.dataset.id, on: b.dataset.on !== '1' })).then(load),
      open: (b) => (b.dataset.run ? nav.go('tasks', { id: b.dataset.run }) : nav.go('chat', { agent: b.dataset.a, thread: b.dataset.t })),
    });
    on('wb', (t) => { if (t === 'automations' && !root.hidden) load(); });
  },
  show: () => load(),
};
async function load() {
  items = await rpc('automations');
  $('#auto', root).innerHTML = `<div class="row"><h2 class="grow">自动化</h2><button class="primary" data-do="new">新建</button></div><p class="muted">到点自动把一句话交给 agent：关联项目时在新的独立工作区里做，不关联时就是一条消息。只在这台电脑开机、AgentHub 运行时触发。</p>${items.map((a) => `<div class="card"><div class="row">${avatar(a.agent)}<div class="grow"><b>${esc(a.title)}</b><small>${esc(words(a.cron))} · ${esc(label(a.agent))}${a.project ? ` · ${esc(S.home.projects.find((p) => p.id === a.project)?.name ?? '')}` : ''}${a.on && a.next ? ` · 下次 ${time(a.next)}` : ' · 已停用'}</small></div><button data-do="on" data-id="${esc(a.id)}" data-on="${a.on ? 1 : 0}">${a.on ? '停用' : '启用'}</button><button data-do="run" data-id="${esc(a.id)}">现在运行</button><button data-do="edit" data-id="${esc(a.id)}">修改</button><button data-do="del" data-id="${esc(a.id)}">删除</button></div><p>${esc(a.prompt)}</p>${a.runs.length ? `<div class="row wrap muted">${a.runs.slice(0, 6).map((r) => `<a ${r.run || r.thread ? `data-do="open" data-run="${esc(r.run ?? '')}" data-a="${esc(a.agent)}" data-t="${esc(r.thread ?? '')}"` : ''} title="${esc(r.x ?? '')}">${{ ok: '✓', error: '✗', missed: '⏭ 错过' }[r.st]} ${ago(r.at)}</a>`).join('')}</div>` : ''}</div>`).join('') || '<div class="empty">还没有自动化</div>'}`;
}
async function edit(a) {
  const r = await ask({ title: a.id ? '修改自动化' : '新建自动化', ok: '保存', body: `<label>名字<input name="title" value="${esc(a.title ?? '')}"></label><label>到时候说什么<textarea name="prompt" rows="5" required>${esc(a.prompt ?? '')}</textarea></label><div class="row"><label class="grow">项目<select name="project"><option value="">不关联（只发消息）</option>${S.home.projects.map((p) => `<option value="${esc(p.id)}"${p.id === a.project ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label><label class="grow">交给<select name="agent">${agentOptions(S.home.agents, a.agent ?? S.master)}</select></label></div><label>时间（分 时 日 月 周，这台电脑的时区）<input name="cron" required value="${esc(a.cron ?? '0 9 * * 1-5')}" list="crons"></label><datalist id="crons"><option value="0 9 * * *">每天 9:00</option><option value="0 9 * * 1-5">工作日 9:00</option><option value="0 10 * * 1">每周一 10:00</option><option value="0 * * * *">每小时</option></datalist><label class="check"><input type="checkbox" name="reuse" value="1"${a.reuse ? ' checked' : ''}> 一直用同一个对话（不关联项目时）</label>` });
  if (r) act(null, () => rpc('automation.save', { id: a.id, title: r.title, prompt: r.prompt, project: r.project, agent: r.agent, cron: r.cron, reuse: !!r.reuse }), '已保存').then(load);
}
