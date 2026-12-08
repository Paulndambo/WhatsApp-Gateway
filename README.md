# WhatsApp Gateway

Users create an account in the dashboard and link a WhatsApp sender to each instance. A backend sends text messages with that instance’s ID and bearer API key. [Baileys](https://github.com/WhiskeySockets/Baileys) connects each sender as a WhatsApp linked device.

## Run locally

Use Node.js 24 LTS. From the project folder, run `npm ci` and `npm start`, then open [the homepage](http://127.0.0.1:3000) or go straight to [the dashboard](http://127.0.0.1:3000/app/).

1. Create an account and choose **New instance**. Give the instance a name and copy its API key. The dashboard shows the key when you create the instance or rotate its key.
2. Choose **Connect WhatsApp**. On your phone, go to **WhatsApp → Linked devices → Link a device** and scan the dashboard QR code.
3. Wait for **Connected**, then send a test message from the dashboard or use the API from your backend.

Create another instance for each additional WhatsApp sender you want to manage. Each instance has a private QR code and its own API key. Rotating a key immediately invalidates the old one.

## Run with Docker

```powershell
docker build -t whatsapp-gateway .
docker run -d --name whatsapp-gateway -p 127.0.0.1:3000:3000 --mount source=whatsapp-gateway-data,target=/app/data whatsapp-gateway
```

Open [the dashboard](http://127.0.0.1:3000/app/). Reuse the `whatsapp-gateway-data` volume when replacing the container so accounts, paired sessions, message history, and queued webhooks persist. This command binds the host port to localhost. If port 3000 is already in use, publish a different host port such as `127.0.0.1:3001:3000`.

## Send from a backend

Use the full international recipient number as a string, with an optional leading `+`. Include the instance ID from the dashboard with every send. Text accepts up to 4096 UTF-16 code units.

```powershell
$headers = @{ Authorization = 'Bearer YOUR_INSTANCE_API_KEY' }
$body = @{
  instanceId = 'YOUR_INSTANCE_ID'
  to = '+254712345678'
  text = 'Your order is ready.'
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3000/v1/messages' `
  -Headers $headers -ContentType 'application/json' -Body $body
```

For a JavaScript backend, set `WHATSAPP_API_URL`, `WHATSAPP_INSTANCE_ID`, and `WHATSAPP_API_KEY` in that backend’s environment.

```javascript
const response = await fetch(new URL('/v1/messages', process.env.WHATSAPP_API_URL), {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.WHATSAPP_API_KEY}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    instanceId: process.env.WHATSAPP_INSTANCE_ID,
    to: '+254712345678',
    text: 'Your order is ready.',
  }),
});
const result = await response.json();
if (!response.ok) throw new Error(`WhatsApp API ${response.status}: ${result.error.code}`);
console.log(result.messageId);
```

## Send an attachment

Use `POST /v1/messages/attachments` with the same instance bearer key. Send `multipart/form-data` with `instanceId`, `to`, and one upload in the `file` field. Add a `caption` if needed, up to 1024 UTF-16 code units. Let your HTTP client set the multipart boundary.

To send an attachment from the dashboard, pick a file in **Send a test message**. The **Message** field switches to an optional **Caption**. Choose **Remove attachment** to switch back to a text message.

The file limit is 10 MiB. Supported images are JPEG and PNG. Supported documents are PDF, DOCX, XLSX, PPTX, and UTF-8 TXT or CSV. Use a filename extension that matches the file contents.

```powershell
curl.exe --request POST 'http://127.0.0.1:3000/v1/messages/attachments' `
  --header 'Authorization: Bearer YOUR_INSTANCE_API_KEY' `
  --form 'instanceId=YOUR_INSTANCE_ID' `
  --form 'to=+254712345678' `
  --form 'file=@C:/path/to/invoice.pdf' `
  --form 'caption=Your invoice is attached.'
```

## Check message delivery

In the dashboard, select an instance and open **History** to see messages sent through the API or dashboard. The newest messages appear first. Use **Refresh** to fetch current delivery statuses and **Load older messages** to page back. The gateway stores text, captions, recipient numbers, and attachment names for new messages. Attachment files are omitted from history. Previously tracked messages show their message IDs and delivery status where available.

Save the `messageId` returned when you send a text or attachment. Use the same instance API key to poll `GET /v1/messages/{messageId}/status`.

```powershell
Invoke-RestMethod -Method Get `
  -Uri 'http://127.0.0.1:3000/v1/messages/YOUR_MESSAGE_ID/status' `
  -Headers @{ Authorization = 'Bearer YOUR_INSTANCE_API_KEY' }
```

```json
{
  "instanceId": "YOUR_INSTANCE_ID",
  "messageId": "YOUR_MESSAGE_ID",
  "status": "delivered",
  "updatedAt": "2026-12-08T10:32:00.000Z",
  "deliveryConfirmedAt": "2026-12-08T10:32:00.000Z",
  "delivered": true
}
```

| Status | Meaning |
| --- | --- |
| `pending` | The gateway recorded the message before attempting submission. |
| `submitted` | Baileys submitted the message. Delivery is still unconfirmed. |
| `delivered` | WhatsApp reported delivery to the recipient. |
| `read` | WhatsApp reported that the recipient read the message. This also confirms delivery. |
| `failed` | WhatsApp reported a send error. |
| `unknown` | Baileys could not confirm submission. A later receipt can still confirm delivery. |

`deliveryConfirmedAt` is the UTC time when the gateway first recorded a delivery or read receipt. Until then it is `null`, and `delivered` is `false`. The gateway updates these fields from [Baileys message events](https://github.com/WhiskeySockets/baileys.wiki-site/blob/main/docs/socket/receiving-updates.md) and saves them across restarts. Tracking starts with messages sent after this feature is enabled. A message ID outside the authenticated instance or from before tracking returns `404`.

If a send returns `502` with `error.code` equal to `send_outcome_unknown`, use `error.messageId` to check the outcome before retrying.

## Receive delivery webhooks

Register a public HTTPS endpoint for each instance that should send notifications. In the dashboard, select an instance, save the URL under **Delivery webhook**, and choose **Copy signing secret**. Changing a saved URL generates a new secret and clears queued notifications. For API registration, use the instance's API key and save the signing secret returned in the response.

```powershell
$headers = @{ Authorization = 'Bearer YOUR_INSTANCE_API_KEY' }
$body = @{ url = 'https://backend.example.com/webhooks/whatsapp' } | ConvertTo-Json
Invoke-RestMethod -Method Put -Uri 'http://127.0.0.1:3000/v1/webhook' `
  -Headers $headers -ContentType 'application/json' -Body $body
```

The gateway sends a JSON POST when it first records a delivery confirmation for a message. A read receipt also confirms delivery if it arrives first. This works for text and attachments. The registered URL must resolve to public IP addresses on HTTPS port 443. Use the final destination URL so your endpoint can answer directly.

```json
{
  "id": "76c29444-1f74-472f-8e11-12f98ed461c0",
  "type": "message.delivered",
  "createdAt": "2026-12-08T10:32:00.000Z",
  "data": {
    "instanceId": "YOUR_INSTANCE_ID",
    "messageId": "YOUR_MESSAGE_ID",
    "deliveryConfirmedAt": "2026-12-08T10:32:00.000Z"
  }
}
```

Verify `X-Webhook-Signature` against the **raw request body** before parsing JSON. The signature is `sha256=` followed by a hex HMAC-SHA256 digest of `X-Webhook-Timestamp`, a period, and the raw body, using the returned `secret` as a UTF-8 string. `X-Webhook-Timestamp` is in Unix seconds. Compare signatures with a constant-time comparison and reject timestamps outside your replay window.

```javascript
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyDeliveryWebhook(rawBody, timestamp, signature, secret) {
  if (!/^\d{1,12}$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}
```

Return a `2xx` after accepting the event. The gateway persists the queue and retries a failed attempt after 1 minute, 5 minutes, 30 minutes, 2 hours, and 12 hours. Use the event `id` (also sent in `X-Webhook-Id`) to deduplicate retries. Each attempt has a fresh signature and timestamp.

`GET /v1/webhook` returns the configured URL. `PUT /v1/webhook` replaces the subscription, returns a new secret, and clears its queued events. `DELETE /v1/webhook` removes the subscription and its queued events. Requests already in flight can still complete. Notifications start with confirmations recorded after registration.

## API responses

| Endpoint | Authentication | Response |
| --- | --- | --- |
| `GET /health` | None | `200` with `{"status":"ok"}` while the HTTP server is running |
| `GET /v1/status` | Instance bearer key | `200` with `instanceId` and `whatsapp` connection status for that key |
| `POST /v1/messages` | Instance bearer key | `202` with `instanceId`, `messageId`, and `status: "submitted"` |
| `POST /v1/messages/attachments` | Instance bearer key | `202` with `instanceId`, `messageId`, and `status: "submitted"` |
| `GET /v1/messages/{messageId}/status` | Instance bearer key | `200` with the message status and delivery confirmation |
| `PUT /v1/webhook` | Instance bearer key | `200` with instance ID, destination URL, and signing secret |
| `GET /v1/webhook` | Instance bearer key | `200` with instance ID and destination URL, or `null` for the URL if unset |
| `DELETE /v1/webhook` | Instance bearer key | `204` after removing the subscription |

Errors have the JSON shape `{"error":{"code":"…","message":"…"}}`.

| Status | Meaning |
| --- | --- |
| `400` | Invalid JSON, instance ID, recipient, text, attachment form, or caption |
| `401` | Missing, invalid, or rotated key |
| `403` | Key belongs to another instance |
| `404` | Endpoint or tracked message was not found |
| `413` | JSON body exceeds 32 KB or an uploaded file exceeds 10 MiB |
| `415` | Wrong request content type, unsupported file format, or filename extension that does not match the file |
| `422` | Recipient is unregistered |
| `502` | Recipient verification failed or the outcome of submission is uncertain |
| `503` | Instance WhatsApp session is unavailable or the gateway is busy with other attachment requests |

A `202` means Baileys submitted the message. Check the delivery status endpoint to learn whether WhatsApp confirmed delivery. If a request times out or returns `send_outcome_unknown`, retrying may send a duplicate.

## Configuration and existing installs

- `HOST` and `PORT` default to `127.0.0.1:3000`. For remote use, serve the dashboard and API via HTTPS and set `SECURE_COOKIES=true` so browser sessions travel only over HTTPS.
- `DATA_DIR` defaults to `data`. Keep it private and on persistent storage. It contains the dashboard database and a separate WhatsApp authentication database per instance. Use one gateway process per data directory. Previously paired instances reconnect on startup.
- Upgrading from the single-sender service requires creating a dashboard account and instance, then linking WhatsApp in the dashboard. Update your backend to use that instance ID and API key. The old `.env` entries `API_KEYS` and `WHATSAPP_SESSION_DB` are no longer used. Existing session files stay on disk.
- Run `npm test` to check account isolation, request authorization, instance lifecycle, and key rotation without linking a real account.
# WhatsApp-Gateway
