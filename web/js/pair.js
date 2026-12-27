(() => {
  let token = '';
  try {
    const m = location.hash.match(/token=([^&]+)/);
    if (m) { localStorage.setItem('agenthub.token', m[1]); history.replaceState(null, '', location.pathname); }
    token = localStorage.getItem('agenthub.token') || '';
  } catch { const m = location.hash.match(/token=([^&]+)/); token = m ? m[1] : ''; }
  if (!token) token = prompt('AgentHub token（见 ~/AgentHub-data/config.json）') || '';
  const $ = (id) => document.getElementById(id);
  const api = async (body) => {
    const r = await fetch('/api/relay', { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  const ago = (ts) => { const d = Date.now() - ts; return d < 60e3 ? '刚刚在线' : d < 3600e3 ? `${Math.floor(d / 60e3)} 分钟前` : d < 86400e3 ? `${Math.floor(d / 3600e3)} 小时前` : `${Math.floor(d / 86400e3)} 天前`; };
  let lastUri = '';
  async function refresh() {
    try {
      const s = await api();
      $('offCard').hidden = s.enabled; $('onCard').hidden = !s.enabled; $('devCard').hidden = !s.enabled;
      if (!s.enabled) { if (!$('url').value) $('url').value = s.url; return; }
      if (s.uri !== lastUri) { lastUri = s.uri; $('qr').innerHTML = s.qr; } // the QR is an SVG produced by this server
      $('dot').className = 'dot' + (s.connected ? ' ok' : '');
      $('status').textContent = s.connected ? `「${s.hubName}」已连接中继，可以扫码` : '正在连接中继…';
      $('relayUrl').textContent = s.url;
      if (document.activeElement !== $('hubName')) $('hubName').value = s.hubName;
      const t = $('devices'); t.textContent = '';
      if (!s.devices.length) { const tr = t.insertRow(); tr.insertCell().textContent = '还没有手机配对'; tr.insertCell(); }
      for (const d of s.devices) { const tr = t.insertRow(); tr.insertCell().textContent = d.name; tr.insertCell().textContent = ago(d.lastSeen); }
      $('msg').textContent = '';
    } catch (e) { $('msg').textContent = '读取失败：' + e.message; }
  }
  $('enable').onclick = async () => { $('enable').disabled = true; try { await api({ action: 'enable', url: $('url').value.trim() }); } catch (e) { $('msg').textContent = e.message; } $('enable').disabled = false; refresh(); };
  $('disable').onclick = async () => { if (confirm('关闭后手机将收不到任何内容，确定吗？')) { await api({ action: 'disable' }).catch((e) => { $('msg').textContent = e.message; }); refresh(); } };
  $('rename').onclick = async () => { await api({ action: 'rename', hubName: $('hubName').value }).catch((e) => { $('msg').textContent = e.message; }); $('hubName').blur(); refresh(); };
  $('rotate').onclick = async () => { if (confirm('更换密钥后，所有已配对的手机都要重新扫码。继续吗？')) { await api({ action: 'rotate' }).catch((e) => { $('msg').textContent = e.message; }); refresh(); } };
  refresh(); setInterval(refresh, 4000);
})();
