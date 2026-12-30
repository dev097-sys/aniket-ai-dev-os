let isAuthenticated = false;
let selectedTaskId = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function setVisible(selector, visible) {
  document.querySelector(selector).hidden = !visible;
}

async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body) headers.set('Content-Type', 'application/json');
  return fetch(path, { ...options, headers, credentials: 'same-origin', cache: 'no-store' });
}

async function checkHealth() {
  const healthEl = document.querySelector('#health');
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    healthEl.textContent = `API: ${data.status} · ${data.mode}`;
  } catch {
    healthEl.textContent = 'API: unavailable';
  }
}

function renderTasks(tasks) {
  const container = document.querySelector('#tasks-list');
  container.replaceChildren();
  if (!tasks.length) {
    container.append(el('p', 'muted', 'No tasks yet.'));
    return;
  }

  for (const task of tasks) {
    const card = el('article', 'card');
    card.append(el('h3', '', task.title));
    card.append(el('p', 'muted', `Status: ${task.status} · Priority: ${task.priority} · Attempts: ${task.attempt_count}`));
    card.append(el('pre', '', task.output_text || task.error_message || task.prompt));

    const row = el('div', 'actions-inline');
    const inspectBtn = el('button', 'secondary', 'Inspect');
    inspectBtn.type = 'button';
    inspectBtn.addEventListener('click', () => loadTaskDetail(task.id));
    row.append(inspectBtn);

    if (['CREATED', 'QUEUED', 'RETRY_PENDING', 'WAITING_FOR_APPROVAL', 'WAITING_FOR_INPUT', 'WAITING_FOR_PROVIDER'].includes(task.status)) {
      const cancelBtn = el('button', 'danger', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => cancelTask(task.id));
      row.append(cancelBtn);
    }

    card.append(row);
    container.append(card);
  }
}

function renderApprovals(approvals) {
  const container = document.querySelector('#approvals-list');
  container.replaceChildren();
  if (!approvals.length) {
    container.append(el('p', 'muted', 'No approval requests.'));
    return;
  }

  for (const item of approvals) {
    const card = el('article', 'card');
    card.append(el('h3', '', `${item.action_type} (${item.category})`));
    card.append(el('p', 'muted', `Status: ${item.status} · Task: ${item.task_title || item.task_id}`));
    card.append(el('p', '', item.summary || 'No summary provided.'));

    if (item.status === 'PENDING') {
      const row = el('div', 'actions-inline');
      const approveBtn = el('button', '', 'Approve');
      approveBtn.type = 'button';
      approveBtn.addEventListener('click', () => decideApproval(item.id, 'APPROVE'));

      const rejectBtn = el('button', 'danger', 'Reject');
      rejectBtn.type = 'button';
      rejectBtn.addEventListener('click', () => decideApproval(item.id, 'REJECT'));

      row.append(approveBtn, rejectBtn);
      card.append(row);
    }
    container.append(card);
  }
}

async function loadTaskDetail(taskId) {
  selectedTaskId = taskId;
  const res = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`);
  if (!res.ok) return;
  const { task } = await res.json();
  const detailEl = document.querySelector('#task-detail');
  detailEl.replaceChildren();

  detailEl.append(el('h3', '', task.title));
  detailEl.append(el('p', 'muted', `ID: ${task.id} · Status: ${task.status} · Provider: ${task.model_provider || 'none'} · Model: ${task.model_name || 'none'}`));
  detailEl.append(el('pre', '', task.output_text || task.error_message || task.prompt));

  const eventsTitle = el('h3', '', 'Events');
  detailEl.append(eventsTitle);
  for (const ev of task.events || []) {
    detailEl.append(el('p', 'muted', `${ev.event_type} · ${ev.details_json}`));
  }
  setVisible('#task-detail-panel', true);
}

async function refreshWorkspace() {
  if (!isAuthenticated) return;
  const [tasksRes, approvalsRes] = await Promise.all([
    apiFetch('/api/tasks'),
    apiFetch('/api/approvals'),
  ]);
  if (tasksRes.status === 401 || approvalsRes.status === 401) {
    handleSignedOut();
    return;
  }
  if (tasksRes.ok) {
    const tasksData = await tasksRes.json();
    renderTasks(tasksData.tasks || []);
  }
  if (approvalsRes.ok) {
    const approvalsData = await approvalsRes.json();
    renderApprovals(approvalsData.approvals || []);
  }
  if (selectedTaskId) {
    await loadTaskDetail(selectedTaskId);
  }
}

function handleSignedOut() {
  isAuthenticated = false;
  selectedTaskId = null;
  setVisible('#workspace', false);
  setVisible('#task-detail-panel', false);
  setVisible('#login-panel', true);
}

async function checkSession() {
  const res = await apiFetch('/api/me');
  if (res.ok) {
    isAuthenticated = true;
    setVisible('#login-panel', false);
    setVisible('#workspace', true);
    await refreshWorkspace();
  } else {
    handleSignedOut();
  }
}

async function login() {
  const passwordInput = document.querySelector('#password');
  const errorEl = document.querySelector('#login-error');
  errorEl.textContent = '';

  const password = passwordInput.value;
  if (!password) {
    errorEl.textContent = 'Enter the owner password.';
    return;
  }

  const res = await apiFetch('/api/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
  passwordInput.value = '';
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    errorEl.textContent = data.error || 'Sign-in failed.';
    return;
  }

  isAuthenticated = true;
  setVisible('#login-panel', false);
  setVisible('#workspace', true);
  await refreshWorkspace();
}

async function logout() {
  await apiFetch('/api/logout', { method: 'POST' });
  handleSignedOut();
}

async function submitTask() {
  const titleEl = document.querySelector('#task-title');
  const promptEl = document.querySelector('#task-prompt');
  const priorityEl = document.querySelector('#task-priority');
  const statusEl = document.querySelector('#task-form-status');

  const title = titleEl.value.trim();
  const prompt = promptEl.value.trim();
  const priority = Number(priorityEl.value);
  if (!title || !prompt) {
    statusEl.textContent = 'Enter both a title and task instructions.';
    return;
  }

  const res = await apiFetch('/api/tasks', {
    method: 'POST',
    body: JSON.stringify({ title, prompt, priority, agent_type: 'general' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    statusEl.textContent = data.error || 'Could not submit task.';
    return;
  }

  titleEl.value = '';
  promptEl.value = '';
  statusEl.textContent = `Task queued (${data.task.status}): ${data.task.id}`;
  await refreshWorkspace();
}

async function cancelTask(taskId) {
  await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
  await refreshWorkspace();
}

async function decideApproval(approvalId, decision) {
  if (decision === 'APPROVE' && !window.confirm('Confirm approving this action?')) {
    return;
  }
  await apiFetch(`/api/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    body: JSON.stringify({ decision, note: '' }),
  });
  await refreshWorkspace();
}

document.querySelector('#login-btn').addEventListener('click', () => login());
document.querySelector('#password').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') login();
});
document.querySelector('#logout-btn').addEventListener('click', () => logout());
document.querySelector('#refresh-btn').addEventListener('click', () => refreshWorkspace());
document.querySelector('#submit-task-btn').addEventListener('click', () => submitTask());

checkHealth();
checkSession();
setInterval(() => {
  if (!document.hidden && isAuthenticated) {
    refreshWorkspace().catch(() => {});
  }
}, 5000);
