// Türkiye Pati Yardım Derneği — 7/24 WhatsApp AI botu (bulutta çalışır, Mac gerekmez)
// WhatsApp bağlantısı: Baileys (bağlı cihaz). AI + hafıza + panel: Cloudflare Worker (pati-ai).
// Oturum anahtarları Worker üzerinden Cloudflare D1'de saklanır → sunucu yeniden başlasa da QR gerekmez.
import http from "node:http";
import makeWASocket, { Browsers, BufferJSON, DisconnectReason, initAuthCreds, proto } from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const WORKER = process.env.WORKER_URL || "https://pati-ai.pasamyedek10.workers.dev";
const KEY = process.env.BOT_KEY;
const PORT = Number(process.env.PORT || 3000);
const MERGE_MS = 8000; // arka arkaya gelen mesajları birleştirme süresi
if (!KEY) { console.error("BOT_KEY yok"); process.exit(1); }

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
let status = "başlıyor", lastQR = null, sock = null;

// ---------- Worker API ----------
async function api(path, body) {
  const r = await fetch(WORKER + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-bot-key": KEY },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${path} ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// ---------- Oturum (D1) ----------
const store = new Map();   // k -> JSON string
const dirty = new Map();   // k -> JSON string | null (sil)
async function loadAuth() {
  const rows = await api("/wa/auth");
  for (const [k, v] of Object.entries(rows)) store.set(k, v);
  console.log(`oturum yüklendi: ${store.size} anahtar`);
}
function put(k, val) {
  const s = val == null ? null : JSON.stringify(val, BufferJSON.replacer);
  if (s == null) store.delete(k); else store.set(k, s);
  dirty.set(k, s);
}
const get = (k) => (store.has(k) ? JSON.parse(store.get(k), BufferJSON.reviver) : null);
let flushing = false;
async function flush() {
  if (flushing || !dirty.size) return;
  flushing = true;
  const batch = Object.fromEntries(dirty);
  dirty.clear();
  try { await api("/wa/auth", { set: batch }); }
  catch (e) { for (const [k, v] of Object.entries(batch)) if (!dirty.has(k)) dirty.set(k, v); console.error("flush", e.message); }
  finally { flushing = false; }
}
setInterval(flush, 15000);
async function clearAuth() {
  const del = {};
  for (const k of store.keys()) del[k] = null;
  store.clear(); dirty.clear();
  if (Object.keys(del).length) await api("/wa/auth", { set: del });
}

function authState() {
  const creds = get("creds") || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let v = get(`${type}-${id}`);
            if (type === "app-state-sync-key" && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          for (const cat in data) for (const id in data[cat]) put(`${cat}-${id}`, data[cat][id]);
        },
      },
    },
    saveCreds: async () => { put("creds", creds); await flush(); },
  };
}

// ---------- Mesaj ----------
const botSent = new Set();           // botun gönderdiği mesaj id'leri
const buffers = new Map();           // jid -> {parts, ad, num, timer, keys}

function describe(m) {
  const msg = m.message || {};
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg.viewOnceMessageV2?.message || msg.documentWithCaptionMessage?.message || msg;
  if (inner.conversation) return inner.conversation;
  if (inner.extendedTextMessage) return inner.extendedTextMessage.text || "";
  if (inner.imageMessage) return `[fotoğraf gönderdi]${inner.imageMessage.caption ? " " + inner.imageMessage.caption : ""}`;
  if (inner.videoMessage) return `[video gönderdi]${inner.videoMessage.caption ? " " + inner.videoMessage.caption : ""}`;
  if (inner.documentMessage) return `[belge gönderdi: ${inner.documentMessage.fileName || ""}]${inner.documentMessage.caption ? " " + inner.documentMessage.caption : ""}`;
  if (inner.audioMessage) return "[sesli mesaj gönderdi — dinleyemiyoruz]";
  if (inner.locationMessage || inner.liveLocationMessage) {
    const l = inner.locationMessage || inner.liveLocationMessage;
    return `[konum gönderdi: ${l.degreesLatitude},${l.degreesLongitude} ${l.name || ""} ${l.address || ""}]`;
  }
  if (inner.contactMessage) return `[kişi kartı gönderdi: ${inner.contactMessage.displayName || ""}]`;
  if (inner.stickerMessage) return "[çıkartma gönderdi]";
  if (inner.buttonsResponseMessage) return inner.buttonsResponseMessage.selectedDisplayText || "";
  if (inner.listResponseMessage) return inner.listResponseMessage.title || "";
  return null; // tepki, protokol, sistem mesajları → yok say
}

const skipJid = (jid) => !jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter") || jid === "status@broadcast";
const num = (jid) => String(jid || "").split("@")[0].split(":")[0];
const phoneOf = (key) => [key.remoteJidAlt, key.remoteJid].find((j) => j && j.endsWith("@s.whatsapp.net")) || key.remoteJid;

async function onMessage(m) {
  const jid = m.key.remoteJid;
  if (skipJid(jid)) return;
  if (m.key.fromMe) {
    // Botun göndermediği bir mesaj → yetkili telefondan elle yazdı → AI bu sohbette sussun
    if (!botSent.has(m.key.id) && describe(m) != null) {
      api("/wa/pause", { user: num(phoneOf(m.key)) }).catch((e) => console.error("pause", e.message));
      buffers.delete(jid);
    }
    return;
  }
  const text = describe(m);
  if (!text) return;
  const b = buffers.get(jid) || { parts: [], keys: [] };
  b.parts.push(text);
  b.keys.push(m.key);
  b.ad = m.pushName || b.ad || "";
  b.num = num(phoneOf(m.key));
  clearTimeout(b.timer);
  b.timer = setTimeout(() => answer(jid).catch((e) => console.error("answer", e.message)), MERGE_MS);
  buffers.set(jid, b);
}

async function answer(jid) {
  const b = buffers.get(jid);
  if (!b) return;
  buffers.delete(jid);
  const out = await api("/wa/msg", { user: b.num, ad: b.ad, text: b.parts.join("\n") });
  if (out.skip || !out.reply) return;
  await sock.readMessages(b.keys).catch(() => {});
  await sock.presenceSubscribe(jid).catch(() => {});
  await sock.sendPresenceUpdate("composing", jid).catch(() => {});
  await new Promise((r) => setTimeout(r, Math.min(9000, 1500 + out.reply.length * 25)));
  await sock.sendPresenceUpdate("paused", jid).catch(() => {});
  const sent = await sock.sendMessage(jid, { text: out.reply });
  if (sent?.key?.id) { botSent.add(sent.key.id); setTimeout(() => botSent.delete(sent.key.id), 6 * 3600e3); }
  // IBAN / acil → yetkili telefonda görsün diye sohbeti "okunmadı" işaretle
  if ((out.iban_gonder || out.acil) && sent) {
    await sock.chatModify({ markRead: false, lastMessages: [sent] }, jid).catch((e) => console.error("unread", e.message));
  }
}

// ---------- Bağlantı ----------
async function connect() {
  const { state, saveCreds } = authState();
  sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.macOS("Pati AI"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) { lastQR = qr; status = "QR bekliyor"; }
    if (connection === "open") { lastQR = null; status = "bağlı ✅"; console.log("WhatsApp bağlı"); await flush(); }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log("bağlantı kapandı", code);
      if (code === DisconnectReason.loggedOut) {
        status = "çıkış yapıldı — yeniden QR gerekli";
        await clearAuth().catch(() => {});
      } else status = "yeniden bağlanıyor";
      setTimeout(() => connect().catch((e) => console.error("connect", e)), code === DisconnectReason.loggedOut ? 2000 : 5000);
    }
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) onMessage(m).catch((e) => console.error("msg", e.message));
  });
}

// ---------- Web (sağlık + QR) ----------
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/qr") {
    if (u.searchParams.get("key") !== KEY) { res.writeHead(401).end("yetkisiz"); return; }
    const img = lastQR ? `<img src="${await QRCode.toDataURL(lastQR, { width: 360, margin: 2 })}">` : "";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>Pati WA</title>
<body style="font:17px system-ui;text-align:center;padding:30px"><h2>🐾 Pati WhatsApp botu</h2><p>Durum: <b>${status}</b></p>${img}
${lastQR ? "<p>WhatsApp Business → Ayarlar → Bağlı cihazlar → Cihaz bağla → bu kodu okut</p>" : ""}</body>`);
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(`Pati WA botu: ${status}`);
}).listen(PORT, () => console.log("web", PORT));

process.on("SIGTERM", async () => { await flush().catch(() => {}); process.exit(0); });
process.on("unhandledRejection", (e) => console.error("unhandled", e));

await loadAuth();
await connect();
