'use strict';
const $ = (s) => document.querySelector(s);
let timer = null;
const openIds = new Set();
const openPlanIds = new Set();
const MAX_PENDING_MEMORY_OPS = 100;
const MAX_PENDING_MEMORY_BYTES = 2 * 1024 * 1024;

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
  refreshSecuritySessions();
  refreshAgents();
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
    if (r.data.agent_run) box.append(el('p', 'Specialist run: ' + r.data.agent_run.agent_type + ' · ' + r.data.agent_run.status + ' · run ' + r.data.agent_run.id, 'muted'));
    if (t.status === 'COMPLETED') {
      const evaluationBox = el('div');
      const evaluate = el('button', 'Run quality checks', 'secondary');
      evaluate.addEventListener('click', () => evaluateTask(id, evaluate, evaluationBox));
      box.append(evaluate, evaluationBox);
    }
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
    await refreshPlans();
    await refreshMemories();
    await refreshArtifacts();
    await refreshDiagnostics();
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


async function refreshPlans() {
  try {
    const r = await api('/api/plans?limit=10');
    if (!r.ok) {
      $('#plan-msg').textContent = 'Could not load plans (HTTP ' + r.status + ').';
      return;
    }
    renderPlans(r.data.plans || []);
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#plan-msg').textContent = 'Could not load plans; will retry.';
  }
}

async function loadPlanDetail(id, box) {
  try {
    const r = await api('/api/plans/' + encodeURIComponent(id));
    if (!r.ok) {
      box.textContent = 'Could not load plan details (HTTP ' + r.status + ').';
      return;
    }
    const plan = r.data.plan;
    box.replaceChildren();
    box.append(el('p', 'Goal: ' + plan.goal, 'muted'));
    box.append(el('p', 'Budget: ' + plan.budget.max_steps + ' steps · ' +
      plan.budget.max_input_bytes + ' input bytes · ' + plan.budget.max_output_bytes +
      ' output bytes · ' + plan.budget.max_execution_seconds + ' seconds', 'muted'));
    for (const step of plan.steps || []) {
      const item = el('article', undefined, 'plan-step');
      item.append(el('div', step.step_order + '. ' + step.id + ' — ' + step.tool_id + ' — ' + step.status, 'plan-step-title'));
      if ((step.depends_on || []).length) item.append(el('p', 'Depends on: ' + step.depends_on.join(', '), 'muted'));
      if (step.error_code) item.append(el('p', 'Error: ' + step.error_code, 'err'));
      if (step.result) item.append(el('pre', JSON.stringify(step.result, null, 2)));
      box.append(item);
    }
  } catch (e) {
    if (e.message !== 'unauthenticated') box.textContent = 'Could not load plan details.';
  }
}

function renderPlans(items) {
  const list = $('#plans');
  list.replaceChildren();
  $('#plan-msg').textContent = items.length
    ? items.length + ' recent plan(s). Only registered read-only tools can run.'
    : 'No plans yet. Create your first read-only plan above.';
  if (!items.length) {
    list.append(el('p', 'No plans saved yet.', 'muted'));
    return;
  }
  for (const plan of items) {
    const card = el('article', undefined, 'task');
    const head = el('div', undefined, 'row');
    head.append(el('h3', plan.goal), el('span', plan.status, 'badge ' + cls(plan.status)));
    card.append(head);
    card.append(el('p', plan.total_steps + ' step(s) · updated ' + fmt(plan.updated_at), 'muted'));
    const actions = el('div', undefined, 'row plan-actions');
    const inspect = el('button', openPlanIds.has(plan.id) ? 'Hide details' : 'Inspect', 'secondary');
    inspect.addEventListener('click', async () => {
      const box = card.querySelector('.plan-details');
      if (openPlanIds.has(plan.id)) {
        openPlanIds.delete(plan.id);
        box.replaceChildren();
        box.hidden = true;
        inspect.textContent = 'Inspect';
      } else {
        openPlanIds.add(plan.id);
        box.hidden = false;
        inspect.textContent = 'Hide details';
        await loadPlanDetail(plan.id, box);
      }
    });
    actions.append(inspect);
    if (plan.status === 'READY' || plan.status === 'PAUSED') {
      const run = el('button', 'Run safely');
      run.addEventListener('click', () => runPlan(plan.id, run));
      const cancel = el('button', 'Cancel', 'secondary');
      cancel.addEventListener('click', () => cancelPlan(plan.id, cancel));
      actions.append(run, cancel);
    }
    card.append(actions);
    const details = el('div', undefined, 'plan-details');
    details.hidden = !openPlanIds.has(plan.id);
    card.append(details);
    list.append(card);
    if (openPlanIds.has(plan.id)) loadPlanDetail(plan.id, details);
  }
}

async function createReadOnlyPlan() {
  const goal = $('#plan-goal').value.trim();
  const query = $('#plan-memory-query').value.trim();
  const msg = $('#plan-msg');
  if (!goal) {
    msg.textContent = 'Describe the outcome first.';
    return;
  }
  const steps = [
    { id: 'recent_tasks', tool_id: 'tasks.list', input: { limit: 10 } }
  ];
  if (query) {
    steps.push({
      id: 'confirmed_memories',
      tool_id: 'memories.search',
      input: { query: query, limit: 5 },
      depends_on: ['recent_tasks']
    });
  }
  $('#plan-create').disabled = true;
  try {
    const r = await api('/api/plans', {
      method: 'POST',
      body: JSON.stringify({ goal: goal, steps: steps })
    });
    if (!r.ok) {
      msg.textContent = 'Plan not saved: ' + ((r.data && r.data.error) || ('HTTP ' + r.status));
      return;
    }
    $('#plan-goal').value = '';
    $('#plan-memory-query').value = '';
    msg.textContent = 'Plan saved. Inspect the steps before running them.';
    await refreshPlans();
  } catch (e) {
    if (e.message !== 'unauthenticated') msg.textContent = 'Network error; plan was not confirmed.';
  } finally {
    $('#plan-create').disabled = false;
  }
}

async function runPlan(id, button) {
  button.disabled = true;
  try {
    const r = await api('/api/plans/' + encodeURIComponent(id) + '/run', { method: 'POST' });
    if (!r.ok) {
      $('#plan-msg').textContent = 'Plan run not accepted: ' + ((r.data && r.data.error) || ('HTTP ' + r.status));
      return;
    }
    const status = r.data.plan && r.data.plan.status;
    $('#plan-msg').textContent = status === 'COMPLETED'
      ? 'Read-only plan completed. Inspect each saved step result.'
      : 'Plan paused or stopped. Inspect its step status and safe error code.';
    await refreshPlans();
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#plan-msg').textContent = 'Network error; check the saved plan state before retrying.';
  } finally {
    button.disabled = false;
  }
}

async function cancelPlan(id, button) {
  button.disabled = true;
  try {
    const r = await api('/api/plans/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
    if (!r.ok) {
      $('#plan-msg').textContent = 'Plan not cancelled: ' + ((r.data && r.data.error) || ('HTTP ' + r.status));
      return;
    }
    $('#plan-msg').textContent = 'Plan cancelled.';
    await refreshPlans();
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#plan-msg').textContent = 'Network error; verify the plan status.';
  } finally {
    button.disabled = false;
  }
}

async function refreshSecuritySessions() {
  try {
    const r = await api('/api/security/sessions');
    if (!r.ok) {
      $('#security-msg').textContent = 'Could not load sessions (HTTP ' + r.status + ').';
      return;
    }
    const list = $('#sessions');
    list.replaceChildren();
    const items = r.data.sessions || [];
    $('#security-msg').textContent = items.length + ' active session(s), maximum 50 shown.';
    if (!items.length) {
      list.append(el('p', 'No active sessions.', 'muted'));
      return;
    }
    for (const session of items) {
      const row = el('div', undefined, 'session-row');
      row.append(
        el('span', session.current ? 'This device' : 'Other device', 'session-device'),
        el('span', 'Created ' + fmt(session.created_at) + ' · expires ' + fmt(session.expires_at), 'muted')
      );
      list.append(row);
    }
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#security-msg').textContent = 'Could not load sessions.';
  }
}

async function revokeAllSessions() {
  if (!window.confirm('Revoke every active session on every device? You will need to sign in again.')) return;
  $('#revoke-sessions').disabled = true;
  try {
    const r = await api('/api/security/sessions/revoke-all', { method: 'POST' });
    if (!r.ok) {
      $('#security-msg').textContent = 'Sessions were not revoked (HTTP ' + r.status + ').';
      return;
    }
    showLogin('All sessions were revoked. Sign in again.');
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#security-msg').textContent = 'Network error; session status was not confirmed.';
  } finally {
    $('#revoke-sessions').disabled = false;
  }
}


// IndexedDB cache + mutation outbox. The server remains authoritative.
let offlineDbPromise;
let memoryRows = [];
let artifactRows = [];
let agentProfiles = [];

function openOfflineDb() {
  if (offlineDbPromise) return offlineDbPromise;
  offlineDbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('indexeddb_unavailable'));
      return;
    }
    const request = indexedDB.open('aniket-personal-ai-os', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('memory_cache')) db.createObjectStore('memory_cache', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pending_ops')) db.createObjectStore('pending_ops', { keyPath: 'operation_id' });
      if (!db.objectStoreNames.contains('sync_conflicts')) db.createObjectStore('sync_conflicts', { keyPath: 'operation_id' });
      if (!db.objectStoreNames.contains('artifact_cache')) db.createObjectStore('artifact_cache', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexeddb_open_failed'));
  });
  return offlineDbPromise;
}

async function idbRequest(storeName, operation, value) {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const mode = operation === 'get' || operation === 'getAll' ? 'readonly' : 'readwrite';
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let request;
    if (operation === 'get') request = store.get(value);
    else if (operation === 'getAll') request = store.getAll();
    else if (operation === 'put') request = store.put(value);
    else if (operation === 'delete') request = store.delete(value);
    else if (operation === 'clear') request = store.clear();
    else { reject(new Error('unsupported_idb_operation')); return; }
    request.onerror = () => reject(request.error || new Error('indexeddb_request_failed'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error || new Error('indexeddb_transaction_failed'));
    transaction.onabort = () => reject(transaction.error || new Error('indexeddb_transaction_aborted'));
  });
}

const idbAll = (store) => idbRequest(store, 'getAll');
const idbGet = (store, key) => idbRequest(store, 'get', key);
const idbPut = (store, value) => idbRequest(store, 'put', value);
const idbDelete = (store, key) => idbRequest(store, 'delete', key);

function memoryPayload(memory) {
  return {
    kind: memory.kind,
    memory_key: memory.memory_key || null,
    content: memory.content,
    project_id: memory.project_id || null,
    source_ref: memory.source_ref || null,
    provenance: memory.provenance || 'USER',
    confidence: memory.confidence === undefined ? null : memory.confidence,
    status: memory.status || 'CONFIRMED'
  };
}

function checkPendingMemoryCapacity(remaining, operation) {
  const candidate = remaining.concat([operation]);
  const bytes = new TextEncoder().encode(JSON.stringify(candidate)).byteLength;
  if (candidate.length > MAX_PENDING_MEMORY_OPS || bytes > MAX_PENDING_MEMORY_BYTES) {
    throw new Error('offline_queue_limit_reached');
  }
}

async function enqueueMemoryUpsert(memory, baseVersion) {
  const pending = await idbAll('pending_ops');
  const previous = pending.filter((item) => item.memory_id === memory.id);
  let originalBase = baseVersion === undefined ? null : baseVersion;
  for (const item of previous) {
    if (item.base_version !== undefined) originalBase = item.base_version;
  }
  const operation = {
    operation_id: crypto.randomUUID(),
    action: 'UPSERT',
    memory_id: memory.id,
    base_version: originalBase,
    memory: memoryPayload(memory),
    created_at: Math.floor(Date.now() / 1000)
  };
  checkPendingMemoryCapacity(pending.filter((item) => item.memory_id !== memory.id), operation);
  for (const item of previous) await idbDelete('pending_ops', item.operation_id);
  await idbPut('pending_ops', operation);
  await idbPut('memory_cache', memory);
  return operation;
}

async function enqueueMemoryDelete(memory) {
  const pending = await idbAll('pending_ops');
  const previous = pending.filter((item) => item.memory_id === memory.id);
  if (previous.some((item) => item.action === 'UPSERT' && item.base_version === null)) {
    for (const item of previous) await idbDelete('pending_ops', item.operation_id);
    await idbDelete('memory_cache', memory.id);
    return null;
  }
  let baseVersion = memory.version;
  for (const item of previous) {
    if (item.base_version !== undefined) baseVersion = item.base_version;
  }
  const operation = {
    operation_id: crypto.randomUUID(),
    action: 'DELETE',
    memory_id: memory.id,
    base_version: baseVersion,
    created_at: Math.floor(Date.now() / 1000)
  };
  checkPendingMemoryCapacity(pending.filter((item) => item.memory_id !== memory.id), operation);
  for (const item of previous) await idbDelete('pending_ops', item.operation_id);
  await idbPut('pending_ops', operation);
  await idbDelete('memory_cache', memory.id);
  return operation;
}

async function syncPendingMemoryOps() {
  if (!navigator.onLine) {
    await updateMemoryConnection();
    return;
  }
  let pending;
  try { pending = (await idbAll('pending_ops')).sort((a, b) => a.created_at - b.created_at); }
  catch (e) {
    $('#memory-msg').textContent = 'Local offline storage is unavailable in this browser.';
    return;
  }
  if (!pending.length) {
    await updateMemoryConnection();
    return;
  }
  let applied = 0;
  let conflicts = 0;
  for (let start = 0; start < pending.length; start += 20) {
    const chunk = pending.slice(start, start + 20);
    let response;
    try {
      response = await api('/api/sync/memories', {
        method: 'POST',
        body: JSON.stringify({ operations: chunk })
      });
    } catch (e) {
      if (e.message !== 'unauthenticated') $('#memory-msg').textContent = 'Offline changes are safely queued; synchronization will retry.';
      break;
    }
    if (!response.ok) {
      $('#memory-msg').textContent = 'Sync paused (HTTP ' + response.status + '). Pending changes were retained.';
      break;
    }
    for (const result of response.data.results || []) {
      const operation = chunk.find((item) => item.operation_id === result.operation_id);
      if (!operation) continue;
      if (result.applied) {
        await idbDelete('pending_ops', operation.operation_id);
        if (operation.action === 'DELETE') {
          await idbDelete('memory_cache', operation.memory_id);
        } else {
          const cached = await idbGet('memory_cache', operation.memory_id);
          if (cached) {
            cached.version = result.version || cached.version;
            cached.updated_at = result.updated_at || cached.updated_at;
            await idbPut('memory_cache', cached);
          }
        }
        applied++;
      } else if (result.conflict) {
        const cached = await idbGet('memory_cache', operation.memory_id);
        await idbPut('sync_conflicts', {
          operation_id: operation.operation_id,
          operation: operation,
          local_memory: operation.action === 'UPSERT' ? (cached || operation.memory) : null,
          server_memory: result.server_memory || null,
          error: result.error || 'version_conflict',
          detected_at: Math.floor(Date.now() / 1000)
        });
        await idbDelete('pending_ops', operation.operation_id);
        if (result.server_memory) await idbPut('memory_cache', result.server_memory);
        conflicts++;
      } else {
        $('#memory-msg').textContent = 'One offline change needs attention (' + (result.error || 'unknown_error') + ').';
      }
    }
  }
  await updateMemoryConnection();
  if (applied || conflicts) {
    $('#memory-msg').textContent = applied + ' change(s) synchronized; ' + conflicts + ' conflict(s) need review.';
  }
  await renderMemoryConflicts();
}

async function updateMemoryConnection() {
  try {
    const pending = await idbAll('pending_ops');
    const conflicts = await idbAll('sync_conflicts');
    const online = navigator.onLine;
    $('#memory-connection').textContent = (online ? 'Online' : 'Offline') +
      ' · ' + pending.length + ' queued · ' + conflicts.length + ' conflicts';
    $('#memory-connection').className = 'badge ' + (online ? 'status-online' : 'status-offline');
  } catch (e) {
    $('#memory-connection').textContent = 'Offline storage unavailable';
    $('#memory-connection').className = 'badge status-warning';
  }
}

function filteredMemoryRows(rows) {
  const query = $('#memory-search').value.trim().toLowerCase();
  const kind = $('#memory-kind-filter').value;
  const status = $('#memory-status-filter').value;
  return rows.filter((memory) => {
    if (kind && memory.kind !== kind) return false;
    if (status && memory.status !== status) return false;
    if (query && ![memory.content, memory.memory_key, memory.source_ref].some((value) =>
      String(value || '').toLowerCase().includes(query))) return false;
    return true;
  });
}

function renderMemories(rows) {
  memoryRows = rows.slice();
  const list = $('#memories');
  list.replaceChildren();
  const filtered = filteredMemoryRows(rows);
  if (!filtered.length) {
    list.append(el('p', 'No matching memories. Create one above or change the filters.', 'muted'));
    return;
  }
  for (const memory of filtered) {
    const card = el('article', undefined, 'task memory-card');
    const head = el('div', undefined, 'row');
    head.append(el('h3', memory.memory_key || memory.kind), el('span', memory.status, 'badge'));
    card.append(head);
    card.append(el('p', memory.content, 'memory-content'));
    card.append(el('p', memory.kind + ' · revision ' + (memory.version || 1) +
      ' · updated ' + fmt(memory.updated_at), 'muted'));
    if (memory.source_ref) card.append(el('p', 'Source: ' + memory.source_ref, 'muted'));
    const actions = el('div', undefined, 'row');
    const edit = el('button', 'Edit');
    edit.addEventListener('click', () => editMemory(memory.id));
    const remove = el('button', 'Delete', 'secondary');
    remove.addEventListener('click', () => deleteMemoryOfflineFirst(memory.id));
    actions.append(edit, remove);
    card.append(actions);
    list.append(card);
  }
}

async function refreshMemories() {
  let rows;
  if (navigator.onLine) await syncPendingMemoryOps();
  if (navigator.onLine) {
    const params = new URLSearchParams({ limit: '50' });
    if ($('#memory-search').value.trim()) params.set('q', $('#memory-search').value.trim());
    if ($('#memory-kind-filter').value) params.set('kind', $('#memory-kind-filter').value);
    if ($('#memory-status-filter').value) params.set('status', $('#memory-status-filter').value);
    try {
      const r = await api('/api/memories?' + params.toString());
      if (r.ok) {
        rows = r.data.memories || [];
        for (const item of rows) await idbPut('memory_cache', item);
      }
    } catch (e) {
      if (e.message === 'unauthenticated') return;
    }
  }
  if (!rows) {
    try { rows = await idbAll('memory_cache'); }
    catch (e) {
      $('#memory-msg').textContent = 'This browser could not open IndexedDB. Memory tools require an online connection.';
      return;
    }
  }
  renderMemories(rows);
  await updateMemoryConnection();
}

function clearMemoryForm() {
  $('#memory-edit-id').value = '';
  $('#memory-base-version').value = '';
  $('#memory-form-title').textContent = 'Add a memory';
  $('#memory-key').value = '';
  $('#memory-kind').value = 'KNOWLEDGE';
  $('#memory-status').value = 'CONFIRMED';
  $('#memory-content').value = '';
  $('#memory-save').textContent = 'Save memory';
}

function editMemory(id) {
  const memory = memoryRows.find((item) => item.id === id);
  if (!memory) return;
  $('#memory-edit-id').value = memory.id;
  $('#memory-base-version').value = memory.version || 1;
  $('#memory-form-title').textContent = 'Edit memory';
  $('#memory-key').value = memory.memory_key || '';
  $('#memory-kind').value = memory.kind;
  $('#memory-status').value = memory.status;
  $('#memory-content').value = memory.content;
  $('#memory-save').textContent = 'Save changes';
  $('#memory-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function saveMemoryOfflineFirst() {
  const id = $('#memory-edit-id').value || crypto.randomUUID();
  const existing = memoryRows.find((item) => item.id === id);
  const content = $('#memory-content').value.trim();
  if (!content) { $('#memory-msg').textContent = 'Memory content is required.'; return; }
  const now = Math.floor(Date.now() / 1000);
  const memory = {
    id,
    project_id: existing ? existing.project_id : null,
    kind: $('#memory-kind').value,
    memory_key: $('#memory-key').value.trim() || null,
    content,
    source_ref: existing ? existing.source_ref : null,
    provenance: existing ? existing.provenance : 'USER',
    confidence: existing ? existing.confidence : null,
    status: $('#memory-status').value,
    version: existing ? (existing.version || 1) : 1,
    created_at: existing ? existing.created_at : now,
    updated_at: now
  };
  const baseVersion = existing ? Number($('#memory-base-version').value || existing.version || 1) : null;
  try {
    await enqueueMemoryUpsert(memory, baseVersion);
    clearMemoryForm();
    renderMemories(await idbAll('memory_cache'));
    $('#memory-msg').textContent = navigator.onLine ? 'Saved locally; synchronizing…' : 'Saved locally. It will sync when you reconnect.';
    if (navigator.onLine) await syncPendingMemoryOps();
    if (navigator.onLine) await refreshMemories();
  } catch (e) {
    $('#memory-msg').textContent = e.message === 'offline_queue_limit_reached'
      ? 'Offline queue is full. Reconnect and synchronize before adding more changes.'
      : 'Could not save to offline storage. No server change was attempted.';
  }
}

async function deleteMemoryOfflineFirst(id) {
  const memory = memoryRows.find((item) => item.id === id);
  if (!memory || !window.confirm('Delete this memory? The change will sync when online.')) return;
  try {
    await enqueueMemoryDelete(memory);
    renderMemories(await idbAll('memory_cache'));
    $('#memory-msg').textContent = navigator.onLine ? 'Delete queued; synchronizing…' : 'Delete queued locally for the next connection.';
    if (navigator.onLine) await syncPendingMemoryOps();
    if (navigator.onLine) await refreshMemories();
  } catch (e) {
    $('#memory-msg').textContent = e.message === 'offline_queue_limit_reached'
      ? 'Offline queue is full. Reconnect and synchronize before deleting more memories.'
      : 'Could not queue the delete locally.';
  }
}

async function renderMemoryConflicts() {
  let conflicts = [];
  try { conflicts = await idbAll('sync_conflicts'); } catch (e) { return; }
  const list = $('#memory-conflicts');
  list.replaceChildren();
  for (const conflict of conflicts) {
    const card = el('article', undefined, 'task');
    card.append(el('h3', 'Conflict · ' + conflict.error));
    card.append(el('p', 'A newer server revision exists. Nothing was overwritten.', 'muted'));
    if (conflict.server_memory) card.append(el('pre', 'Server version:\n' + conflict.server_memory.content));
    if (conflict.local_memory) card.append(el('pre', 'Your offline version:\n' + conflict.local_memory.content));
    const actions = el('div', undefined, 'row');
    const useServer = el('button', 'Use server version');
    useServer.addEventListener('click', async () => {
      if (conflict.server_memory) await idbPut('memory_cache', conflict.server_memory);
      else await idbDelete('memory_cache', conflict.operation.memory_id);
      await idbDelete('sync_conflicts', conflict.operation_id);
      renderMemories(await idbAll('memory_cache'));
      await renderMemoryConflicts();
      await updateMemoryConnection();
    });
    actions.append(useServer);
    if (conflict.local_memory && conflict.server_memory) {
      const keepLocal = el('button', 'Keep my version', 'secondary');
      keepLocal.addEventListener('click', async () => {
        const local = conflict.local_memory;
        local.version = conflict.server_memory.version;
        local.updated_at = Math.floor(Date.now() / 1000);
        await enqueueMemoryUpsert(local, Number(conflict.server_memory.version));
        await idbDelete('sync_conflicts', conflict.operation_id);
        await syncPendingMemoryOps();
        await refreshMemories();
      });
      actions.append(keepLocal);
    }
    if (conflict.operation.action === 'DELETE' && conflict.server_memory) {
      const confirmDelete = el('button', 'Confirm delete newer version', 'secondary');
      confirmDelete.addEventListener('click', async () => {
        await enqueueMemoryDelete(conflict.server_memory);
        await idbDelete('sync_conflicts', conflict.operation_id);
        await syncPendingMemoryOps();
        await refreshMemories();
      });
      actions.append(confirmDelete);
    }
    card.append(actions);
    list.append(card);
  }
  if (!conflicts.length) list.append(el('p', 'No synchronization conflicts.', 'muted'));
  await updateMemoryConnection();
}

async function exportAllMemories() {
  $('#memory-export').disabled = true;
  try {
    const all = [];
    let cursor = null;
    for (let page = 0; page < 50; page++) {
      const params = new URLSearchParams({ limit: '250' });
      if (cursor) params.set('cursor', cursor);
      const r = await api('/api/memories/export?' + params.toString());
      if (!r.ok) throw new Error('memory_export_http_' + r.status);
      all.push(...(r.data.memories || []));
      cursor = r.data.next_cursor;
      if (!cursor) break;
    }
    const bundle = {
      application: 'ANIKET PERSONAL AI OS',
      schema_version: 1,
      exported_at: new Date().toISOString(),
      records_exported: all.length,
      truncated_at_safety_limit: Boolean(cursor),
      memories: all
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = el('a', 'Download');
    anchor.href = url;
    anchor.download = 'aniket-memory-export-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#memory-msg').textContent = all.length + ' memory record(s) exported.' +
      (cursor ? ' Export reached the safety limit; run another paged export for the remainder.' : '');
  } catch (e) {
    if (e.message !== 'unauthenticated') $('#memory-msg').textContent = 'Export failed; no partial file was downloaded.';
  } finally {
    $('#memory-export').disabled = false;
  }
}

async function refreshArtifacts() {
  let items;
  if (navigator.onLine) {
    try {
      const r = await api('/api/artifacts?limit=100');
      if (!r.ok) { $('#artifact-msg').textContent = 'Could not load artifacts (HTTP ' + r.status + ').'; return; }
      items = r.data.artifacts || [];
      for (const item of items) await idbPut('artifact_cache', item);
    } catch (e) { if (e.message === 'unauthenticated') return; }
  }
  if (!items) {
    try { items = await idbAll('artifact_cache'); }
    catch (e) { $('#artifact-msg').textContent = 'Offline artifact cache is unavailable.'; return; }
  }
  artifactRows = items;
  if (!navigator.onLine) $('#artifact-msg').textContent = 'Offline: cached artifact metadata is visible, but content, edits and downloads require a connection.';
  const list = $('#artifacts');
  list.replaceChildren();
  if (!items.length) list.append(el('p', 'No artifacts yet.', 'muted'));
  for (const artifact of items) {
    const card = el('article', undefined, 'task');
    const row = el('div', undefined, 'row');
    row.append(el('h3', artifact.name), el('span', artifact.media_type, 'badge'));
    card.append(row);
    card.append(el('p', 'Version ' + artifact.version + ' · updated ' + fmt(artifact.updated_at), 'muted'));
    const actions = el('div', undefined, 'row');
    const download = el('button', 'Download', 'secondary');
    download.addEventListener('click', () => downloadArtifact(artifact.id));
    const edit = el('button', 'Edit', 'secondary');
    edit.addEventListener('click', () => editArtifact(artifact.id));
    const remove = el('button', 'Delete', 'secondary');
    remove.addEventListener('click', () => deleteArtifact(artifact.id));
    download.disabled = !navigator.onLine;
    edit.disabled = !navigator.onLine;
    remove.disabled = !navigator.onLine;
    actions.append(download, edit, remove);
    card.append(actions);
    list.append(card);
  }
}

function clearArtifactForm() {
  $('#artifact-edit-id').value = '';
  $('#artifact-base-version').value = '';
  $('#artifact-name').value = '';
  $('#artifact-type').value = 'text/markdown';
  $('#artifact-content').value = '';
  $('#artifact-save').textContent = 'Save artifact';
}

async function editArtifact(id) {
  try {
    const r = await api('/api/artifacts/' + encodeURIComponent(id));
    if (!r.ok) { $('#artifact-msg').textContent = 'Could not load artifact.'; return; }
    const item = r.data.artifact;
    $('#artifact-edit-id').value = item.id;
    $('#artifact-base-version').value = item.version;
    $('#artifact-name').value = item.name;
    $('#artifact-type').value = item.media_type;
    $('#artifact-content').value = item.content;
    $('#artifact-save').textContent = 'Update artifact';
    $('#artifact-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { if (e.message !== 'unauthenticated') $('#artifact-msg').textContent = 'Network error.'; }
}

async function saveArtifact() {
  const id = $('#artifact-edit-id').value;
  const payload = {
    name: $('#artifact-name').value.trim(),
    media_type: $('#artifact-type').value,
    content: $('#artifact-content').value,
    ...(id ? { expected_version: Number($('#artifact-base-version').value) } : {})
  };
  if (!payload.name || !payload.content) { $('#artifact-msg').textContent = 'Name and content are required.'; return; }
  if (!navigator.onLine) { $('#artifact-msg').textContent = 'Artifact content editing requires an online connection; this workspace caches metadata only.'; return; }
  $('#artifact-save').disabled = true;
  try {
    const r = await api(id ? '/api/artifacts/' + encodeURIComponent(id) : '/api/artifacts', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify(payload)
    });
    if (!r.ok) { $('#artifact-msg').textContent = 'Artifact not saved: ' + ((r.data && r.data.error) || ('HTTP ' + r.status)); return; }
    clearArtifactForm();
    $('#artifact-msg').textContent = id ? 'Artifact updated.' : 'Artifact saved.';
    await refreshArtifacts();
  } catch (e) { if (e.message !== 'unauthenticated') $('#artifact-msg').textContent = 'Network error; result not confirmed.'; }
  finally { $('#artifact-save').disabled = false; }
}

async function downloadArtifact(id) {
  try {
    const r = await api('/api/artifacts/' + encodeURIComponent(id));
    if (!r.ok) { $('#artifact-msg').textContent = 'Artifact not available.'; return; }
    const item = r.data.artifact;
    const blob = new Blob([item.content], { type: item.media_type });
    const url = URL.createObjectURL(blob);
    const anchor = el('a', 'Download');
    anchor.href = url;
    anchor.download = item.name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) { if (e.message !== 'unauthenticated') $('#artifact-msg').textContent = 'Download failed.'; }
}

async function deleteArtifact(id) {
  if (!window.confirm('Delete this artifact?')) return;
  try {
    const r = await api('/api/artifacts/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!r.ok) { $('#artifact-msg').textContent = 'Artifact not deleted (HTTP ' + r.status + ').'; return; }
    $('#artifact-msg').textContent = 'Artifact deleted.';
    await refreshArtifacts();
  } catch (e) { if (e.message !== 'unauthenticated') $('#artifact-msg').textContent = 'Network error.'; }
}

async function refreshAgents() {
  try {
    const r = await api('/api/agents');
    if (!r.ok) return;
    agentProfiles = (r.data.agents && r.data.agents.profiles) || [];
    const select = $('#agent-type');
    const current = select.value || 'general';
    select.replaceChildren();
    for (const profile of agentProfiles) {
      const option = el('option', profile.name);
      option.value = profile.id;
      select.append(option);
    }
    select.value = current;
  } catch (e) { /* registry is a non-blocking enhancement */ }
}

async function refreshAgentRuns() {
  try {
    const r = await api('/api/agents/runs?limit=10');
    if (!r.ok) return;
    const list = $('#agent-runs');
    if (!list) return;
    list.replaceChildren();
    const runs = r.data.runs || [];
    if (!runs.length) { list.append(el('p', 'No specialist runs yet.', 'muted')); return; }
    for (const run of runs) {
      const row = el('div', undefined, 'session-row');
      row.append(
        el('span', (run.task_title || run.task_id) + ' · ' + run.agent_type, 'session-device'),
        el('span', run.status, 'badge ' + cls(run.status))
      );
      list.append(row);
    }
  } catch (e) { /* diagnostics can still load independently */ }
}

async function refreshDiagnostics() {
  try {
    const [diagnostics, evaluations] = await Promise.all([
      api('/api/diagnostics'),
      api('/api/evaluations?limit=10')
    ]);
    if (!diagnostics.ok) { $('#diagnostics-msg').textContent = 'Diagnostics unavailable.'; return; }
    const root = $('#diagnostics');
    root.replaceChildren();
    const data = diagnostics.data.diagnostics.stores || {};
    for (const [name, rows] of Object.entries(data)) {
      const count = Array.isArray(rows) && rows.length && rows[0].count !== undefined
        ? rows.reduce((sum, row) => sum + Number(row.count || 0), 0)
        : Array.isArray(rows) ? rows.reduce((sum, row) => sum + Number(row.count || 0), 0) : 0;
      const line = el('p', name.replace(/_/g, ' ') + ': ' + count, 'muted');
      root.append(line);
    }
    $('#diagnostics-msg').textContent = 'Aggregate-only status snapshot · ' + fmt(diagnostics.data.diagnostics.generated_at);
    const evaluationList = $('#evaluations');
    evaluationList.replaceChildren();
    if (evaluations.ok) {
      const items = evaluations.data.evaluations || [];
      evaluationList.append(el('h3', 'Recent task evaluations'));
      if (!items.length) evaluationList.append(el('p', 'No evaluations yet. Open a completed task and run a check.', 'muted'));
      for (const item of items) {
        evaluationList.append(el('p', item.status + ' · ' + item.score + '/100 · ' + item.task_id + ' · ' + fmt(item.created_at), 'muted'));
      }
    }
    await refreshAgentRuns();
  } catch (e) { if (e.message !== 'unauthenticated') $('#diagnostics-msg').textContent = 'Diagnostics unavailable.'; }
}

async function evaluateTask(id, button, output) {
  button.disabled = true;
  try {
    const r = await api('/api/evaluations/tasks/' + encodeURIComponent(id), { method: 'POST' });
    if (!r.ok) { output.textContent = 'Evaluation failed (HTTP ' + r.status + ').'; return; }
    const result = r.data.evaluation;
    output.textContent = 'Deterministic check: ' + result.status + ' · ' + result.score + '/100. This does not verify factual correctness.';
    for (const check of result.checks || []) {
      output.append(el('p', (check.passed ? 'PASS ' : 'CHECK ') + check.id + ' — ' + check.detail, 'muted'));
    }
    await refreshDiagnostics();
  } catch (e) { if (e.message !== 'unauthenticated') output.textContent = 'Evaluation unavailable.'; }
  finally { button.disabled = false; }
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
    const r = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ title: title, prompt: prompt, agent_type: $('#agent-type').value || 'general' }) });
    if (!r.ok) { msg.textContent = 'Not created (HTTP ' + r.status + ').'; return; }
    $('#title').value = ''; $('#prompt').value = '';
    msg.textContent = 'Saved as ' + r.data.status + ' · ' + r.data.agent_type + (r.data.dispatched ? '.' : ' (queue send pending; recovery will retry).');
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
$('#plan-refresh').addEventListener('click', refreshPlans);
$('#plan-create').addEventListener('click', createReadOnlyPlan);
$('#session-refresh').addEventListener('click', refreshSecuritySessions);
$('#revoke-sessions').addEventListener('click', revokeAllSessions);

$('#memory-save').addEventListener('click', saveMemoryOfflineFirst);
$('#memory-cancel').addEventListener('click', clearMemoryForm);
$('#memory-refresh').addEventListener('click', refreshMemories);
$('#memory-export').addEventListener('click', exportAllMemories);
$('#memory-search').addEventListener('input', () => renderMemories(memoryRows));
$('#memory-kind-filter').addEventListener('change', () => renderMemories(memoryRows));
$('#memory-status-filter').addEventListener('change', () => renderMemories(memoryRows));
$('#artifact-refresh').addEventListener('click', refreshArtifacts);
$('#artifact-save').addEventListener('click', saveArtifact);
$('#diagnostics-refresh').addEventListener('click', refreshDiagnostics);
window.addEventListener('online', async () => {
  await syncPendingMemoryOps();
  await refreshMemories();
  await refreshArtifacts();
});
window.addEventListener('offline', updateMemoryConnection);

document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden) refresh(); });

api('/api/tasks').then(() => showApp()).catch(() => {});
