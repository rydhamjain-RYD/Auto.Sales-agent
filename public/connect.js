// Skills & Connectors panel + desktop alerts.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (url, opts = {}) => {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
};
const toast = (m) => alert(m);

let connTab = 'connectors';
const openConn = new Set();
const PILL = { connected: 'Connected', setup: 'Needs setup', error: 'Problem', off: 'Off', browser: 'This browser', planned: 'Coming later' };

async function renderConnectors() {
  const { connectors, planned } = await api('/api/connectors');
  const groups = {};
  for (const c of connectors) (groups[c.category] ||= []).push(c);
  let html = '';
  for (const [cat, list] of Object.entries(groups)) {
    html += `<div class="conn-group"><h4>${esc(cat)}</h4>`;
    for (const c of list) {
      const st = c.browser ? desktopStatus() : c.status;
      const open = openConn.has(c.id);
      const expandable = c.fields.length || c.browser || c.canTest;
      html += `<div class="conn" data-conn="${c.id}">
        <div class="conn-top" ${expandable ? `data-toggle="${c.id}"` : ''}><b>${esc(c.name)}</b><span class="pill ${st.state}">${PILL[st.state] || st.state}</span><span>${expandable ? (open ? '▴' : '▾') : ''}</span></div>
        <p class="conn-desc">${esc(c.desc)}</p>
        <div class="conn-detail">${esc(st.detail || '')}</div>
        ${open ? connForm(c) : ''}
      </div>`;
    }
    html += '</div>';
  }
  html += `<div class="conn-group"><h4>Coming later</h4>${planned.map((p) => `<div class="conn"><div class="conn-top"><b>${esc(p.name)}</b><span class="pill planned">Coming later</span></div><p class="conn-desc">${esc(p.desc)}</p></div>`).join('')}</div>`;
  $('#conn-body').innerHTML = html;
}

function connForm(c) {
  if (c.browser) {
    const on = 'Notification' in window && Notification.permission === 'granted';
    return `<div class="conn-form"><div class="row"><button class="primary" data-desktop>${on ? 'Send a test alert' : 'Turn on desktop alerts'}</button></div></div>`;
  }
  const pair = c.extra?.pairCode ? `<p>Then send this code to your bot in Telegram:<br><span class="pair">${esc(c.extra.pairCode)}</span></p>` : '';
  return `<form class="conn-form" data-form="${c.id}">
    ${c.help.length ? `<ol>${c.help.map((h) => `<li>${esc(h)}</li>`).join('')}</ol>` : ''}
    ${c.fields.map((f) => `<label>${esc(f.label)}${f.secret && f.set ? ' <i>(saved; leave blank to keep)</i>' : ''}
      <input name="${f.key}" type="${f.secret ? 'password' : 'text'}" autocomplete="off" value="${esc(f.value || '')}" placeholder="${esc(f.secret && f.set ? '••••••••' : f.placeholder || '')}"></label>`).join('')}
    ${pair}
    <div class="row">
      ${c.fields.length ? '<button class="primary" data-save>Save &amp; connect</button>' : ''}
      ${c.canTest ? '<button type="button" data-test>Test</button>' : ''}
      ${c.fields.some((f) => f.set) && !['stock_list', 'price_list', 'gemini'].includes(c.id) ? '<button type="button" data-disconnect>Disconnect</button>' : ''}
    </div></form>`;
}

async function renderSkills() {
  const skills = await api('/api/skills');
  $('#conn-body').innerHTML = '<p class="hintline">Core skills run the sales flow and are always on. Switch the others on or off any time; changes apply to the next message.</p>'
    + skills.map((s) => `<div class="skill"><div><b>${esc(s.name)}</b>${s.core ? ' <span class="pill off">core</span>' : ''}<small>${esc(s.desc)}</small></div>
      <label class="switch"><input type="checkbox" data-skill="${s.id}" ${s.on ? 'checked' : ''} ${s.core ? 'disabled' : ''}><span></span></label></div>`).join('');
}

const renderConn = () => (connTab === 'skills' ? renderSkills() : renderConnectors());
$('#btn-connect').addEventListener('click', async () => { await renderConn(); $('#dlg-conn').showModal(); });
$('#conn-close').addEventListener('click', () => $('#dlg-conn').close());
document.querySelectorAll('[data-ct]').forEach((b) => b.addEventListener('click', () => {
  connTab = b.dataset.ct;
  document.querySelectorAll('[data-ct]').forEach((x) => x.classList.toggle('active', x === b));
  renderConn();
}));

$('#conn-body').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-toggle]');
  if (t) { const id = t.dataset.toggle; if (openConn.has(id)) openConn.delete(id); else openConn.add(id); return renderConnectors(); }
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.hasAttribute('data-desktop')) {
    if (!('Notification' in window)) return toast('This browser does not support desktop alerts');
    if (Notification.permission !== 'granted') await Notification.requestPermission();
    if (Notification.permission === 'granted') new Notification('Auto.Sales', { body: 'Desktop alerts are on 🔔' });
    return renderConnectors();
  }
  const form = btn.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const id = form.dataset.form;
  btn.disabled = true;
  try {
    if (btn.hasAttribute('data-save')) {
      const values = Object.fromEntries(new FormData(form).entries());
      const r = await api(`/api/connectors/${id}/config`, { method: 'POST', body: values });
      if (r.status.state === 'error') toast(`Saved, but: ${r.status.detail}`);
    } else if (btn.hasAttribute('data-test')) {
      toast((await api(`/api/connectors/${id}/test`, { method: 'POST' })).message);
    } else if (btn.hasAttribute('data-disconnect')) {
      if (confirm('Remove the saved keys for this connector?')) await api(`/api/connectors/${id}/disconnect`, { method: 'POST' });
    }
  } catch (err) { toast(err.message); }
  btn.disabled = false;
  renderConnectors();
});

$('#conn-body').addEventListener('change', async (e) => {
  const s = e.target.closest('[data-skill]');
  if (!s) return;
  try { await api(`/api/skills/${s.dataset.skill}`, { method: 'POST', body: { on: s.checked } }); } catch (err) { toast(err.message); }
  renderSkills();
});

// ---------- desktop alerts ----------
function desktopStatus() {
  if (!('Notification' in window)) return { state: 'off', detail: 'Not supported in this browser' };
  if (Notification.permission === 'granted') return { state: 'connected', detail: 'On in this browser' };
  if (Notification.permission === 'denied') return { state: 'error', detail: 'Blocked. Allow notifications for this site in the browser settings' };
  return { state: 'setup', detail: 'Click to turn on' };
}
let lastOwnerTyped = 0;
$('#owner-form').addEventListener('submit', () => { lastOwnerTyped = Date.now(); }, true);
const alerts = new EventSource('/api/events');
alerts.onmessage = (e) => {
  const ev = JSON.parse(e.data);
  if (ev.type !== 'message' || ev.channel !== 'owner' || ev.sender !== 'agent') return;
  if (!('Notification' in window) || Notification.permission !== 'granted' || Date.now() - lastOwnerTyped < 4000) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  new Notification('Auto.Sales', { body: ev.kind === 'approval' ? '🧾 A quotation is waiting for your approval' : '🔔 New alert in Auto.Sales Admin', tag: `owner-${ev.id}` });
};
