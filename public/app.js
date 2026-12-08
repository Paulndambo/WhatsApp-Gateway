const byId = (id) => document.getElementById(id);
const authForm = byId('auth-form');
const createForm = byId('create-form');
const testForm = byId('test-form');
const webhookForm = byId('webhook-form');
const webhookInput = byId('webhook-url');
const createDialog = byId('create-dialog');
const rotateDialog = byId('rotate-dialog');
const qrImage = byId('pairing-qr');
const sidebar = byId('sidebar');

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MAX_ATTACHMENT = 10 * 1024 * 1024;
const SELECTED_KEY = 'gateway:selected';
const SENT_KEY = 'gateway:sent';
const TAB_KEY = 'gateway:tab';

const icons = {
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  qr: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v.01M17 21h4v-4M14 18v3"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>',
  unplug: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M9 7V3M15 7V3M7 11V9h10v2a5 5 0 0 1-1.5 3.5M12 16v5M9.5 15.5A5 5 0 0 1 7 11"/></svg>',
  alert: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
  spinner: '<span class="spinner"></span>',
};

const states = {
  unpaired: { label: 'Not linked', tone: 'idle', icon: 'link', details: 'Link a WhatsApp account to start sending from this instance.' },
  connecting: { label: 'Connecting', tone: 'warn', icon: 'spinner', details: 'Waiting for WhatsApp. A QR code will appear here if pairing is needed.' },
  awaiting_pairing: { label: 'Scan QR code', tone: 'warn', icon: 'qr', details: 'Scan the code below with the phone that owns this WhatsApp number.' },
  connected: { label: 'Connected', tone: 'ok', icon: 'check', details: 'This WhatsApp account is linked and ready to send messages.' },
  disconnected: { label: 'Disconnected', tone: 'idle', icon: 'unplug', details: 'The session is offline. Reconnect to resume sending.' },
  relink_required: { label: 'Link again', tone: 'err', icon: 'alert', details: 'WhatsApp ended this session. Link the account again to resume sending.' },
  session_error: { label: 'Session error', tone: 'err', icon: 'alert', details: 'The session could not be opened. Try again, and contact the gateway administrator if it persists.' },
};

const snippets = {
  curl: ({ origin, id }) => `curl -X POST ${origin}/v1/messages \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"instanceId":"${id}","to":"+254712345678","text":"Hello from the API"}'`,
  powershell: ({ origin, id }) => `$headers = @{ Authorization = 'Bearer YOUR_API_KEY' }
$body = @{
  instanceId = '${id}'
  to = '+254712345678'
  text = 'Hello from the API'
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri '${origin}/v1/messages' \`
  -Headers $headers -ContentType 'application/json' -Body $body`,
  node: ({ origin, id }) => `const response = await fetch('${origin}/v1/messages', {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${process.env.WHATSAPP_API_KEY}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    instanceId: '${id}',
    to: '+254712345678',
    text: 'Hello from the API',
  }),
});
console.log(await response.json());`,
  python: ({ origin, id }) => `import os, requests

response = requests.post(
    "${origin}/v1/messages",
    headers={"Authorization": f"Bearer {os.environ['WHATSAPP_API_KEY']}"},
    json={
        "instanceId": "${id}",
        "to": "+254712345678",
        "text": "Hello from the API",
    },
)
print(response.json())`,
};

const attachmentSnippets = {
  curl: ({ origin, id }) => `curl -X POST '${origin}/v1/messages/attachments' \\
  -H 'Authorization: Bearer YOUR_API_KEY' \\
  -F 'instanceId=${id}' \\
  -F 'to=+254712345678' \\
  -F 'file=@./invoice.pdf' \\
  -F 'caption=Your invoice is attached.'`,
  powershell: ({ origin, id }) => `$headers = @{ Authorization = 'Bearer YOUR_API_KEY' }
$form = @{
  instanceId = '${id}'
  to = '+254712345678'
  file = (Get-Item -LiteralPath './invoice.pdf')
  caption = 'Your invoice is attached.'
}
Invoke-RestMethod -Method Post -Uri '${origin}/v1/messages/attachments' \`
  -Headers $headers -Form $form`,
  node: ({ origin, id }) => `import { openAsBlob } from 'node:fs';

const form = new FormData();
form.set('instanceId', '${id}');
form.set('to', '+254712345678');
form.set('file', await openAsBlob('./invoice.pdf'), 'invoice.pdf');
form.set('caption', 'Your invoice is attached.');

const response = await fetch('${origin}/v1/messages/attachments', {
  method: 'POST',
  headers: { Authorization: \`Bearer \${process.env.WHATSAPP_API_KEY}\` },
  body: form,
});
console.log(await response.json());`,
  python: ({ origin, id }) => `import os, requests

with open("./invoice.pdf", "rb") as attachment:
    response = requests.post(
        "${origin}/v1/messages/attachments",
        headers={"Authorization": f"Bearer {os.environ['WHATSAPP_API_KEY']}"},
        data={
            "instanceId": "${id}",
            "to": "+254712345678",
            "caption": "Your invoice is attached.",
        },
        files={"file": ("invoice.pdf", attachment)},
    )
print(response.json())`,
};

let signup = false;
let currentUser;
let instances = [];
let selectedId;
let issuedKey;
let pollingVersion = 0;
let refreshVersion = 0;
let menuSignature;
let sending = false;
let snippetLang = 'curl';
let snippetType = 'text';
let snippetSignature;
let renderedWebhook;
let filterQuery = '';
let activeTab = 'overview';
let historyView;

/* ---------- Storage helpers (never let storage errors break the UI) ---------- */
const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};
const sentIds = new Set((() => {
  try { return JSON.parse(storage.get(SENT_KEY) ?? '[]'); } catch { return []; }
})());
const savedTab = storage.get(TAB_KEY);
if (['overview', 'api', 'webhooks', 'history'].includes(savedTab)) activeTab = savedTab;

/* ---------- Networking ---------- */
async function request(path, body) {
  const multipart = body instanceof FormData;
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: multipart ? { 'X-Requested-With': 'XMLHttpRequest' } : { 'Content-Type': 'application/json' },
    body: multipart ? body : JSON.stringify(body),
  };
  let response;
  try {
    response = await fetch(`/dashboard-api${path}`, options);
  } catch {
    const error = new Error('Could not reach the gateway. Check your connection and try again.');
    error.code = 'network_error';
    throw error;
  }
  if (response.status === 204) return;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error?.message ?? 'The request failed.');
    error.code = result.error?.code;
    throw error;
  }
  return result;
}

/* ---------- Feedback ---------- */
function feedback(id, text) {
  const element = byId(id);
  element.textContent = text;
  element.hidden = !text;
}

function toast(message, type = 'success') {
  const element = document.createElement('div');
  element.className = `toast ${type}`;
  element.setAttribute('role', type === 'error' ? 'alert' : 'status');
  element.textContent = message;
  const remove = () => {
    element.classList.add('leaving');
    setTimeout(() => element.remove(), 200);
  };
  element.addEventListener('click', remove);
  byId('toasts').append(element);
  setTimeout(remove, type === 'error' ? 6000 : 3500);
}

function setLoading(button, loading) {
  if (!button) return;
  button.disabled = loading;
  button.classList.toggle('is-loading', loading);
  button.setAttribute('aria-busy', String(loading));
}

async function action(button, errorId, work) {
  setLoading(button, true);
  if (errorId !== 'toast') feedback(errorId, '');
  try {
    await work();
  } catch (error) {
    if (error.code === 'login_required') {
      showAuth();
      feedback('auth-error', 'Your session has expired. Please sign in.');
      if (errorId !== 'auth-error') return;
    }
    if (errorId === 'toast') toast(error.message, 'error');
    else feedback(errorId, error.message);
  } finally {
    setLoading(button, false);
  }
}

/* ---------- Views ---------- */
function finishBoot() {
  document.body.classList.remove('booting');
}

function showAuth() {
  pollingVersion++;
  refreshVersion++;
  currentUser = undefined;
  instances = [];
  selectedId = undefined;
  issuedKey = undefined;
  menuSignature = undefined;
  snippetSignature = undefined;
  if (createDialog.open) createDialog.close();
  if (rotateDialog.open) rotateDialog.close();
  createForm.reset();
  testForm.reset();
  webhookForm.reset();
  renderedWebhook = undefined;
  showWebhookSecret();
  clearHistory();
  byId('api-key').value = '';
  setQr(null);
  setAuthMode(false);
  document.title = 'WhatsApp Gateway';
  byId('dashboard').hidden = true;
  byId('auth-view').hidden = false;
  finishBoot();
}

async function showDashboard(user) {
  currentUser = user;
  authForm.reset();
  setPasswordVisible(false);
  byId('account-email').textContent = user.email;
  byId('account-email').title = user.email;
  byId('account-avatar').textContent = user.email.charAt(0);
  byId('auth-view').hidden = true;
  byId('dashboard').hidden = false;
  feedback('dashboard-error', '');
  finishBoot();
  await poll(++pollingVersion);
}

async function poll(version) {
  if (version !== pollingVersion) return;
  try {
    await refreshInstances();
    if (version === pollingVersion) feedback('dashboard-error', '');
  } catch (error) {
    if (version !== pollingVersion) return;
    if (error.code === 'login_required') {
      showAuth();
      feedback('auth-error', 'Your session has expired. Please sign in.');
      return;
    }
    feedback('dashboard-error', 'Can’t reach the gateway right now. Retrying automatically…');
  }
  if (version === pollingVersion) setTimeout(() => poll(version), 2500);
}

async function refreshInstances() {
  const version = ++refreshVersion;
  const result = await request('/instances');
  if (version !== refreshVersion || !currentUser) return;
  instances = result.instances;
  if (!instances.some(({ id }) => id === selectedId)) {
    const remembered = storage.get(SELECTED_KEY);
    selectedId = instances.some(({ id }) => id === remembered) ? remembered : instances[0]?.id;
  }
  render();

  const selected = instances.find(({ id }) => id === selectedId);
  if (selected?.status === 'awaiting_pairing') {
    const { qr } = await request(`/instances/${selected.id}/pairing`);
    if (version === refreshVersion && selectedId === selected.id) setQr(qr);
  }
}

function setQr(qr) {
  qrImage.hidden = !qr;
  byId('qr-loading').hidden = Boolean(qr);
  if (!qr) qrImage.removeAttribute('src');
  else if (qrImage.getAttribute('src') !== qr) qrImage.src = qr;
}

function selectInstance(id) {
  selectedId = id;
  storage.set(SELECTED_KEY, id);
  feedback('test-result', '');
  testForm.reset();
  setQr(null);
  setMenuOpen(false);
  render();
}

function buildInstanceLink(id) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'instance-link';
  button.dataset.id = id;
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'link-text';
  const name = document.createElement('span');
  name.className = 'link-name';
  const status = document.createElement('span');
  status.className = 'link-status';
  text.append(name, status);
  button.append(dot, text);
  button.addEventListener('click', () => selectInstance(id));
  return button;
}

function renderMenu() {
  const signature = JSON.stringify(instances.map(({ id, name }) => [id, name]));
  const list = byId('instance-list');
  if (signature !== menuSignature) {
    menuSignature = signature;
    list.replaceChildren(...instances.map(({ id }) => buildInstanceLink(id)));
  }
  instances.forEach((instance, index) => {
    const link = list.children[index];
    const { label } = states[instance.status] ?? states.disconnected;
    link.dataset.state = instance.status;
    link.querySelector('.link-name').textContent = instance.name;
    link.querySelector('.link-name').title = instance.name;
    link.querySelector('.link-status').textContent = label;
    link.setAttribute('aria-current', String(instance.id === selectedId));
    link.hidden = Boolean(filterQuery) && !instance.name.toLowerCase().includes(filterQuery);
  });
  byId('instance-count').textContent = instances.length ? String(instances.length) : '';
  const filterInput = byId('instance-filter');
  filterInput.hidden = instances.length <= 5;
  if (filterInput.hidden && filterQuery) {
    filterQuery = '';
    filterInput.value = '';
  }
}

function renderSteps(id, connected) {
  const sent = sentIds.has(id);
  const statuses = {
    create: 'done',
    link: connected ? 'done' : 'active',
    send: sent ? 'done' : connected ? 'active' : 'pending',
  };
  for (const step of byId('setup-steps').children) step.dataset.status = statuses[step.dataset.step];
  byId('setup-steps').hidden = connected && sent;
}

function renderSnippet(id) {
  const signature = `${id}:${snippetType}:${snippetLang}`;
  if (signature === snippetSignature) return;
  snippetSignature = signature;
  const examples = snippetType === 'attachment' ? attachmentSnippets : snippets;
  byId('api-snippet').textContent = examples[snippetLang]({ origin: location.origin, id });
  for (const button of document.querySelectorAll('[data-request-type]')) {
    button.setAttribute('aria-pressed', String(button.dataset.requestType === snippetType));
  }
  for (const tab of document.querySelectorAll('.code-tabs [role="tab"]')) {
    const selected = tab.dataset.lang === snippetLang;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
}

function showWebhookSecret(secret = '') {
  byId('webhook-secret').value = secret;
  byId('webhook-secret-fallback').hidden = !secret;
}

function renderWebhook({ id, webhookUrl = null }) {
  const url = webhookUrl ?? '';
  const instanceChanged = renderedWebhook?.id !== id;
  if (instanceChanged || renderedWebhook.url !== url) {
    if (instanceChanged || webhookInput.value === renderedWebhook.url) webhookInput.value = url;
    showWebhookSecret();
    renderedWebhook = { id, url };
  }
  byId('copy-webhook-secret').hidden = !url;
  byId('webhook-replace-note').hidden = !url;
  const badge = byId('webhook-status-badge');
  badge.textContent = url ? 'Active' : 'Not configured';
  badge.dataset.state = url ? 'connected' : 'unpaired';
  byId('webhook-tab-dot').hidden = !url;
}

function setActiveTab(name) {
  activeTab = name;
  storage.set(TAB_KEY, name);
  for (const tab of document.querySelectorAll('.view-tabs [role="tab"]')) {
    const selected = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.dataset.panel !== name;
  }
  if (name !== 'history') clearHistory();
  else if (selectedId && historyView?.id !== selectedId) {
    historyView = { id: selectedId, messages: [], nextCursor: null, loaded: false };
    void loadHistory();
  }
}

function render() {
  renderMenu();

  const instance = instances.find(({ id }) => id === selectedId);
  byId('empty-state').hidden = Boolean(instance);
  byId('instance-view').hidden = !instance;
  if (!instance) {
    renderedWebhook = undefined;
    showWebhookSecret();
    clearHistory();
    document.title = 'WhatsApp Gateway';
    return;
  }

  const { id, name, status } = instance;
  const state = states[status] ?? states.disconnected;
  const connected = status === 'connected';
  const busy = status === 'connecting' || status === 'awaiting_pairing';
  document.title = `${name} · WhatsApp Gateway`;
  byId('instance-name').textContent = name;
  byId('instance-id').textContent = id;
  byId('api-instance-id').textContent = id;

  const badge = byId('instance-status');
  if (badge.textContent !== state.label) badge.textContent = state.label;
  badge.dataset.state = status;

  const visual = byId('connection-visual');
  if (visual.dataset.icon !== state.icon) {
    visual.innerHTML = icons[state.icon];
    visual.dataset.icon = state.icon;
  }
  visual.dataset.tone = state.tone;
  byId('connection-copy').textContent = state.details;
  byId('pairing').hidden = status !== 'awaiting_pairing';
  if (status !== 'awaiting_pairing') setQr(null);

  const connect = byId('connect');
  connect.hidden = connected || busy;
  if (!connect.classList.contains('is-loading')) {
    connect.textContent = status === 'unpaired' ? 'Connect WhatsApp' : 'Reconnect WhatsApp';
  }

  byId('test-fields').disabled = !connected || sending;
  byId('test-hint').hidden = connected;

  const key = issuedKey?.id === id ? issuedKey.apiKey : '';
  byId('api-key').value = key;
  byId('key-result').hidden = !key;

  renderSteps(id, connected);
  renderSnippet(id);
  renderWebhook(instance);
  setActiveTab(activeTab);
}

/* ---------- Message history ---------- */
const historyDates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const deliveryLabels = {
  pending: 'Pending', submitted: 'Submitted', delivered: 'Delivered', read: 'Read', failed: 'Failed', unknown: 'Unconfirmed',
};

function renderHistoryRow({ messageId, status, details, deliveryConfirmedAt }) {
  const row = byId('history-row').content.firstElementChild.cloneNode(true);
  const sent = row.querySelector('.history-sent');
  if (details?.createdAt) {
    const time = document.createElement('time');
    time.dateTime = details.createdAt;
    time.textContent = historyDates.format(new Date(details.createdAt));
    sent.append(time);
  } else {
    sent.textContent = 'Date unavailable';
  }
  row.querySelector('.history-recipient').textContent = details?.recipient ?? 'Recipient unavailable';
  const file = row.querySelector('.history-file');
  file.textContent = details?.fileName ?? '';
  file.hidden = !file.textContent;
  const text = row.querySelector('.history-text');
  text.textContent = details ? details.text ?? '' : 'Details unavailable for this message.';
  text.hidden = !text.textContent;
  row.querySelector('.history-id').textContent = messageId;
  const badge = row.querySelector('.history-status');
  badge.textContent = deliveryLabels[status] ?? status;
  badge.dataset.state = status;
  const confirmed = row.querySelector('.history-confirmed');
  if (deliveryConfirmedAt) {
    confirmed.dateTime = deliveryConfirmedAt;
    confirmed.textContent = historyDates.format(new Date(deliveryConfirmedAt));
    confirmed.title = 'Delivery confirmed';
  } else {
    confirmed.hidden = true;
  }
  return row;
}

function renderHistory() {
  const view = historyView;
  const messages = view?.messages ?? [];
  byId('history-list').replaceChildren(...messages.map(renderHistoryRow));
  byId('history-results').hidden = messages.length === 0;
  byId('refresh-history').disabled = Boolean(view?.loading);
  const older = byId('load-older-messages');
  older.hidden = !view?.nextCursor;
  older.disabled = Boolean(view?.loading);
  feedback('history-error', view?.error ?? '');
  const notice = view?.loading ? 'Loading message history…'
    : view?.loaded && !messages.length ? 'No messages sent from this instance yet.' : '';
  feedback('history-notice', notice);
}

function clearHistory() {
  if (!historyView) return;
  historyView = undefined;
  renderHistory();
}

async function loadHistory(older = false) {
  const view = historyView;
  if (!view || view.loading || (older && !view.nextCursor)) return;
  view.loading = true;
  view.error = '';
  renderHistory();
  try {
    const query = older ? `?before=${view.nextCursor}` : '';
    const { messages, nextCursor } = await request(`/instances/${view.id}/history${query}`);
    if (view !== historyView) return;
    view.messages = older ? [...view.messages, ...messages] : messages;
    view.nextCursor = nextCursor;
    view.loaded = true;
  } catch (error) {
    if (view !== historyView) return;
    if (error.code === 'login_required') {
      showAuth();
      feedback('auth-error', 'Your session has expired. Please sign in.');
    } else {
      view.error = error.message;
    }
  } finally {
    if (view === historyView) {
      view.loading = false;
      renderHistory();
    }
  }
}

byId('refresh-history').addEventListener('click', () => void loadHistory());
byId('load-older-messages').addEventListener('click', () => void loadHistory(true));

/* ---------- Auth ---------- */
function setAuthMode(createAccount) {
  signup = createAccount;
  byId('auth-title').textContent = signup ? 'Create your account' : 'Welcome back';
  byId('auth-subtitle').textContent = signup
    ? 'Start linking WhatsApp senders to your backends.'
    : 'Sign in to manage your WhatsApp instances.';
  byId('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  byId('auth-switch-copy').textContent = signup ? 'Already have an account?' : 'New here?';
  byId('auth-toggle').textContent = signup ? 'Sign in' : 'Create an account';
  byId('password').autocomplete = signup ? 'new-password' : 'current-password';
  byId('password-hint').hidden = !signup;
  for (const input of authForm.querySelectorAll('input')) input.removeAttribute('aria-invalid');
  feedback('auth-error', '');
}

function setPasswordVisible(visible) {
  const toggle = byId('toggle-password');
  byId('password').type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}

function validateAuth() {
  const email = byId('email');
  const password = byId('password');
  email.value = email.value.trim();
  const problems = [];
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value);
  const passwordOk = password.value.length >= 12 && password.value.length <= 128;
  email.setAttribute('aria-invalid', String(!emailOk));
  password.setAttribute('aria-invalid', String(!passwordOk));
  if (!emailOk) problems.push('Enter a valid email address.');
  if (!passwordOk) problems.push('Use a password between 12 and 128 characters.');
  if (problems.length) {
    feedback('auth-error', problems.join(' '));
    (emailOk ? password : email).focus();
  }
  return problems.length === 0;
}

authForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!validateAuth()) return;
  void action(byId('auth-submit'), 'auth-error', async () => {
    const credentials = Object.fromEntries(new FormData(authForm));
    await showDashboard(await request(signup ? '/signup' : '/login', credentials));
  });
});
for (const input of authForm.querySelectorAll('input')) {
  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
}
byId('auth-toggle').addEventListener('click', () => {
  setAuthMode(!signup);
  byId('email').focus();
});
byId('toggle-password').addEventListener('click', () => {
  setPasswordVisible(byId('password').type === 'password');
  byId('password').focus();
});
byId('logout').addEventListener('click', (event) => {
  void action(event.currentTarget, 'toast', async () => {
    await request('/logout', {});
    showAuth();
  });
});

/* ---------- Mobile menu ---------- */
function setMenuOpen(open) {
  sidebar.classList.toggle('open', open);
  byId('menu-toggle').setAttribute('aria-expanded', String(open));
}
byId('menu-toggle').addEventListener('click', () => setMenuOpen(!sidebar.classList.contains('open')));

/* ---------- Dialogs ---------- */
function closeOnBackdrop(dialog) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = event.clientX >= rect.left && event.clientX <= rect.right
      && event.clientY >= rect.top && event.clientY <= rect.bottom;
    if (!inside) dialog.close();
  });
}
closeOnBackdrop(createDialog);
closeOnBackdrop(rotateDialog);

for (const button of document.querySelectorAll('[data-create]')) {
  button.addEventListener('click', () => {
    createForm.reset();
    feedback('create-error', '');
    setMenuOpen(false);
    createDialog.showModal();
    byId('create-name').focus();
  });
}
byId('cancel-create').addEventListener('click', () => createDialog.close());
createForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const submitter = event.submitter ?? createForm.querySelector('[type="submit"]');
  void action(submitter, 'create-error', async () => {
    const { apiKey, ...instance } = await request('/instances', Object.fromEntries(new FormData(createForm)));
    issuedKey = { id: instance.id, apiKey };
    instances.unshift(instance);
    selectInstance(instance.id);
    createDialog.close();
    toast(`Instance “${instance.name}” created. Copy its API key now.`);
    await refreshInstances();
  });
});

/* ---------- Instance actions ---------- */
byId('connect').addEventListener('click', (event) => {
  const id = selectedId;
  void action(event.currentTarget, 'toast', async () => {
    await request(`/instances/${id}/connect`, {});
    await refreshInstances();
  });
});
byId('rotate').addEventListener('click', () => rotateDialog.showModal());
byId('cancel-rotate').addEventListener('click', () => rotateDialog.close());
byId('confirm-rotate').addEventListener('click', () => {
  const id = selectedId;
  rotateDialog.close();
  void action(byId('rotate'), 'toast', async () => {
    issuedKey = await request(`/instances/${id}/rotate-key`, {});
    setKeyVisible(false);
    render();
    toast('API key rotated. The previous key no longer works.');
    byId('key-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
});

function setKeyVisible(visible) {
  byId('api-key').type = visible ? 'text' : 'password';
  byId('reveal-key').textContent = visible ? 'Hide' : 'Show';
  byId('reveal-key').setAttribute('aria-pressed', String(visible));
}
byId('reveal-key').addEventListener('click', () => setKeyVisible(byId('api-key').type === 'password'));
byId('dismiss-key').addEventListener('click', () => {
  issuedKey = undefined;
  setKeyVisible(false);
  render();
});

function addCopyHandler(buttonId, value, successMessage) {
  const button = byId(buttonId);
  let timer;
  button.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard) throw new Error();
      await navigator.clipboard.writeText(value());
      button.textContent = 'Copied ✓';
      button.classList.add('copied');
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.textContent = button.dataset.copyLabel;
        button.classList.remove('copied');
      }, 1600);
      if (successMessage) toast(successMessage);
    } catch {
      toast('Copy failed. Select the value and copy it manually.', 'error');
    }
  });
}
addCopyHandler('copy-id', () => selectedId);
addCopyHandler('copy-api-id', () => selectedId);
addCopyHandler('copy-key', () => byId('api-key').value, 'API key copied to clipboard.');
addCopyHandler('copy-snippet', () => byId('api-snippet').textContent);

/* ---------- Workspace tabs & sidebar filter ---------- */
const viewTabs = [...document.querySelectorAll('.view-tabs [role="tab"]')];
viewTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => setActiveTab(tab.dataset.tab));
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const next = viewTabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + viewTabs.length) % viewTabs.length];
    next.focus();
    setActiveTab(next.dataset.tab);
  });
});

byId('instance-filter').addEventListener('input', (event) => {
  filterQuery = event.currentTarget.value.trim().toLowerCase();
  renderMenu();
});

/* ---------- Delivery webhook ---------- */
webhookForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const id = selectedId;
  const session = currentUser;
  const inputValue = webhookInput.value;
  void action(byId('save-webhook'), 'toast', async () => {
    const { url } = await request(`/instances/${id}/webhook`, { url: inputValue.trim() });
    if (session !== currentUser) return;
    refreshVersion++;
    const instance = instances.find((entry) => entry.id === id);
    if (instance) instance.webhookUrl = url;
    if (selectedId === id && webhookInput.value === inputValue) webhookInput.value = url;
    render();
    toast('Delivery webhook URL saved.');
  });
});

byId('copy-webhook-secret').addEventListener('click', (event) => {
  const id = selectedId;
  const session = currentUser;
  const activeInstance = () => selectedId === id && currentUser === session;
  showWebhookSecret();
  void action(event.currentTarget, 'toast', async () => {
    const { secret } = await request(`/instances/${id}/webhook/secret`, {});
    if (!activeInstance()) return;
    try {
      await navigator.clipboard.writeText(secret);
      if (activeInstance()) toast('Signing secret copied to clipboard.');
    } catch {
      if (!activeInstance()) return;
      showWebhookSecret(secret);
      const field = byId('webhook-secret');
      field.focus();
      field.select();
      toast('Signing secret selected. Copy it with your keyboard.');
    }
  });
});
byId('hide-webhook-secret').addEventListener('click', () => {
  showWebhookSecret();
  byId('copy-webhook-secret').focus();
});

/* ---------- Code tabs ---------- */
for (const button of document.querySelectorAll('[data-request-type]')) {
  button.addEventListener('click', () => {
    snippetType = button.dataset.requestType;
    if (selectedId) renderSnippet(selectedId);
  });
}
const tabs = [...document.querySelectorAll('.code-tabs [role="tab"]')];
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => {
    snippetLang = tab.dataset.lang;
    if (selectedId) renderSnippet(selectedId);
  });
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });
});

/* ---------- Test message ---------- */
const textArea = byId('test-text');
const attachmentInput = byId('test-file');
function updateCharCount() {
  const length = textArea.value.length;
  const limit = textArea.maxLength;
  const counter = byId('char-count');
  counter.textContent = `${length.toLocaleString()} / ${limit.toLocaleString()}`;
  counter.classList.toggle('near', length > limit * 0.9);
  textArea.setCustomValidity(length > limit ? `Use ${limit.toLocaleString()} characters or fewer.` : '');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function updateAttachmentMode() {
  const file = attachmentInput.files[0];
  const hasAttachment = Boolean(file);
  attachmentInput.setCustomValidity(file && file.size > MAX_ATTACHMENT ? 'Choose a file no larger than 10 MiB.' : '');
  byId('remove-test-file').hidden = !hasAttachment;
  byId('file-picker').classList.toggle('has-file', hasAttachment);
  byId('file-picker-label').textContent = hasAttachment ? `${file.name} (${formatBytes(file.size)})` : 'Choose a file…';
  byId('test-text-label').textContent = hasAttachment ? 'Caption (optional)' : 'Message';
  textArea.placeholder = hasAttachment ? 'Add a caption to your attachment' : 'Type your message';
  textArea.required = !hasAttachment;
  textArea.maxLength = hasAttachment ? MAX_CAPTION : MAX_TEXT;
  updateCharCount();
}

textArea.addEventListener('input', updateCharCount);
attachmentInput.addEventListener('change', updateAttachmentMode);
byId('remove-test-file').addEventListener('click', () => {
  attachmentInput.value = '';
  updateAttachmentMode();
  attachmentInput.focus();
});
testForm.addEventListener('reset', () => setTimeout(updateAttachmentMode));
textArea.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) testForm.requestSubmit();
});

testForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (sending || byId('test-fields').disabled) return;
  const instanceId = selectedId;
  const to = byId('test-to').value;
  const file = attachmentInput.files[0];
  const text = textArea.value;
  let body = { instanceId, to, text };
  if (file) {
    body = new FormData();
    body.set('instanceId', instanceId);
    body.set('to', to);
    body.set('file', file);
    if (text.trim()) body.set('caption', text);
  }
  const submitter = event.submitter ?? testForm.querySelector('[type="submit"]');
  feedback('test-result', '');
  sending = true;
  render();
  void action(submitter, 'toast', async () => {
    const { messageId } = await request(file ? '/messages/attachments' : '/messages', body);
    sentIds.add(instanceId);
    storage.set(SENT_KEY, JSON.stringify([...sentIds]));
    if (selectedId === instanceId) {
      feedback('test-result', `✓ Message submitted to ${to}. Message ID ${messageId}`);
      textArea.value = '';
      attachmentInput.value = '';
      updateAttachmentMode();
    }
  }).finally(() => {
    sending = false;
    render();
    if (selectedId === instanceId) textArea.focus();
  });
});

/* ---------- Boot ---------- */
try {
  await showDashboard(await request('/me'));
} catch (error) {
  showAuth();
  setAuthMode(new URLSearchParams(window.location.search).get('mode') === 'signup');
  if (error.code !== 'login_required') feedback('auth-error', error.message);
}
