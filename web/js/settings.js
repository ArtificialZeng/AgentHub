// What only this computer may decide: terminal access for phones, which agents are on, how much runs at once.
import { $, act, agentOptions, ask, avatar, clicks, esc, loadHome, loadState, on, rpc, S } from './core.js';

let root;
export default {
  id: 'settings', label: '设置', icon: '⚙️',
  mount(el) {
    root = el; el.innerHTML = '<div class="main"><div class="page" id="set"></div></div>';
    clicks(el, {
      term: async (b) => { const v = b.dataset.on !== '1'; if (v && !await ask({ title: '允许手机使用终端？', body: '<p>已配对的手机将能在这台电脑上运行任何命令，等于拿着你的键盘。手机丢失时，到「手机配对」页更换密钥就能立刻断开。</p>', ok: '允许', danger: true })) return; act(b, () => rpc('settings.set', { terminal: v })).then(load); },
      agent: (b) => act(b, () => rpc('agents.set', { id: b.dataset.id, enabled: b.dataset.on !== '1' }), b.dataset.on === '1' ? '下次启动 AgentHub 时停用' : '已启用').then(load),
      auto: async (b) => { const v = b.dataset.on !== '1'; if (v && !await ask({ title: `让 ${b.dataset.label} 不再询问？`, body: '<p>它会直接执行命令和修改文件，不再等你同意。只在你信任它、并且让它在独立工作区里干活时打开。</p>', ok: '打开', danger: true })) return; act(b, () => rpc('agents.set', { id: b.dataset.id, autoApprove: v })).then(load); },
      scan: (b) => act(b, () => rpc('agents.rescan'), '已重新查找').then(load),
    });
    on('wb', (t) => { if ((t === 'settings' || t === 'agents') && !root.hidden) load(); });
  },
  show: () => load(),
};
async function load() {
  const [s] = await Promise.all([rpc('settings'), loadHome(), loadState()]); const h = S.home; const sw = (on, attrs) => `<button class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" data-on="${on ? 1 : 0}" ${attrs}></button>`;
  $('#set', root).innerHTML = `<h2>设置</h2><div class="card"><div class="row"><div class="grow"><b>手机</b><small>扫码配对、改名、更换密钥、关闭中继</small></div><a class="btn" href="pair.html">手机配对</a></div><div class="row"><div class="grow"><b>允许手机使用终端</b><small>${esc(s.terminalWhy || '默认关闭。打开后，已配对的手机可以在这台电脑上运行命令')}</small></div>${sw(s.terminal, 'data-do="term"')}</div></div>
    <div class="card"><div class="row"><div class="grow"><b>主 agent</b><small>没有指明发给谁的消息由它处理</small></div><select id="master">${agentOptions(S.agents, s.master)}</select></div><div class="row"><div class="grow"><b>同时进行的任务</b><small>超过的排队等待</small></div><input id="par" type="number" min="1" max="16" value="${s.maxParallel}" style="width:70px"></div></div>
    <div class="card"><div class="row"><b class="grow">Agent</b><button data-do="scan">重新查找</button></div>${h.agents.map((a) => `<div class="row">${avatar(a.id)}<div class="grow"><b>${esc(a.label)}</b><small>${esc(a.st === 'error' ? a.detail : a.cli ? '命令行接入' : '完整接入（含桌面 app 的对话）')}${a.tested ? '' : ' · 按官方文档接入，未实测'}</small></div>${a.canAuto ? `<label class="check"><small>不再询问</small>${sw(a.auto, `data-do="auto" data-id="${esc(a.id)}" data-label="${esc(a.label)}"`)}</label>` : ''}${a.cli ? sw(true, `data-do="agent" data-id="${esc(a.id)}"`) : ''}</div>`).join('')}
    ${h.more.length ? `<details><summary>还支持 ${h.more.length} 个命令行 agent</summary>${h.more.map((a) => `<div class="row"><div class="grow"><b>${esc(a.label)}</b><small><code>${esc(a.cmd)}</code> ${a.found ? '已安装' : '没有找到，装好后点「重新查找」'}${a.tested ? '' : ' · 未实测'}</small></div>${a.found ? sw(a.enabled, `data-do="agent" data-id="${esc(a.id)}"`) : ''}</div>`).join('')}</details>` : ''}</div>
    <p class="muted">数据在 ${esc(s.dataDir)}，工作区在 ${esc(s.worktreeDir)}。${S.gateway?.enabled ? `WhatsApp 入口：${esc(S.gateway.detail)}` : ''}</p>`;
  $('#master', root).onchange = (e) => act(null, () => rpc('settings.set', { master: e.target.value }), '已保存'); $('#par', root).onchange = (e) => act(null, () => rpc('settings.set', { maxParallel: Number(e.target.value) }), '已保存');
}
