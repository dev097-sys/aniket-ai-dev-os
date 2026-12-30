'use strict';
const $ = (s) => document.querySelector(s);
let timer = null;
const openIds = new Set();

function fmt(sec) { return sec ? new Date(sec * 1000).toLocaleString() : '-'; }
function cls(s) { return 's-' + String(s || '').replace(/[^A-Z_]/g, ''); }
function el(tag, text, className) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
}

function showLogin(msg) {
  clearInterval(timer); timer = null;
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-msg').textContent = msg || '';
}
function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  refresh();
  if (!timer) timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}

async function api(path, opts) {
  const o = Object.assign({ cache: 'no-store', credentials: 'same-origin', headers: {} }, opts || {});
  if (o.body) o.headers['Content-Type'] = 'application/json';
  const r = await fetch(path, o);
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  if (r.status === 401) { showLogin('Please log in.'); throw new Error('unauthenticated'); }
  return { ok: r.ok, status: r.status, data: data };
}

async function loadDetail(id, box) {
  try {
    const r = await api('/api/tasks/' + encodeURIComponent(id));
    if (!r.ok) { box.textContent = 'Could not load details (HTTP ' + r.status + ').'; return; }
    const t = r.data.task;
    box.replaceChildren();
    box.append(el('p', 'Attempts: ' + t.attempt_count + ' | Started: ' + fmt(t.started_at) + ' | Completed: ' + fmt(t.completed_at), 'muted'));
    box.append(el('p', 'Prompt:', 'muted'), el('pre', t.prompt));
    if (t.output_text) box.append(el('p', 'Output:', 'muted'), el('pre', t.output_text));
    if (t.error_code || t.error_message) box.append(el('p', 'Error: ' + (t.error_code || '') + ' ' + (t.error_message || ''), 'err'));
    box.append(el('p', 'Events (newest first):', 'muted'));
    for (const ev of r.data.events || []) {
      box.append(el('p', fmt(ev.created_at) + '  ' + ev.event_type, 'muted'));
    }
  } catch (e) { if (e.message !== 'unauthenticated') box.textContent = 'Could not load details.'; }
}

function renderTasks(tasks) {
  const list = $('#tasks');
  list.replaceChildren();
  if (!tasks.length) list.append(el('p', 'No tasks yet.', 'muted'));
  for (const t of tasks) {
    const card = el('article', undefined, 'task');
    const head = el('div', undefined, 'row');
    head.append(el('h3', t.title), el('span', t.status, 'badge ' + cls(t.status)));
    card.append(head);
    card.append(el('p', 'Created ' + fmt(t.created_at) + ' | priority ' + t.priority + ' | ' + t.agent_type, 'muted'));
    if (t.error_code) card.append(el('p', 'Error: ' + t.error_code, 'err'));
    if (t.output_text) card.append(el('pre', t.output_text));
    const box = el('div');
    const btn = el('button', openIds.has(t.id) ? 'Hide details' : 'Details', 'secondary');
    btn.addEventListener('click', () => {
      if (openIds.has(t.id)) { openIds.delete(t.id); box.replaceChildren(); btn.textContent = 'Details'; }
      else { openIds.add(t.id); btn.textContent = 'Hide details'; loadDetail(t.id, box); }
    });
    card.append(btn, box);
    list.append(card);
    if (openIds.has(t.id)) loadDetail(t.id, box);
  }
}

async function refresh() {
  try {
    const r = await api('/api/tasks');
    if (!r.ok) { $('#list-msg').textContent = 'Could not load tasks (HTTP ' + r.status + ').'; return; }
    $('#list-msg').textContent = 'Updated ' + new Date().toLocaleTimeString();
    renderTasks(r.data.tasks || []);
    await refreshApprovals();
  } catch (e) { if (e.message !== 'unauthenticated') $('#list-msg').textContent = 'Network error; will retry.'; }
}


async function refreshApprovals() {
  try {
    const r = await api('/api/approvals?status=PENDING');
    if (!r.ok) {
      $('#approval-msg').textContent = 'Could not load approvals (HTTP ' + r.status + ').';
      return;
    }
    renderApprovals(r.data.approvals || []);
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#approval-msg').textContent = 'Could not load approvals; will retry.';
  }
}

function renderApprovals(items) {
  const list = $('#approvals');
  list.replaceChildren();
  $('#approval-msg').textContent = items.length
    ? items.length + ' action(s) waiting for your decision.'
    : 'No pending actions.';
  if (!items.length) {
    list.append(el('p', 'Nothing needs your approval right now.', 'muted'));
    return;
  }
  for (const item of items) {
    const card = el('article', undefined, 'task');
    const heading = el('div', undefined, 'row');
    heading.append(el('h3', item.action_type), el('span', item.status, 'badge'));
    card.append(heading);
    card.append(el('p', item.category + ' | Task: ' + (item.task_title || item.task_id), 'muted'));
    card.append(el('p', item.summary));
    card.append(el('p', 'Expires ' + fmt(item.expires_at), 'muted'));
    const actions = el('div', undefined, 'row');
    const approve = el('button', 'Approve');
    const reject = el('button', 'Reject', 'secondary');
    approve.addEventListener('click', () => decideApproval(item.id, 'APPROVE', approve, reject));
    reject.addEventListener('click', () => decideApproval(item.id, 'REJECT', approve, reject));
    actions.append(approve, reject);
    card.append(actions);
    list.append(card);
  }
}

async function decideApproval(id, decision, approveButton, rejectButton) {
  approveButton.disabled = true;
  rejectButton.disabled = true;
  try {
    const r = await api('/api/approvals/' + encodeURIComponent(id), {
      method: 'POST',
      body: JSON.stringify({ decision: decision })
    });
    if (!r.ok) {
      $('#approval-msg').textContent = r.data && r.data.error
        ? 'Decision not saved: ' + r.data.error
        : 'Decision not saved (HTTP ' + r.status + ').';
      return;
    }
    $('#approval-msg').textContent = 'Decision recorded. The approved task is queued for safe continuation; this worker cannot execute external actions yet.';
    await refreshApprovals();
    refresh();
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#approval-msg').textContent = 'Network error; decision was not confirmed.';
  } finally {
    approveButton.disabled = false;
    rejectButton.disabled = false;
  }
}

async function login() {
  const pw = $('#password').value;
  if (!pw) return;
  $('#login-msg').textContent = 'Checking...';
  try {
    const r = await fetch('/api/login', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
    $('#password').value = '';
    if (r.ok) { $('#login-msg').textContent = ''; showApp(); }
    else if (r.status === 429) $('#login-msg').textContent = 'Too many attempts. Wait and try again.';
    else $('#login-msg').textContent = 'Login failed.';
  } catch (e) { $('#login-msg').textContent = 'Network error.'; }
}

async function createTask() {
  const title = $('#title').value.trim();
  const prompt = $('#prompt').value.trim();
  const msg = $('#task-msg');
  if (!title || !prompt) { msg.textContent = 'Enter a title and instructions.'; return; }
  $('#submit').disabled = true;
  try {
    const r = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ title: title, prompt: prompt }) });
    if (!r.ok) { msg.textContent = 'Not created (HTTP ' + r.status + ').'; return; }
    $('#title').value = ''; $('#prompt').value = '';
    msg.textContent = 'Saved as ' + r.data.status + (r.data.dispatched ? '.' : ' (queue send pending; recovery will retry).');
    refresh();
  } catch (e) { if (e.message !== 'unauthenticated') msg.textContent = 'Network error.'; }
  finally { $('#submit').disabled = false; }
}

async function logout() {
  try { await api('/api/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
  showLogin('Logged out.');
}

$('#login-btn').addEventListener('click', login);
$('#password').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
$('#submit').addEventListener('click', createTask);
$('#logout').addEventListener('click', logout);
$('#refresh').addEventListener('click', refresh);
$('#approval-refresh').addEventListener('click', refreshApprovals);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden) refresh(); });

api('/api/tasks').then(() => showApp()).catch(() => {});
