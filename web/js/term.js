// Terminals. The hub sends finished screens (tmux does the emulation); here they are drawn, and keys are sent back.
import { $, act, clicks, esc, on, rpc, toast } from './core.js';

let root, cur = null, list = [], loop = 0;
const KEY = { Enter: 'Enter', Backspace: 'BSpace', Delete: 'DC', Escape: 'Escape', Tab: 'Tab', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' };
const BASE = ['#3b4048', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#c8ccd4', '#6b7280', '#ff7b86', '#b5e890', '#ffd787', '#82c4ff', '#e19bf5', '#7fdbe6', '#ffffff'];
const color = (n) => (n < 16 ? BASE[n] : n >= 232 ? `rgb(${Array(3).fill(8 + (n - 232) * 10).join()})` : `rgb(${[36, 6, 1].map((d) => { const v = Math.floor((n - 16) / d) % 6; return v ? 55 + v * 40 : 0; }).join()})`);
/** Colour codes (the only ones left in a finished screen) to HTML. */
export function ansi(text) {
  let o = '', fg = '', bg = '', b = 0, dim = 0, it = 0, ul = 0, inv = 0;
  const span = (t) => { if (!t) return; const f = inv ? bg || '#0c0e12' : fg, k = inv ? fg || '#d7dae0' : bg; const s = `${f ? `color:${f};` : ''}${k ? `background:${k};` : ''}${b ? 'font-weight:700;' : ''}${dim ? 'opacity:.65;' : ''}${it ? 'font-style:italic;' : ''}${ul ? 'text-decoration:underline;' : ''}`; o += s ? `<span style="${s}">${esc(t)}</span>` : esc(t); };
  let at = 0; const re = /\x1b\[([\d;:]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b\[[\d;?]*[A-Za-ln-z]|[\x0e\x0f]/g;
  for (let m; (m = re.exec(text));) {
    span(text.slice(at, m.index)); at = re.lastIndex; if (m[1] === undefined) continue;
    const c = m[1].split(/[;:]/).map(Number);
    for (let i = 0; i < c.length; i++) {
      const x = c[i];
      if (!x) { fg = bg = ''; b = dim = it = ul = inv = 0; } else if (x === 1) b = 1; else if (x === 2) dim = 1; else if (x === 3) it = 1; else if (x === 4) ul = 1; else if (x === 7) inv = 1;
      else if (x === 22) b = dim = 0; else if (x === 23) it = 0; else if (x === 24) ul = 0; else if (x === 27) inv = 0; else if (x === 39) fg = ''; else if (x === 49) bg = '';
      else if (x >= 30 && x < 38) fg = color(x - 30); else if (x >= 40 && x < 48) bg = color(x - 40); else if (x >= 90 && x < 98) fg = color(x - 82); else if (x >= 100 && x < 108) bg = color(x - 92);
      else if (x === 38 || x === 48) { const v = c[i + 1] === 5 ? color(c[i + 2]) : `rgb(${c.slice(i + 2, i + 5).join()})`; i += c[i + 1] === 5 ? 2 : 4; if (x === 38) fg = v; else bg = v; }
    }
  }
  span(text.slice(at)); return o;
}

export default {
  id: 'term', label: '终端', icon: '⌨️',
  mount(el) {
    root = el; el.innerHTML = `<div class="termwrap"><div class="tabs"><span id="tabs" class="chips"></span><button data-do="new">＋ 新终端</button></div><div id="screen" class="screen"><textarea id="keys" aria-label="终端输入" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea><pre></pre></div><div class="muted pad">点一下屏幕就能打字，⌘/Ctrl+V 粘贴。终端在 tmux 里运行，关掉网页也不会停。</div></div>`;
    clicks(el, { new: (b) => act(b, () => start({})), tab: (b) => use(b.dataset.id), kill: (b, e) => { e.stopPropagation(); act(b, async () => { await rpc('terminal.close', { id: b.dataset.id }); if (cur === b.dataset.id) cur = null; await load(); }); } });
    const sc = $('#screen', el), ta = $('#keys', el); let queue = Promise.resolve();
    const send = (p) => { const id = cur; if (id) queue = queue.then(() => rpc('terminal.write', { id, ...p })).catch((e) => toast(e.message, true)); };
    sc.addEventListener('mouseup', () => { if (!String(getSelection())) ta.focus({ preventScroll: true }); });
    // characters arrive through a text field, so input methods (Chinese…), dictation and paste all work
    const flush = () => { const text = ta.value; ta.value = ''; if (text) send({ text: text.replace(/\r\n?/g, '\n') }); };
    ta.addEventListener('input', (e) => { if (!e.isComposing) flush(); }); ta.addEventListener('compositionend', flush);
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || e.metaKey) return; let k;
      if (e.ctrlKey && /^[a-z]$/i.test(e.key)) { if (e.key.toLowerCase() === 'v' && !navigator.platform.startsWith('Mac')) return; k = `C-${e.key.toLowerCase()}`; } else if (e.key === 'Tab' && e.shiftKey) k = 'BTab'; else k = KEY[e.key];
      if (k) { e.preventDefault(); send({ keys: [k] }); }
    });
    new ResizeObserver(() => fit()).observe(sc); on('wb', (t) => { if (t === 'terminals' && !root.hidden) load(); });
  },
  async show(p) { await load(); if (p?.wt) act(null, () => start(p)); },
  hide() { loop++; },
};
function dims() { const sc = $('#screen', root), m = document.createElement('span'); m.textContent = 'M'.repeat(50); m.style.cssText = 'position:absolute;visibility:hidden'; $('pre', sc).append(m); const w = m.getBoundingClientRect(); m.remove(); return { cols: Math.floor((sc.clientWidth - 20) / (w.width / 50)) || 80, rows: Math.floor((sc.clientHeight - 16) / (w.height || 18)) || 30 }; }
let ft; function fit() { clearTimeout(ft); ft = setTimeout(() => { if (cur && !root.hidden) rpc('terminal.resize', { id: cur, ...dims() }).catch(() => {}); }, 200); }
async function start(p) { const r = await rpc('terminal.open', { wt: p.wt, cmd: p.cmd, title: p.title, ...dims() }); cur = r.id; await load(); $('#keys', root).focus(); }
async function load() {
  let r; try { r = await rpc('terminals'); } catch (e) { return toast(e.message, true); }
  list = r.list; if (!list.some((t) => t.id === cur)) cur = list[0]?.id ?? null;
  $('#tabs', root).innerHTML = list.map((t) => `<span class="chip${t.id === cur ? ' on' : ''}" data-do="tab" data-id="${esc(t.id)}">${esc(t.title || t.cwd.split('/').pop() || '~')} <small>${esc(t.cmd)}</small> <button class="icon" data-do="kill" data-id="${esc(t.id)}" title="关闭">✕</button></span>`).join('');
  $('#screen pre', root).textContent = r.unavailable || (cur ? '' : '还没有打开的终端'); if (cur) watch();
}
function use(id) { cur = id; load(); $('#keys', root).focus(); }
async function watch() {
  const me = ++loop, id = cur; let have; fit();
  while (me === loop && cur === id) {
    try {
      const r = await rpc('terminal.read', { id, have, lines: 500, waitMs: 12000 }); if (me !== loop) return; if (r.same) continue; have = r.v;
      const sc = $('#screen', root), near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60; const lines = r.text.split('\n');
      $('pre', sc).innerHTML = lines.map((l, i) => (i === r.cy ? cursor(l, r.cx) : ansi(l))).join('\n'); if (near) sc.scrollTop = sc.scrollHeight;
    } catch { if (me === loop) { cur = null; load(); } return; }
  }
}
/** The line with the cursor: a block is drawn over the character it stands on. */
function cursor(line, x) { const w = (s) => [...s].reduce((n, c) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]|\p{Extended_Pictographic}/u.test(c) ? 2 : 1), 0); const plain = line.replace(/\x1b\[[\d;:]*m/g, ''); let k = 0, n = 0; const cs = [...plain]; while (k < cs.length && n < x) n += w(cs[k++]); if (k >= cs.length) return `${ansi(line)}${' '.repeat(Math.max(0, x - n))}<span class="cur"> </span>`; const el = document.createElement('div'); el.innerHTML = ansi(line); const it = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let left = cs.slice(0, k).join('').length; for (let t; (t = it.nextNode());) { if (left < t.length) { const r = t.splitText(left); r.splitText(cs[k].length); const s = document.createElement('span'); s.className = 'cur'; r.replaceWith(s); s.append(r); break; } left -= t.length; } return el.innerHTML; }
