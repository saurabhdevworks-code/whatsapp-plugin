---
name: whatsapp
description: Connect to WhatsApp via QR code or phone-number pairing code, check connection status, list chats, read messages, send messages, and sign out.
---

# WhatsApp Plugin

Use the `whatsapp` MCP tools to manage the user's WhatsApp connection and messages:

- `whatsapp_connect`: Connect to WhatsApp. Pass `phoneNumber` (with country code, e.g. `919876543210`) for pairing code login, or omit it for QR code login (`qr.png`).
- `whatsapp_status`: Check whether WhatsApp is connected, view the linked account, or get the latest QR code / pairing code.
- `whatsapp_list_chats`: List recent WhatsApp chats.
- `whatsapp_get_messages`: Fetch recent messages from a chat.
- `whatsapp_send_message`: Send a text message to a phone number or chat JID.
- `whatsapp_logout`: Sign out of WhatsApp and clear saved session credentials.
