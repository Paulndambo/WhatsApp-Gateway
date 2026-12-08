const button = document.getElementById('copy-example');
const example = document.getElementById('request-example');
const status = document.getElementById('copy-status');
const tabs = [...document.querySelectorAll('.api-tabs [role="tab"]')];
const host = window.location.host || '127.0.0.1:3000';
const origin = window.location.origin;

const examples = {
  text: `POST /v1/messages HTTP/1.1
Host: ${host}
Authorization: Bearer YOUR_INSTANCE_API_KEY
Content-Type: application/json

{
  "instanceId": "YOUR_INSTANCE_ID",
  "to": "+254712345678",
  "text": "Your order is ready for pickup."
}`,
  attachment: `curl -X POST '${origin}/v1/messages/attachments' \\
  -H 'Authorization: Bearer YOUR_INSTANCE_API_KEY' \\
  -F 'instanceId=YOUR_INSTANCE_ID' \\
  -F 'to=+254712345678' \\
  -F 'file=@./invoice.pdf' \\
  -F 'caption=Your order is ready for pickup.'`,
  status: `GET /v1/messages/MESSAGE_ID/status HTTP/1.1
Host: ${host}
Authorization: Bearer YOUR_INSTANCE_API_KEY

# Response 200 OK
{
  "messageId": "MESSAGE_ID",
  "delivered": true,
  "deliveryConfirmedAt": "2026-12-08T12:30:14.000Z"
}`,
  webhook: `PUT /v1/webhook HTTP/1.1
Host: ${host}
Authorization: Bearer YOUR_INSTANCE_API_KEY
Content-Type: application/json

{
  "url": "https://your-backend.com/webhooks/whatsapp"
}`,
};

function selectExample(key) {
  example.textContent = examples[key] ?? examples.text;
  for (const tab of tabs) {
    const selected = tab.dataset.example === key;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectExample(tab.dataset.example));
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    selectExample(next.dataset.example);
  });
});

selectExample('text');

if (navigator.clipboard?.writeText) {
  button.hidden = false;
  let reset;

  button.addEventListener('click', async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(example.textContent);
      button.textContent = 'Copied ✓';
      status.textContent = 'Example request copied to clipboard.';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(example);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Selected';
      status.textContent = 'Example request selected. Copy it with your keyboard.';
    }
    reset = setTimeout(() => {
      button.textContent = 'Copy';
      status.textContent = '';
    }, 2000);
  });
}
