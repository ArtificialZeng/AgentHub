// Tasks: give work to one agent, let several compete, or have a plan made and approve it.
import { $, $$, act, agentOptions, ago, ask, avatar, clicks, esc, folderAgents, label, loadHome, md, nav, on, rpc, S, toast } from './core.js';

const STATE = { pending: '等待', running: '进行中', completed: '完成', failed: '失败', blocked: '被挡住', cancelled: '已取消', planning: '正在拆解', review: '等你确认' };
const KIND = { single: '单个任务', race: '竞赛', plan: '计划' };
const ICON = { pending: '○', running: '◐', completed: '✓', failed: '✗', blocked: '⏸', cancelled: '–', planning: '◐', review: '!' };
export const st = (s) => `<span class="st ${s}"><i>${ICON[s] ?? ''}</i>${STATE[s] ?? s}</span>`;
let root, cur = null, detail = null, draft = { kind: 'single', agents: ['', ''] };

export default {
  id: 'tasks', label: '任务', icon: '📋',
  mount(el) {
    root = el;
    el.innerHTML = `<aside class="side"><div class="side-head"><b class="grow">任务</b><button class="primary" data-do="new">新任务</button></div><div class="list" id="runs"></div></aside><div class="main" id="run"></div>`;
    clicks(el, {
      new: () => { cur = null; detail = null; form(); list(); },
      open: (b) => openRun(b.dataset.id),
      kind: (b) => { keep(); draft.kind = b.dataset.k; form(); },
      agent: (b) => { keep(); const a = b.dataset.a; const i = draft.picked.indexOf(a); if (draft.kind === 'single') draft.picked = [a]; else i < 0 ? draft.picked.push(a) : draft.picked.splice(i, 1); form(); },
      project: () => nav.go('code', { add: true }),
      create: (b) => { keep(); act(b, async () => { const r = await rpc('run.create', { kind: draft.kind, goal: draft.goal, title: draft.title, project: draft.project, base: draft.base, agents: draft.picked }); draft.goal = draft.title = ''; await loadHome(); openRun(r.id); }); },
      answer: async (b) => { const a = b.dataset.x ?? (await ask({ title: '你的回答', body: '<textarea name="t" rows="4" required></textarea>', ok: '发送' }))?.t; if (a) act(b, () => rpc('gate.answer', { id: b.dataset.id, answer: a }), '已回答'); },
      stop: async (b) => { if (await ask({ title: '停止整个任务？', body: '<p>正在工作的 agent 会被中断，已经做的改动保留在工作区里。</p>', ok: '停止', danger: true })) act(b, () => rpc('run.stop', { id: cur })); },
      remove: async (b) => { if (await ask({ title: '从列表里删除这个任务？', body: '<p>只删除记录；工作区、分支和对话都保留。</p>', ok: '删除', danger: true })) act(b, async () => { await rpc('run.remove', { id: cur }); cur = null; detail = null; await loadHome(); form(); }); },
      approve: (b) => act(b, () => rpc('run.approve', { id: cur }), '开始执行'),
      edit: async (b) => { const t = detail.tasks.find((x) => x.id === b.dataset.id); const r = await ask({ title: '修改任务', ok: '保存', body: `<label>标题<input name="title" value="${esc(t.title)}"></label><label>交给<select name="agent">${agentOptions(detail.project ? folderAgents() : S.agents, t.agent)}</select></label><label>说明<textarea name="spec" rows="8">${esc(t.spec)}</textarea></label>` }); if (r) act(b, () => rpc('task.edit', { id: t.id, ...r })); },
      drop: async (b) => { if (await ask({ title: '从计划里去掉这个任务？', ok: '去掉', danger: true })) act(b, () => rpc('task.edit', { id: b.dataset.id, remove: true })); },
      taskstop: (b) => act(b, () => rpc('task.stop', { id: b.dataset.id })),
      retry: async (b) => { const r = await ask({ title: '让它继续', body: '<textarea name="t" rows="4" placeholder="补充说明（可以不填，它会接着没做完的地方继续）"></textarea>', ok: '继续' }); if (r) act(b, () => rpc('task.retry', { id: b.dataset.id, text: r.t }), '已继续'); },
      diff: (b) => nav.go('code', { id: b.dataset.wt }),
      chat: (b) => nav.go('chat', { agent: b.dataset.a, thread: b.dataset.t }),
      take: async (b) => { const race = detail.kind === 'race'; const t = detail.tasks.find((x) => x.id === b.dataset.id); const r = await ask({ title: race ? `采用 ${label(t.agent)} 的版本？` : '合并这个任务的改动？', ok: '合并', body: `<p>它的改动会合并到基线分支。有冲突时不会合并，什么都不变。</p>${race ? '<label class="check"><input type="checkbox" name="clean" value="1" checked> 同时删除其他版本的工作区（没合并的分支会保留）</label>' : ''}` }); if (r) act(b, () => (race ? rpc('run.pick', { task: t.id, clean: !!r.clean }) : rpc('worktree.merge', { id: t.wt })), (x) => (x.already ? `${x.into} 里已经有这些改动` : `已合并到 ${x.into}`)); },
      judge: (b) => act(b, () => rpc('run.judge', { id: cur, agent: $('#judge', root).value }), '评审开始，完成后会通知你'),
    });
    on('home', list); on('wb', (t) => { if (cur && (t === 'runs' || t === 'gates')) refresh(); });
  },
  show(p) { list(); if (p?.id) openRun(p.id); else if (!cur) form(); },
};

function list() {
  if (!root) return; const { gates, runs } = S.home;
  $('#runs', root).innerHTML = gates.map(gate).join('') + (runs.map((r) => {
    const done = r.tasks.filter((t) => t.state === 'completed').length;
    return `<div class="item${r.id === cur ? ' on' : ''}" data-do="open" data-id="${esc(r.id)}"><div class="grow"><div class="l1"><b>${esc(r.title)}</b><time>${ago(r.at)}</time></div><div class="l2">${st(r.state)} ${KIND[r.kind]}${r.projectName ? ` · ${esc(r.projectName)}` : ''}${r.tasks.length > 1 ? ` · ${done}/${r.tasks.length}` : ''}</div></div><div class="stack">${[...new Set(r.tasks.map((t) => t.agent))].slice(0, 4).map((a) => avatar(a, 's')).join('')}</div></div>`;
  }).join('') || '<div class="empty">还没有任务</div>');
}
const gate = (g) => `<div class="gate"><div class="l1">${avatar(g.agent, 's')}<b>${esc(label(g.agent))} 在等你决定</b><time>${ago(g.at)}</time></div>${g.task ? `<small>${esc(g.task)}</small>` : ''}<p>${esc(g.q)}</p><div class="row wrap">${g.options.map((o) => `<button data-do="answer" data-id="${esc(g.id)}" data-x="${esc(o)}">${esc(o)}</button>`).join('')}<button data-do="answer" data-id="${esc(g.id)}">自己写…</button></div></div>`;

function keep() { const f = $('#taskForm', root); if (f) { draft.goal = $('[name=goal]', f).value; draft.title = $('[name=title]', f).value; draft.project = $('[name=project]', f).value; draft.base = $('[name=base]', f).value; } }
function form() {
  const ps = S.home.projects; draft.project ??= ps[0]?.id ?? '';
  const can = draft.project || draft.kind === 'plan' ? folderAgents() : S.home.agents;
  draft.picked = (draft.picked ?? []).filter((a) => can.some((x) => x.id === a)); if (draft.kind === 'single') draft.picked = draft.picked.slice(0, 1);
  if (!draft.picked.length && can.length) draft.picked = draft.kind === 'race' ? can.slice(0, 2).map((a) => a.id) : [(can.find((a) => a.id === S.master) ?? can[0]).id];
  const note = { single: '一个 agent 在独立的工作区里完成，不影响你正在用的目录。', race: '几个 agent 各自在自己的工作区里做同一件事，你比较后采用最好的一份。', plan: '第一个 agent 先把目标拆成几步，你确认（可以修改）后再由选中的 agent 分工并行。' }[draft.kind];
  $('#run', root).innerHTML = `<div class="page" id="taskForm"><h2>新任务</h2><div class="seg">${Object.entries(KIND).map(([k, v]) => `<button data-do="kind" data-k="${k}" class="${draft.kind === k ? 'on' : ''}">${v}</button>`).join('')}</div><p class="muted">${note}</p>
    <label>要做什么<textarea name="goal" rows="7" placeholder="目标、涉及的文件、怎样算完成">${esc(draft.goal ?? '')}</textarea></label>
    <label>标题（可以不填）<input name="title" value="${esc(draft.title ?? '')}"></label>
    <div class="row"><label class="grow">项目<select name="project"><option value="">不关联项目（只对话）</option>${ps.map((p) => `<option value="${esc(p.id)}"${p.id === draft.project ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label><label class="grow">从哪个分支开始<input name="base" placeholder="${esc(ps.find((p) => p.id === draft.project)?.base ?? '')}" value="${esc(draft.base ?? '')}" list="branches"></label><button data-do="project">添加项目…</button></div>
    <div><span class="muted">交给${draft.kind === 'single' ? '' : '（可多选）'}</span><div class="chips big">${can.map((a) => `<button data-do="agent" data-a="${esc(a.id)}" class="chip${draft.picked.includes(a.id) ? ' on' : ''}">${avatar(a.id, 's')}${esc(a.label)}</button>`).join('')}</div></div>
    <div class="row end"><button class="primary" data-do="create">开始</button></div></div>`;
  $('[name=project]', root).onchange = () => { keep(); form(); };
}
async function openRun(id) { cur = id; list(); await refresh(); }
async function refresh() {
  const id = cur; let r; try { r = await rpc('run.get', { id }); } catch { if (cur === id) { cur = detail = null; form(); } return; }
  if (cur !== id) return; detail = r; const open = new Set($$('details[open]', root).map((d) => d.dataset.k)); const y = $('#run', root).scrollTop;
  const busy = ['running', 'planning'].includes(r.state); const ready = r.tasks.filter((t) => t.state === 'completed' && t.wt);
  const by = new Map(r.tasks.map((t) => [t.id, t]));
  $('#run', root).innerHTML = `<div class="page"><div class="row"><h2 class="grow">${esc(r.title)}</h2>${r.state === 'review' ? '<button class="primary" data-do="approve">确认计划，开始执行</button>' : ''}${busy || r.state === 'review' ? '<button data-do="stop">停止</button>' : '<button data-do="remove">删除记录</button>'}</div>
    <div class="row wrap muted">${st(r.state)}<span>${KIND[r.kind]}</span>${r.projectName ? `<span>${esc(r.projectName)}</span>` : ''}<span>${ago(r.at)}开始</span>${r.auto ? '<span>自动化</span>' : ''}</div>
    ${r.error ? `<p class="err">${esc(r.error)}</p>` : ''}<details data-k="goal"${r.tasks.length < 2 ? ' open' : ''}><summary>任务内容</summary><div class="body">${md(r.goal)}</div></details>
    ${r.state === 'planning' ? `<p class="muted">${esc(label(r.planner?.agent))} 正在看代码并拆解任务…${r.planner?.thread ? ` <a data-do="chat" data-a="${esc(r.planner.agent)}" data-t="${esc(r.planner.thread)}">看它在做什么</a>` : ''}</p>` : ''}
    ${r.judge ? `<div class="card verdict"><b>${esc(label(r.judge.agent))} 的评审</b> ${r.judge.state === 'running' ? '<span class="muted">正在比较…</span>' : r.judge.state === 'failed' ? '<span class="err">没有完成</span>' : ''}${r.judge.text ? `<div class="body">${md(r.judge.text)}</div>` : ''}</div>` : ''}
    <div class="tasks ${r.kind}">${r.tasks.map((t) => `<div class="card task${r.judge?.pick === t.id || r.winner === t.id ? ' win' : ''}"><div class="row">${avatar(t.agent)}<div class="grow"><b>${r.kind === 'plan' ? `${t.n}. ` : ''}${esc(r.kind === 'race' ? label(t.agent) : t.title)}</b><small>${r.kind === 'race' ? '' : esc(label(t.agent))}${t.deps.length ? ` · 在 ${t.deps.map((d) => by.get(d)?.n).filter(Boolean).join('、')} 之后` : ''}</small></div>${r.state === 'review' ? '' : st(t.state)}</div>
      <div class="row wrap muted">${t.stat ? `<span>${t.stat.files} 个文件 <ins>+${t.stat.add}</ins> <del>−${t.stat.del}</del></span>` : ''}${t.branch ? `<code>${esc(t.branch)}</code>` : ''}${t.merged ? '<span class="ok">已合并</span>' : ''}${r.judge?.pick === t.id ? '<span class="ok">评审推荐</span>' : ''}${t.stalled ? '<span class="err">很久没有动静</span>' : ''}${t.asking ? '<span class="err">在等你回答</span>' : ''}</div>
      ${t.error ? `<p class="err">${esc(t.error)}</p>` : ''}${t.result ? `<details data-k="r${esc(t.id)}"${r.tasks.length < 4 ? ' open' : ''}><summary>结果</summary><div class="body">${md(t.result)}</div></details>` : ''}${r.kind === 'plan' ? `<details data-k="s${esc(t.id)}"${r.state === 'review' ? ' open' : ''}><summary>说明</summary><div class="body">${md(t.spec)}</div></details>` : ''}
      <div class="row wrap">${r.state === 'review' ? `<button data-do="edit" data-id="${esc(t.id)}">修改</button><button data-do="drop" data-id="${esc(t.id)}">去掉</button>` : ''}${t.wt ? `<button data-do="diff" data-wt="${esc(t.wt)}">看改动</button>` : ''}${t.thread ? `<button data-do="chat" data-a="${esc(t.agent)}" data-t="${esc(t.thread)}">打开对话</button>` : ''}${t.state === 'running' ? `<button data-do="taskstop" data-id="${esc(t.id)}">停止</button>` : ''}${['failed', 'cancelled', 'completed'].includes(t.state) && !(r.project && t.thread && !t.wt) ? `<button data-do="retry" data-id="${esc(t.id)}">${t.state === 'completed' ? '再改改' : '继续'}</button>` : ''}${t.state === 'completed' && t.wt && !t.merged ? `<button class="primary" data-do="take" data-id="${esc(t.id)}">${r.kind === 'race' ? '采用并合并' : '合并'}</button>` : ''}</div></div>`).join('')}</div>
    ${r.kind === 'race' && ready.length > 1 && !r.winner && r.judge?.state !== 'running' ? `<div class="row"><span class="muted">让一个 agent 比较这几个版本：</span><select id="judge">${agentOptions(S.agents.filter((a) => a.status !== 'disabled'), S.master)}</select><button data-do="judge">评审</button></div>` : ''}</div>`;
  for (const d of $$('details', root)) if (open.has(d.dataset.k)) d.open = true; $('#run', root).scrollTop = y;
}
