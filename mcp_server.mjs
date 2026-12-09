import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, ".baileys_auth");
const QR_PNG_PATH = path.join(__dirname, "qr.png");

let sock = null;
let connectionState = "disconnected"; // disconnected | connecting | qr_ready | pairing_code_ready | open
let latestQr = null;
let latestCode = null;
let lastError = null;
let reconnectTimer = null;

const chatsMap = new Map();
const messagesMap = new Map();
const contactsMap = new Map();

function resolveName(jid, fallback) {
  return contactsMap.get(jid) || fallback || jid;
}

function updateContacts(contacts) {
  for (const c of contacts || []) {
    const name = c?.name || c?.notify || c?.verifiedName;
    if (!name) continue;
    for (const jid of [c.id, c.lid].filter(Boolean)) {
      contactsMap.set(jid, name);
      const chat = chatsMap.get(jid);
      if (chat && (chat.name === jid || !chat.name)) {
        chat.name = name;
        chatsMap.set(jid, chat);
      }
    }
  }
}

function normalizeJid(target) {
  if (target.includes("@")) return target;
  const digits = target.replace(/\D/g, "");
  return `${digits}@s.whatsapp.net`;
}

function recordMessages(msgs) {
  for (const msg of msgs) {
    const jid = msg.key?.remoteJid;
    if (!jid) continue;
    const list = messagesMap.get(jid) || [];
    const doc =
      msg.message?.documentMessage ||
      msg.message?.documentWithCaptionMessage?.message?.documentMessage;
    const fileName = doc?.fileName || null;
    const text =
      msg.message?.conversation ||
      msg.message?.extendedTextMessage?.text ||
      msg.message?.imageMessage?.caption ||
      msg.message?.videoMessage?.caption ||
      (fileName ? `[file: ${fileName}]${doc?.caption ? ` ${doc.caption}` : ""}` : null) ||
      (msg.message?.imageMessage ? "[image]" : null) ||
      (msg.message?.videoMessage ? "[video]" : null) ||
      (msg.message?.audioMessage ? "[audio]" : null) ||
      "[media/other]";
    const entry = {
      id: msg.key.id,
      fromMe: Boolean(msg.key.fromMe),
      timestamp: Number(msg.messageTimestamp || 0),
      text,
    };
    if (fileName) entry.fileName = fileName;
    list.push(entry);
    if (list.length > 200) list.shift();
    messagesMap.set(jid, list);

    const existing = chatsMap.get(jid) || { id: jid, name: resolveName(jid, msg.pushName), unreadCount: 0 };
    if (existing.name === jid) existing.name = resolveName(jid, msg.pushName);
    existing.lastMessage = text;
    existing.timestamp = Number(msg.messageTimestamp || existing.timestamp || 0);
    chatsMap.set(jid, existing);
  }
}

async function startSocket(phoneNumber) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  connectionState = "connecting";
  lastError = null;
  latestQr = null;
  latestCode = null;

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const digits = phoneNumber ? String(phoneNumber).replace(/\D/g, "") : "";

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Antigravity", "Chrome", "120.0.0"],
    syncFullHistory: true,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("contacts.upsert", updateContacts);
  sock.ev.on("contacts.update", updateContacts);

  sock.ev.on("chats.upsert", (chats) => {
    for (const c of chats) {
      chatsMap.set(c.id, {
        id: c.id,
        name: resolveName(c.id, c.name),
        unreadCount: c.unreadCount || 0,
        timestamp: Number(c.conversationTimestamp || 0),
      });
    }
  });

  sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
    updateContacts(contacts);
    for (const c of chats || []) {
      chatsMap.set(c.id, {
        id: c.id,
        name: resolveName(c.id, c.name),
        unreadCount: c.unreadCount || 0,
        timestamp: Number(c.conversationTimestamp || 0),
      });
    }
    recordMessages(messages || []);
  });

  sock.ev.on("messages.upsert", ({ messages }) => {
    recordMessages(messages || []);
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !digits) {
      latestQr = qr;
      connectionState = "qr_ready";
      await QRCode.toFile(QR_PNG_PATH, qr, { width: 320 }).catch(() => {});
    }

    if (connection === "open") {
      connectionState = "open";
      latestQr = null;
      latestCode = null;
      lastError = null;
      await fs.unlink(QR_PNG_PATH).catch(() => {});
    } else if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      lastError = lastDisconnect?.error?.message || `Closed (${statusCode || "unknown"})`;

      if (loggedOut) {
        connectionState = "disconnected";
        sock = null;
        await fs.rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
      } else {
        connectionState = "connecting";
        reconnectTimer = setTimeout(() => {
          startSocket().catch((err) => {
            lastError = err?.message || String(err);
            connectionState = "disconnected";
          });
        }, 3000);
      }
    }
  });

  if (digits && !state.creds.registered) {
    setTimeout(async () => {
      try {
        if (sock && !state.creds.registered) {
          latestCode = await sock.requestPairingCode(digits);
          connectionState = "pairing_code_ready";
        }
      } catch (err) {
        lastError = err?.message || String(err);
      }
    }, 1500);
  }
}

async function waitForAuthStep(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (
      connectionState === "open" ||
      connectionState === "qr_ready" ||
      connectionState === "pairing_code_ready"
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

const server = new Server(
  { name: "whatsapp", version: "2.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "whatsapp_connect",
      description: "Connect to WhatsApp via QR code or phone-number pairing code.",
      inputSchema: {
        type: "object",
        properties: {
          phoneNumber: {
            type: "string",
            description: "Optional phone number with country code (e.g. 919876543210) for pairing code login.",
          },
        },
      },
    },
    {
      name: "whatsapp_status",
      description: "Get WhatsApp connection status, linked user, and any active QR/pairing code.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "whatsapp_list_chats",
      description: "List recent WhatsApp chats.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max chats to return (default 20)." },
        },
      },
    },
    {
      name: "whatsapp_get_messages",
      description: "Get recent messages from a WhatsApp chat.",
      inputSchema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "Phone number or JID." },
          limit: { type: "number", description: "Max messages to return (default 20)." },
        },
        required: ["chatId"],
      },
    },
    {
      name: "whatsapp_send_message",
      description: "Send a WhatsApp text message.",
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string", description: "Phone number with country code or JID." },
          message: { type: "string", description: "Text message to send." },
        },
        required: ["to", "message"],
      },
    },
    {
      name: "whatsapp_logout",
      description: "Sign out of WhatsApp and clear saved session credentials.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;

  if (name === "whatsapp_connect") {
    if (connectionState === "open" && sock) {
      return { content: [{ type: "text", text: JSON.stringify({ state: "open", user: sock.user }, null, 2) }] };
    }
    await startSocket(args.phoneNumber);
    await waitForAuthStep(15000);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              state: connectionState,
              qrPath: connectionState === "qr_ready" ? QR_PNG_PATH : null,
              pairingCode: latestCode,
              user: sock?.user || null,
              lastError,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "whatsapp_status") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              connected: connectionState === "open",
              state: connectionState,
              user: sock?.user || null,
              qrPath: connectionState === "qr_ready" ? QR_PNG_PATH : null,
              pairingCode: latestCode,
              lastError,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "whatsapp_list_chats") {
    if (connectionState !== "open") {
      return { content: [{ type: "text", text: `Not connected (state: ${connectionState}).` }], isError: true };
    }
    const limit = Number(args.limit || 20);
    const chats = Array.from(chatsMap.values())
      .filter((c) => messagesMap.has(c.id))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .slice(0, limit);
    return { content: [{ type: "text", text: JSON.stringify(chats, null, 2) }] };
  }

  if (name === "whatsapp_get_messages") {
    if (connectionState !== "open") {
      return { content: [{ type: "text", text: `Not connected (state: ${connectionState}).` }], isError: true };
    }
    const jid = normalizeJid(args.chatId);
    const limit = Number(args.limit || 20);
    const msgs = (messagesMap.get(jid) || []).slice(-limit);
    return { content: [{ type: "text", text: JSON.stringify(msgs, null, 2) }] };
  }

  if (name === "whatsapp_send_message") {
    if (connectionState !== "open" || !sock) {
      return { content: [{ type: "text", text: `Not connected (state: ${connectionState}).` }], isError: true };
    }
    let jid = normalizeJid(args.to);
    try {
      if (jid.endsWith("@s.whatsapp.net")) {
        const [check] = await sock.onWhatsApp(jid);
        if (!check?.exists) {
          return { content: [{ type: "text", text: `Number is not registered on WhatsApp: ${args.to}` }], isError: true };
        }
        jid = check.jid || jid;
      }
      const res = await sock.sendMessage(jid, { text: String(args.message) });
      return { content: [{ type: "text", text: JSON.stringify({ sent: true, id: res?.key?.id, to: jid }, null, 2) }] };
    } catch (err) {
      const detail = err?.output?.payload?.message || err?.data?.message || err?.message || String(err);
      return { content: [{ type: "text", text: `Failed to send message to ${jid}: ${detail}` }], isError: true };
    }
  }

  if (name === "whatsapp_logout") {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sock) {
      await sock.logout().catch(() => {});
      sock = null;
    }
    connectionState = "disconnected";
    latestQr = null;
    latestCode = null;
    lastError = null;
    await fs.rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
    await fs.unlink(QR_PNG_PATH).catch(() => {});
    return { content: [{ type: "text", text: "Logged out of WhatsApp and cleared saved session." }] };
  }

  return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
});

const transport = new StdioServerTransport();
await server.connect(transport);
