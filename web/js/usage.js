// Token usage per day: stacked by agent, with every number also in a table.
import { $, clicks, esc, label, num, rpc } from './core.js';

let root, days = 14;
// a fixed colour per agent, so a filter or a quiet week never repaints them; anything past the known ones is "其他"
const SLOT = ['codex', 'claude', 'opencode', 'antigravity', 'deepseek', 'gemini', 'cursor'];
export default {
  id: 'usage', label: '用量', icon: '📊',
  mount(el) { root = el; el.innerHTML = '<div class="main"><div class="page" id="usage"></div></div>'; clicks(el, { days: (b) => { days = Number(b.dataset.d); load(); } }); },
  show: () => load(),
};
async function load() {
  const u = await rpc('usage', { days }); const box = $('#usage', root);
  const list = []; for (let i = days - 1; i >= 0; i--) { const d = new Date(Date.now() - i * 86400e3); list.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`); }
  const slot = (a) => (SLOT.includes(a) ? a : 'other'); const names = [...SLOT, 'other'].filter((s) => u.rows.some((r) => slot(r.a) === s)); const name = (s) => (s === 'other' ? '其他' : label(s));
  const day = new Map(list.map((d) => [d, {}])); for (const r of u.rows) { const o = day.get(r.d); if (o) o[slot(r.a)] = (o[slot(r.a)] ?? 0) + r.in + r.out + r.cw; }
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0); const max = Math.max(1, ...[...day.values()].map(sum));
  const mag = 10 ** Math.floor(Math.log10(max)); const top = [1, 2, 2.5, 5, 10].map((x) => x * mag).find((x) => x >= max); const W = 760, H = 220, L = 52, B = 24, bw = Math.min(24, ((W - L) / list.length) * 0.64);
  const y = (v) => 8 + (H - B - 8) * (1 - v / top); const x = (i) => L + ((W - L) / list.length) * (i + 0.5);
  const bars = list.map((d, i) => { let base = 0; const o = day.get(d); const seg = names.filter((s) => o[s]); return `<g class="bar" data-i="${i}"><rect x="${x(i) - (W - L) / list.length / 2}" y="0" width="${(W - L) / list.length}" height="${H - B}" fill="transparent"/>${seg.map((s, k) => { const y1 = y(base), y0 = y(base + o[s]); base += o[s]; const last = k === seg.length - 1, h = Math.max(1, y1 - y0 - (k ? 2 : 0)), r = last ? Math.min(4, h) : 0, X = x(i) - bw / 2, yy = y0; return `<path class="c-${s}" d="M${X} ${yy + h}V${yy + r}${r ? `q0 -${r} ${r} -${r}` : ''}h${bw - 2 * r}${r ? `q${r} 0 ${r} ${r}` : ''}V${yy + h}Z"/>`; }).join('')}</g>`; }).join('');
  const agg = new Map(); for (const r of u.rows) { const k = `${r.a}\u0000${r.m}`; const o = agg.get(k) ?? { a: r.a, m: r.m, in: 0, out: 0, cr: 0, cw: 0, n: 0 }; for (const f of ['in', 'out', 'cr', 'cw', 'n']) o[f] += r[f]; agg.set(k, o); }
  const total = list.reduce((n, d) => n + sum(day.get(d)), 0);
  box.innerHTML = `<div class="row"><h2 class="grow">用量</h2><div class="seg">${[7, 14, 30].map((d) => `<button data-do="days" data-d="${d}" class="${d === days ? 'on' : ''}">${d} 天</button>`).join('')}</div></div>
    ${u.limits.map((l) => `<div class="card"><div class="row"><b class="grow">${esc(label(l.agent))} ${l.minutes >= 1440 ? `${Math.round(l.minutes / 1440)} 天` : `${Math.round(l.minutes / 60)} 小时`}额度</b><span>${Math.round(l.used)}% 已用${l.resets ? ` · ${new Date(l.resets).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 重置` : ''}</span></div><div class="meter"><i class="${l.used >= 90 ? 'bad' : ''}" style="width:${Math.min(100, l.used)}%"></i></div></div>`).join('')}
    <div class="card viz"><div class="row"><div class="grow"><b>每天的 token</b><small>输入 + 输出 + 写入缓存，不含读取缓存</small></div><div class="hero">${num(total)}</div></div><div class="legend">${names.map((s) => `<span><i class="c-${s}"></i>${esc(name(s))}</span>`).join('')}</div>
    <div class="plot"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每天的 token 用量，按 agent 堆叠">${[0, 0.5, 1].map((f) => `<line x1="${L}" x2="${W}" y1="${y(top * f)}" y2="${y(top * f)}" class="${f ? 'grid' : 'axis'}"/><text x="${L - 8}" y="${y(top * f) + 4}" text-anchor="end">${num(top * f)}</text>`).join('')}${bars}${list.map((d, i) => ((list.length - 1 - i) % Math.ceil(list.length / 7) ? '' : `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${d.slice(5).replace('-', '/')}</text>`)).join('')}</svg><div class="tip" hidden></div></div></div>
    <div class="card"><div class="tablewrap"><table><tr><th>Agent</th><th>模型</th>${['次数', '输入', '输出', '写缓存', '读缓存'].map((h) => `<th class="n">${h}</th>`).join('')}</tr>${[...agg.values()].sort((a, b) => b.in + b.out - a.in - a.out).map((r) => `<tr><td>${esc(label(r.a))}</td><td>${esc(r.m || '–')}</td>${[r.n, r.in, r.out, r.cw, r.cr].map((v) => `<td class="n">${v.toLocaleString()}</td>`).join('')}</tr>`).join('')}</table></div></div><p class="muted">从这台电脑上 Claude Code、Codex 的本地记录和命令行 agent 的回报统计，不联网，也不估算费用。${u.scanned ? '' : '第一次统计还在进行，过一会再看。'}</p>`;
  const tip = $('.tip', box), plot = $('.plot', box);
  plot.onmousemove = (e) => { const g = e.target.closest('.bar'); if (!g) { tip.hidden = true; return; } const i = Number(g.dataset.i), o = day.get(list[i]); tip.innerHTML = `<b>${list[i].slice(5).replace('-', '月')}日 · ${num(sum(o))}</b>${names.filter((s) => o[s]).reverse().map((s) => `<div><i class="c-${s}"></i>${esc(name(s))}<span>${o[s].toLocaleString()}</span></div>`).join('')}`; tip.hidden = false; const r = plot.getBoundingClientRect(); tip.style.left = `${Math.min(e.clientX - r.left + 14, r.width - tip.offsetWidth)}px`; tip.style.top = `${Math.max(0, e.clientY - r.top - tip.offsetHeight - 10)}px`; };
  plot.onmouseleave = () => { tip.hidden = true; };
}
