const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => new Date(d).toLocaleString();
let token = localStorage.getItem('token'), charts = [], map;
const api = async (url, opts = {}) => {
  opts.headers = { ...(opts.headers || {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) };
  const r = await fetch(url, opts), j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
};

// tabs
document.querySelectorAll('nav button').forEach(b => b.onclick = () => {
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach(t => t.hidden = t.id !== b.dataset.tab);
  if (b.dataset.tab === 'staff' && token) enter();
});

// submit
api('/api/categories').then(c => $('cat').innerHTML = c.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join(''));
$('desc').oninput = () => $('count').textContent = `${$('desc').value.trim().length} / 15 minimum characters`;
$('anon').onchange = () => { $('email').disabled = $('anon').checked; if ($('anon').checked) $('email').value = ''; };
const getPos = () => new Promise(res => navigator.geolocation ? navigator.geolocation.getCurrentPosition(p => res(p.coords), () => res(null), { timeout: 8000 }) : res(null));
$('form').onsubmit = async e => {
  e.preventDefault(); $('err').textContent = '';
  if ($('desc').value.trim().length < 15) return $('err').textContent = 'Describe the problem in at least 15 characters.';
  if ($('email').value && !/^\S+@\S+\.\S+$/.test($('email').value)) return $('err').textContent = 'Enter a valid email address.';
  const f = $('media').files[0];
  if (f && f.size > 5 * 1024 * 1024) return $('err').textContent = 'The file must be under 5 MB.';
  const fd = new FormData();
  fd.append('category_id', $('cat').value); fd.append('description', $('desc').value); fd.append('email', $('email').value);
  fd.append('anonymous', $('anon').checked); if (f) fd.append('media', f);
  if ($('geo').checked) { const p = await getPos(); if (p) { fd.append('lat', p.latitude); fd.append('lng', p.longitude); } else $('err').textContent = 'Location unavailable; submitting without it.'; }
  try { const r = await api('/api/complaints', { method: 'POST', body: fd }); $('tid').textContent = r.tracking_id; $('done').hidden = false; $('form').reset(); $('form').hidden = true; }
  catch (x) { $('err').textContent = x.message; }
};

// track
$('tform').onsubmit = async e => { e.preventDefault(); showTrack($('tin').value); };
async function showTrack(id) {
  $('terr').textContent = ''; $('tres').innerHTML = '';
  try {
    const c = await api('/api/track/' + encodeURIComponent(id.trim()));
    const done = ['Resolved', 'Closed'].includes(c.status);
    $('tres').innerHTML = `<div class="panel"><h3>${esc(c.tracking_id)}</h3>
      <p><strong class="${c.status.split(' ')[0]}">${esc(c.status)}</strong> &middot; ${esc(c.category)} &middot; ${esc(c.department)} &middot; ${esc(c.priority)} priority</p>
      <p>Respond by ${fmt(c.due_at)}${c.escalated ? ' (escalated)' : ''}</p>
      <ul class="timeline">${c.events.map(x => `<li><strong>${esc(x.action)}</strong> <small>${fmt(x.at)}</small><br>${esc(x.note)}</li>`).join('')}</ul>
      ${c.payments.map(p => `<p>${p.type === 'fee' ? 'Priority fee' : 'Fine'}: Rs ${(p.amount / 100).toFixed(2)} (${esc(p.status)})${p.type === 'fine' && p.status === 'pending' ? ` <a href="${esc(p.url)}">Pay now</a>` : ''}</p>`).join('')}
      ${!done && c.status !== 'Rejected' && !c.payments.some(p => p.type === 'fee' && p.status === 'paid') ? `<button class="primary" id="exp">Pay Rs ${c.fee_amount / 100} for priority handling</button><p id="exerr" class="err"></p>` : ''}
      ${done && !c.feedback ? `<h3>How did we do?</h3><div class="stars" id="stars">${[1, 2, 3, 4, 5].map(n => `<button data-n="${n}" aria-label="${n} stars">&#9733;</button>`).join('')}</div>
        <label>Comment <textarea id="fbc" rows="2"></textarea></label><p id="fberr" class="err"></p>` : ''}
      ${c.feedback ? `<p>Thanks for your rating: ${c.feedback.rating}/5.</p>` : ''}</div>`;
    if ($('exp')) $('exp').onclick = async () => {
      try { location.href = (await api(`/api/track/${c.tracking_id}/expedite`, { method: 'POST' })).url; } catch (x) { $('exerr').textContent = x.message; }
    };
    document.querySelectorAll('#stars button').forEach(b => b.onclick = async () => {
      document.querySelectorAll('#stars button').forEach(x => x.classList.toggle('on', +x.dataset.n <= +b.dataset.n));
      try { await api(`/api/track/${c.tracking_id}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating: b.dataset.n, comment: $('fbc').value }) }); showTrack(c.tracking_id); }
      catch (x) { $('fberr').textContent = x.message; }
    });
  } catch (x) { $('terr').textContent = x.message; }
}

// staff
$('lform').onsubmit = async e => {
  e.preventDefault(); $('lerr').textContent = '';
  try {
    await doLogin($('le').value, $('lp').value);
  } catch (x) { $('lerr').textContent = x.message; }
};
async function doLogin(email, password) {
  const r = await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  token = r.token; localStorage.setItem('token', token); localStorage.setItem('name', r.name); localStorage.setItem('role', r.role);
  if (r.role === 'citizen' && !$('email').value) $('email').value = email;
  enter();
}
function enter() { $('login').hidden = true; if (localStorage.getItem('role') === 'citizen') showMine(); else loadDash(); }
$('rform').onsubmit = async e => {
  e.preventDefault(); $('rerr').textContent = '';
  try {
    await api('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('rn').value, email: $('re').value, password: $('rp').value }) });
    await doLogin($('re').value, $('rp').value);
  } catch (x) { $('rerr').textContent = x.message; }
};
async function showMine() {
  $('dash').hidden = true; $('mine').hidden = false;
  try {
    const rows = await api('/api/my/complaints');
    $('mylist').innerHTML = '<tr><th>ID</th><th>Category</th><th>Complaint</th><th>Status</th><th></th></tr>' +
      (rows.map(c => `<tr><td>${esc(c.tracking_id)}</td><td>${esc(c.category)}</td><td>${esc(c.description)}</td><td>${esc(c.status)}</td><td class="act"><button data-t="${esc(c.tracking_id)}">View</button></td></tr>`).join('')
        || '<tr><td colspan="5">You have not filed a complaint while signed in yet.</td></tr>');
    document.querySelectorAll('#mylist button').forEach(b => b.onclick = () => { document.querySelector('[data-tab=track]').click(); $('tin').value = b.dataset.t; showTrack(b.dataset.t); });
  } catch { $('out').click(); }
}
$('out2').onclick = () => $('out').click();
$('out').onclick = () => { localStorage.clear(); token = null; $('dash').hidden = true; $('mine').hidden = true; $('login').hidden = false; };
$('filter').onchange = loadList;
async function loadDash() {
  $('login').hidden = true; $('dash').hidden = false; $('who').textContent = 'Signed in: ' + localStorage.getItem('name');
  try { await loadList(); await loadStats(); } catch { $('out').click(); }
}
async function loadStats() {
  const a = await api('/api/staff/analytics'); charts.forEach(c => c.destroy()); charts = [];
  const mk = (id, type, d) => charts.push(new Chart($(id), { type, data: { labels: d.map(x => x.label), datasets: [{ data: d.map(x => x.n), backgroundColor: ['#14284b', '#1f4e8c', '#c8a24a', '#6b7fa3', '#a4262c', '#1e6b3a'] }] }, options: { plugins: { legend: { display: type === 'doughnut' } } } }));
  mk('c1', 'doughnut', a.byStatus); mk('c2', 'bar', a.byCategory); mk('c3', 'bar', a.byMonth);
  $('dept').innerHTML = '<tr><th>Department</th><th>Total</th><th>Resolved</th><th>SLA breaches</th><th>Avg hours</th><th>Rating</th></tr>' +
    a.dept.map(d => `<tr><td>${esc(d.label)}</td><td>${d.total}</td><td>${d.resolved}</td><td>${d.breached}</td><td>${d.avg_hours ?? '-'}</td><td>${d.rating ?? '-'}</td></tr>`).join('');
  if (map) map.remove(); map = L.map('map').setView(a.points[0] ? [a.points[0].lat, a.points[0].lng] : [26.9124, 75.7873], 11);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap' }).addTo(map);
  a.points.forEach(p => L.circleMarker([p.lat, p.lng], { color: p.priority === 'High' ? '#a4262c' : '#1f4e8c' }).addTo(map).bindPopup(esc(p.tracking_id)));
}
async function loadList() {
  const rows = await api('/api/staff/complaints?status=' + encodeURIComponent($('filter').value));
  $('list').innerHTML = '<tr><th>ID</th><th>Complaint</th><th>Dept</th><th>Priority</th><th>Status</th><th>Due</th><th>Action</th></tr>' +
    (rows.map(c => `<tr><td>${esc(c.tracking_id)}<br><small>${esc(c.channel)}</small></td><td>${esc(c.description.slice(0, 110))}</td><td>${esc(c.department)}</td>
      <td><span class="tag ${c.priority}">${c.priority}</span></td><td><span class="${c.status.split(' ')[0]}">${esc(c.status)}</span></td><td>${fmt(c.due_at)}</td>
      <td class="act">${['Resolved', 'Closed', 'Rejected'].includes(c.status) ? '' : `<button data-id="${c.id}" data-s="In Progress">Start</button> <button data-id="${c.id}" data-s="Resolved">Resolve</button> <button data-id="${c.id}" data-s="Rejected">Reject</button> <button data-id="${c.id}" data-s="Fine">Fine</button>`}</td></tr>`).join('') || '<tr><td colspan="7">No complaints match this filter.</td></tr>');
  document.querySelectorAll('#list .act button').forEach(b => b.onclick = async () => {
    const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (b.dataset.s === 'Fine') {
      const amount = prompt('Fine amount in Rs:'); if (!(+amount > 0)) return;
      const reason = prompt('Reason for the fine:'); if (!reason) return;
      try { const r = await api(`/api/staff/complaints/${b.dataset.id}/fine`, json({ amount, reason })); prompt('Fine created. Payment link for the citizen:', r.url); loadDash(); }
      catch (x) { alert(x.message); }
      return;
    }
    const note = prompt('Add a note for the citizen (optional):'); if (note === null) return;
    const in_favor = b.dataset.s === 'Resolved' && confirm("Resolved in the citizen's favor? Any paid priority fee will be refunded automatically.");
    try {
      await api('/api/staff/complaints/' + b.dataset.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: b.dataset.s, note, in_favor }) });
      loadDash();
    } catch (x) { alert(x.message); }
  });
}
// return from Stripe Checkout
const qs = new URLSearchParams(location.search), back = qs.get('paid') || qs.get('track');
if (back) { document.querySelector('[data-tab=track]').click(); $('tin').value = back; showTrack(back); }
