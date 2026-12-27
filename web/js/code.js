// Projects and their worktrees: what changed, remarks on single lines, committing, pull requests, files.
import { $, $$, act, ago, agentOptions, ask, avatar, clicks, esc, folderAgents, label, loadHome, nav, on, rpc, S, toast } from './core.js';

let root, projects = [], cur = null, s = null, tab = 'diff', files = new Map(), dir = '', openFiles = new Set();
export default {
  id: 'code', label: '代码', icon: '🌿',
  mount(el) {
    root = el;
    el.innerHTML = `<aside class="side"><div class="side-head"><b class="grow">项目</b><button class="primary" data-do="add">添加项目</button></div><div class="list" id="trees"></div></aside><div class="main" id="review"><div class="empty">选一个工作区看它的改动</div></div>`;
    clicks(el, {
      add: addProject, open: (b) => open(b.dataset.id),
      wt: async (b) => { const p = projects.find((x) => x.id === b.dataset.p); const r = await ask({ title: `在 ${p.name} 里新建工作区`, ok: '新建', body: `<label>做什么<input name="title" required placeholder="修复登录报错"></label><label>从哪个分支开始<input name="base" value="${esc(p.base)}"></label><label>交给（可以不选）<select name="agent"><option value="">先不交给 agent</option>${agentOptions(folderAgents())}</select></label><label>第一条消息<textarea name="prompt" rows="4"></textarea></label>` }); if (r) act(b, async () => { const x = await rpc('worktree.create', { project: p.id, title: r.title, base: r.base, agent: r.prompt.trim() ? r.agent : '', prompt: r.prompt }); if (x.error) toast(x.error, true); await load(); open(x.id); }); },
      conf: async (b) => {
        const p = projects.find((x) => x.id === b.dataset.p);
        const r = await ask({ title: `${p.name} 的设置`, ok: '保存', body: `<label>名字<input name="name" value="${esc(p.name)}"></label><label>默认基线分支<input name="base" value="${esc(p.base)}"></label><label>新工作区共享的目录（每行一个，用写时复制带过去，如 node_modules）<textarea name="share" rows="2">${esc(p.share.join('\n'))}</textarea></label><label>新工作区的准备命令（在工作区里运行）<input name="setup" value="${esc(p.setup)}" placeholder="npm ci"></label><label>快捷命令（每行一个：名字 = 命令）<textarea name="commands" rows="3">${esc(p.commands.map((c) => `${c.name} = ${c.cmd}`).join('\n'))}</textarea></label><p class="muted">${esc(p.path)}</p>` });
        if (r) act(b, async () => { await rpc('project.update', { id: p.id, name: r.name, base: r.base, setup: r.setup, share: r.share.split('\n').map((x) => x.trim()).filter(Boolean), commands: r.commands.split('\n').map((l) => { const i = l.indexOf('='); return i > 0 ? { name: l.slice(0, i).trim(), cmd: l.slice(i + 1).trim() } : null; }).filter((x) => x?.cmd) }); load(); }, '已保存');
      },
      forget: async (b) => { if (await ask({ title: '从 AgentHub 里移除这个项目？', body: '<p>只是不再显示；仓库、工作区和分支都不会动。</p>', ok: '移除', danger: true })) act(b, async () => { await rpc('project.remove', { id: b.dataset.p }); await load(); loadHome(); }); },
      tab: (b) => { tab = b.dataset.t; draw(); },
      file: (b) => { const p = b.dataset.f; openFiles.has(p) ? openFiles.delete(p) : openFiles.add(p); draw(); },
      line: async (b) => { const r = await ask({ title: `${b.dataset.f}:${b.dataset.n}`, ok: '添加批注', body: `<pre class="codeblock">${esc(b.dataset.c)}</pre><textarea name="t" rows="4" required placeholder="要它改什么？批注攒在一起，一次发给 agent"></textarea>` }); if (r?.t?.trim()) act(null, async () => { await rpc('note.add', { wt: cur, file: b.dataset.f, line: Number(b.dataset.n), side: b.dataset.s, code: b.dataset.c, text: r.t }); refresh(); }); },
      delnote: (b) => act(b, async () => { await rpc('note.del', { id: b.dataset.id }); refresh(); }),
      send: async (b) => { const n = s.notes.filter((x) => !x.sent).length; const r = await ask({ title: `把 ${n} 条批注发给 agent`, ok: '发送', body: `<label>发给<select name="to">${s.threads.map((t) => `<option value="${esc(`${t.agent}|${t.id}`)}">${esc(label(t.agent))} · ${esc(t.title.slice(0, 40))}</option>`).join('')}${folderAgents().map((a) => `<option value="${esc(a.id)}|">${esc(a.label)} · 新对话</option>`).join('')}</select></label><label>补充说明（可以不填）<textarea name="note" rows="3"></textarea></label>` }); if (r) { const [agent, thread] = r.to.split('|'); act(b, () => rpc('note.send', { wt: cur, agent, thread, note: r.note }), (x) => (x.queued ? '它正忙，结束后送达' : '已发送')).then(refresh); } },
      talk: async (b) => { const r = await ask({ title: '在这个工作区里交代一件事', ok: '发送', body: `<label>交给<select name="to">${s.threads.map((t) => `<option value="${esc(`${t.agent}|${t.id}`)}">${esc(label(t.agent))} · ${esc(t.title.slice(0, 40))}</option>`).join('')}${folderAgents().map((a) => `<option value="${esc(a.id)}|">${esc(a.label)} · 新对话</option>`).join('')}</select></label><textarea name="text" rows="5" required></textarea>` }); if (r?.text?.trim()) { const [agent, thread] = r.to.split('|'); const x = await act(b, () => rpc('worktree.send', { id: cur, agent, thread, text: r.text })); if (x) nav.go('chat', { agent, thread: x.threadId }); } },
      commit: async (b) => { const r = await ask({ title: '提交全部改动', ok: '提交', body: `<textarea name="m" rows="3" required>${esc(s.main ? '' : s.title)}</textarea>` }); if (r) act(b, () => rpc('git.commit', { id: cur, message: r.m }), (x) => `已提交 ${x.head}`).then(refresh); },
      push: async (b) => { if (await ask({ title: `推送 ${s.branch}？`, body: '<p>分支会上传到远程仓库。</p>', ok: '推送' })) act(b, () => rpc('git.push', { id: cur }), '已推送').then(refresh); },
      pr: async (b) => { const r = await ask({ title: '推送并建 PR', ok: '创建', body: `<label>标题<input name="title" value="${esc(s.title)}" required></label><label>说明<textarea name="body" rows="5"></textarea></label><label class="check"><input type="checkbox" name="draft" value="1"> 草稿</label>` }); if (r) act(b, () => rpc('git.pr', { wt: cur, title: r.title, body: r.body, draft: !!r.draft }), (x) => (x.pr ? `PR #${x.pr.number} 已创建` : '已创建')).then(refresh); },
      prs: (b) => act(b, () => rpc('git.prstatus', { id: cur }), (x) => (x.pr ? `PR #${x.pr.number} ${x.pr.state}${x.pr.checks.length ? ` · 检查 ${x.pr.checks.filter((c) => c.st === 'success').length}/${x.pr.checks.length} 通过` : ''}` : '还没有 PR')),
      merge: async (b) => { if (await ask({ title: `合并到 ${s.base}？`, body: '<p>没提交的改动会先提交。有冲突时不会合并，什么都不变。</p>', ok: '合并' })) act(b, () => rpc('worktree.merge', { id: cur }), (x) => (x.already ? `${x.into} 里已经有这些改动` : `已合并到 ${x.into}`)).then(refresh); },
      del: async (b) => {
        if (!await ask({ title: '删除这个工作区？', body: '<p>文件夹会删除；没合并的分支会保留。里面正在进行的对话会先停止。</p>', ok: '删除', danger: true })) return;
        let r; try { r = await rpc('worktree.remove', { id: cur }); }
        catch (e) { if (!/没有提交/.test(e.message)) return toast(e.message, true); if (!await ask({ title: '还有没提交的改动', body: `<p>${esc(e.message)}</p><p>仍然删除的话，这些改动会丢失，无法恢复。</p>`, ok: '丢弃改动并删除', danger: true })) return; r = await act(b, () => rpc('worktree.remove', { id: cur, force: true })); if (!r) return; }
        toast(r?.branchKept ? `已删除，分支 ${r.branchKept} 保留` : '已删除'); cur = s = null; $('#review', root).innerHTML = '<div class="empty">选一个工作区看它的改动</div>'; load();
      },
      term: (b) => nav.go('term', { wt: cur, cmd: b.dataset.cmd, title: b.dataset.title }),
      chat: (b) => nav.go('chat', { agent: b.dataset.a, thread: b.dataset.t }),
      run: (b) => nav.go('tasks', { id: b.dataset.id }),
      ls: (b) => { dir = b.dataset.p; ls(); }, cat: (b) => cat(b.dataset.p),
    });
    let t; on('wb', (x) => { if (!root.hidden && (x === 'worktrees' || x === 'projects' || x === 'review' || x === 'runs')) { clearTimeout(t); t = setTimeout(() => { load(); if (cur) refresh(); }, 400); } });
    on('turnDone', (d) => { if (cur && !root.hidden && s?.threads.some((x) => x.agent === d.agent && x.id === d.threadId)) refresh(); });
  },
  show(p) { load().then(() => { if (p?.add) addProject(); }); if (p?.id) open(p.id); else if (cur) refresh(); },
};

async function addProject() {
  const sug = await rpc('project.suggest').catch(() => []);
  const r = await ask({ title: '添加项目', ok: '添加', body: `<label>git 仓库的完整路径<input name="path" list="sug" required placeholder="/Users/you/project"></label><datalist id="sug">${sug.map((x) => `<option value="${esc(x.path)}">${esc(x.name)}</option>`).join('')}</datalist>${sug.length ? `<p class="muted">你的 agent 最近工作过的：</p><div class="chips">${sug.slice(0, 8).map((x) => `<button type="button" class="chip" data-p="${esc(x.path)}">${esc(x.name)}</button>`).join('')}</div>` : ''}`, ready: (d) => $$('.chip', d).forEach((b) => { b.onclick = () => { $('[name=path]', d).value = b.dataset.p; }; }) });
  if (r?.path) act(null, async () => { await rpc('project.add', { path: r.path.trim() }); await loadHome(); await load(); }, '已添加');
}
async function load() {
  try { projects = await rpc('worktrees'); } catch (e) { return toast(e.message, true); }
  $('#trees', root).innerHTML = projects.map((p) => `<div class="group"><b class="grow" title="${esc(p.path)}">${esc(p.name)}</b><button class="icon" data-do="wt" data-p="${esc(p.id)}" title="新建工作区">＋</button><button class="icon" data-do="conf" data-p="${esc(p.id)}" title="设置">⚙</button><button class="icon" data-do="forget" data-p="${esc(p.id)}" title="移除">✕</button></div>${p.error ? `<p class="err pad">${esc(p.error)}</p>` : ''}${p.worktrees.map((w) => `<div class="item${w.id === cur ? ' on' : ''}" data-do="open" data-id="${esc(w.id)}"><div class="grow"><div class="l1"><b>${w.main ? '项目目录' : esc(w.title)}</b><time>${ago(w.last.ts)}</time></div><div class="l2"><code>${esc(w.branch)}</code>${w.dirty ? ` · ${w.dirty} 处未提交` : ''}${w.ahead ? ` · 领先 ${w.ahead}` : ''}${w.behind ? ` · 落后 ${w.behind}` : ''}${w.pr ? ` · PR #${w.pr.number}` : ''}</div></div><div class="stack">${[...new Set(w.threads.map((t) => t.agent))].slice(0, 3).map((a) => avatar(a, 's')).join('')}</div></div>`).join('')}`).join('') || '<div class="empty">还没有项目。添加一个 git 仓库，agent 就能在各自独立的工作区里干活。</div>';
}
async function open(id) { if (id !== cur) { openFiles.clear(); files.clear(); dir = ''; tab = 'diff'; } cur = id; $$('#trees .item', root).forEach((e) => e.classList.toggle('on', e.dataset.id === id)); await refresh(); }
async function refresh() {
  const id = cur; if (!id) return;
  try { const x = await rpc('review.status', { id }); if (cur !== id) return; const first = !s || s.id !== id; s = x; files.clear(); if (first) s.files.slice(0, 5).forEach((f) => openFiles.add(f.p)); draw(); } catch (e) { $('#review', root).innerHTML = `<div class="empty">${esc(e.message)}</div>`; cur = s = null; }
}
function draw() {
  const y = $('#review', root).scrollTop; const open = s.notes.filter((n) => !n.sent).length; const add = s.files.reduce((n, f) => n + f.add, 0), del = s.files.reduce((n, f) => n + f.del, 0);
  const cmds = projects.find((p) => p.id === s.projectId)?.commands ?? [];
  $('#review', root).innerHTML = `<div class="page wide"><div class="row wrap"><h2 class="grow">${esc(s.title)}</h2>${open ? `<button class="primary" data-do="send">发送 ${open} 条批注</button>` : ''}<button data-do="talk">交代事情</button>${s.dirty ? '<button data-do="commit">提交</button>' : ''}${s.remote ? `<button data-do="push">推送</button>` : ''}${!s.main && s.remote ? (s.pr ? '<button data-do="prs">PR 状态</button>' : '<button data-do="pr">建 PR</button>') : ''}${s.main ? '' : '<button data-do="merge">合并</button>'}<button data-do="term">终端</button>${s.mine ? '<button data-do="del">删除</button>' : ''}</div>
    <div class="row wrap muted"><span>${esc(s.project)}</span><code>${esc(s.branch)}</code>${s.base ? `<span>基于 ${esc(s.base)}</span>` : ''}<span>${s.total} 个文件 <ins>+${add}</ins> <del>−${del}</del></span>${s.pr ? `<a href="${esc(/^https:\/\//.test(s.pr.url) ? s.pr.url : '#')}" target="_blank" rel="noreferrer noopener">PR #${s.pr.number}</a>` : ''}${s.runId ? `<a data-do="run" data-id="${esc(s.runId)}">所属任务</a>` : ''}${s.threads.map((t) => `<a data-do="chat" data-a="${esc(t.agent)}" data-t="${esc(t.id)}">${esc(label(t.agent))}：${esc(t.title.slice(0, 24))}</a>`).join('')}${cmds.map((c) => `<button data-do="term" data-cmd="${esc(c.cmd)}" data-title="${esc(c.name)}">▶ ${esc(c.name)}</button>`).join('')}</div>
    ${s.setup?.state === 'failed' ? `<details class="err"><summary>准备命令没有成功</summary><pre>${esc(s.setup.log)}</pre></details>` : ''}
    <div class="seg">${[['diff', `改动 ${s.total}`], ['notes', `批注 ${s.notes.length}`], ['commits', `提交 ${s.commits.length}`], ['files', '文件']].map(([k, v]) => `<button data-do="tab" data-t="${k}" class="${tab === k ? 'on' : ''}">${v}</button>`).join('')}</div><div id="tab"></div></div>`;
  const box = $('#tab', root);
  if (tab === 'diff') { box.innerHTML = s.files.map((f) => `<div class="file"><div class="fhead" data-do="file" data-f="${esc(f.p)}"><span class="fs ${esc(f.s)}">${{ A: '新', '?': '新', D: '删', R: '移', M: '改' }[f.s] ?? esc(f.s)}</span><b class="grow">${f.from ? `${esc(f.from)} → ` : ''}${esc(f.p)}</b><ins>+${f.add}</ins> <del>−${f.del}</del></div><div class="hunks" data-f="${esc(f.p)}"></div></div>`).join('') || '<div class="empty">没有改动</div>'; for (const el of $$('.hunks', box)) if (openFiles.has(el.dataset.f)) hunks(el); }
  else if (tab === 'notes') box.innerHTML = s.notes.map(note).join('') || '<div class="empty">点改动里的任意一行就能写批注</div>';
  else if (tab === 'commits') box.innerHTML = s.commits.map((c) => `<div class="item"><code>${esc(c.h)}</code><div class="grow">${esc(c.x)}</div><time>${ago(c.ts)}</time></div>`).join('') || '<div class="empty">还没有提交</div>';
  else ls();
  $('#review', root).scrollTop = y;
}
const note = (n) => `<div class="note${n.sent ? ' sent' : ''}"><small>${esc(n.file)}:${n.line}${n.sent ? ' · 已发送' : ''}</small><p>${esc(n.text)}</p><button class="icon" data-do="delnote" data-id="${esc(n.id)}" title="删除">✕</button></div>`;
async function hunks(el) {
  const p = el.dataset.f; const id = cur;
  let f = files.get(p); if (!f) { try { f = await rpc('review.file', { id, file: p }); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; } if (cur !== id) return; files.set(p, f); }
  if (f.binary) { el.innerHTML = '<div class="empty">二进制文件</div>'; return; }
  const at = (side, line) => s.notes.filter((n) => n.file === p && n.side === side && n.line === line).map(note).join('');
  el.innerHTML = f.hunks.map((h) => `<div class="hh">${esc(h.h)}</div>${h.lines.map((l) => { const side = l.t === '-' ? 'old' : 'new', n = l.t === '-' ? l.o : l.n; return `<div class="dl ${l.t === '+' ? 'add' : l.t === '-' ? 'del' : ''}" data-do="line" data-f="${esc(p)}" data-n="${n}" data-s="${side}" data-c="${esc(l.x)}"><i>${l.o ?? ''}</i><i>${l.n ?? ''}</i><span>${l.t === ' ' ? '&nbsp;' : l.t}</span><code>${esc(l.x) || ' '}</code></div>${at(side, n)}`; }).join('')}`).join('') + (f.cut ? '<div class="empty">文件太长，只显示前面一部分</div>' : '');
}
async function ls() {
  const box = $('#tab', root); try { const r = await rpc('files.ls', { id: cur, path: dir }); const up = dir.split('/').slice(0, -1).join('/');
    box.innerHTML = `<div class="muted pad">/${esc(r.path)}</div>${dir ? `<div class="item" data-do="ls" data-p="${esc(up)}">⬑ 上一级</div>` : ''}${r.items.map((i) => `<div class="item${i.ign ? ' dim' : ''}" data-do="${i.dir ? 'ls' : 'cat'}" data-p="${esc(i.p)}"><span>${i.dir ? '📁' : '📄'}</span><div class="grow">${esc(i.name)}</div>${i.dir ? '' : `<time>${i.size > 1024 ? `${Math.round(i.size / 1024)} KB` : `${i.size} B`}</time>`}</div>`).join('')}`; } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}
async function cat(p) {
  const box = $('#tab', root); try { const r = await rpc('files.read', { id: cur, path: p });
    box.innerHTML = `<div class="row pad"><button data-do="ls" data-p="${esc(p.split('/').slice(0, -1).join('/'))}">← 返回</button><b>${esc(p)}</b></div>${r.kind === 'text' ? `<pre class="codeblock">${esc(r.text)}</pre>${r.cut ? '<div class="empty">只显示前 300 KB</div>' : ''}` : r.kind === 'image' ? `<img class="preview" alt="${esc(p)}" src="data:${esc(r.mime)};base64,${esc(r.data)}">` : '<div class="empty">二进制文件，不能预览</div>'}`; } catch (e) { toast(e.message, true); }
}
