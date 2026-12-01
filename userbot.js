/**
 * ─────────────────────────────────────────────────────────────
 * CyberMitra — Telegram Userbot (Stealth Group Monitor)
 * ─────────────────────────────────────────────────────────────
 *
 * Uses your PERSONAL Telegram account (via MTProto / GramJS)
 * to silently monitor group messages and forward them to the
 * CyberMitra server for fraud / risk analysis.
 *
 * Unlike the Bot API, your account appears as a normal user —
 * no "BOT" tag, no special group privacy settings needed.
 *
 * First-time setup:
 *   1. Get api_id + api_hash from https://my.telegram.org
 *   2. Add them to .env as TELEGRAM_API_ID and TELEGRAM_API_HASH
 *   3. Run `npm run userbot` — you'll be prompted for your phone
 *      number and a login code (sent to your Telegram app).
 *   4. After login, a session string is saved to `userbot.session`
 *      so you won't need to log in again.
 *
 * Usage:
 *   npm run userbot          — run standalone
 *   npm run dev:stealth      — run server + userbot together
 * ─────────────────────────────────────────────────────────────
 */

require('dotenv').config();
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const input = require('input');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ── Configuration ──────────────────────────────────────────
const API_ID = parseInt(process.env.TELEGRAM_API_ID, 10);
const API_HASH = process.env.TELEGRAM_API_HASH || '';
const SERVER_URL = process.env.SERVER_URL || 'http://localhost:3000';
const SESSION_FILE = path.join(__dirname, 'userbot.session');

// Optional: comma-separated list of group IDs or usernames to monitor.
// If empty, ALL groups are monitored.
const MONITORED_GROUPS_RAW = process.env.MONITORED_GROUPS || '';
const MONITORED_GROUPS = MONITORED_GROUPS_RAW
  ? MONITORED_GROUPS_RAW.split(',').map(g => g.trim()).filter(Boolean)
  : [];

// ── Validation ─────────────────────────────────────────────
if (!API_ID || !API_HASH) {
  console.error('❌ TELEGRAM_API_ID and TELEGRAM_API_HASH are required in .env');
  console.error('   Get them from https://my.telegram.org → API development tools');
  process.exit(1);
}

// ── Session persistence ────────────────────────────────────
function loadSession() {
  if (process.env.TELEGRAM_SESSION_STRING && process.env.TELEGRAM_SESSION_STRING.trim()) {
    console.log('🔑 Loaded saved session from TELEGRAM_SESSION_STRING env variable');
    return process.env.TELEGRAM_SESSION_STRING.trim();
  }
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const data = fs.readFileSync(SESSION_FILE, 'utf-8').trim();
      if (data) {
        console.log('🔑 Loaded saved session from userbot.session');
        return data;
      }
    }
  } catch { /* ignore */ }
  return '';
}

function saveSession(sessionString) {
  fs.writeFileSync(SESSION_FILE, sessionString, 'utf-8');
  console.log('💾 Session saved to userbot.session (you won\'t need to log in again)');
  console.log('💡 TIP for Cloud Deployment: Copy this session string to your TELEGRAM_SESSION_STRING env variable:');
  console.log(`\n${sessionString}\n`);
}

// ── Helpers ────────────────────────────────────────────────

/**
 * Get a human-readable group title from a chat entity.
 */
function getGroupTitle(entity) {
  return entity?.title || 'Unknown Group';
}

/**
 * Check if a given chat ID / username should be monitored.
 * If MONITORED_GROUPS is empty, all groups are monitored.
 */
function shouldMonitor(chatId, username) {
  if (MONITORED_GROUPS.length === 0) return true;

  const chatIdStr = chatId?.toString();
  return MONITORED_GROUPS.some(g => {
    // Match by numeric ID
    if (g === chatIdStr) return true;
    // Match by username (with or without @)
    const normalized = g.replace(/^@/, '').toLowerCase();
    return username && username.toLowerCase() === normalized;
  });
}

/**
 * Download media from a message and return it as base64.
 * Returns null if the message has no downloadable media.
 */
async function downloadMediaAsBase64(client, message) {
  try {
    if (!message.media) return null;

    // Only handle photos and documents (videos/gifs)
    const isPhoto = message.media instanceof Api.MessageMediaPhoto;
    const isDocument = message.media instanceof Api.MessageMediaDocument;

    if (!isPhoto && !isDocument) return null;

    // For documents, only handle images and videos
    if (isDocument) {
      const doc = message.media.document;
      if (!doc) return null;
      const mimeType = doc.mimeType || '';
      const isImage = mimeType.startsWith('image/');
      const isVideo = mimeType.startsWith('video/') || mimeType === 'image/gif';
      if (!isImage && !isVideo) return null;
    }

    console.log('    📥 Downloading media...');
    const buffer = await client.downloadMedia(message.media, {});

    if (!buffer || buffer.length === 0) return null;

    return {
      base64: Buffer.from(buffer).toString('base64'),
      isPhoto,
      isVideo: isDocument && (message.media.document?.mimeType?.startsWith('video/') || false),
      mimeType: isDocument ? message.media.document?.mimeType : 'image/jpeg'
    };
  } catch (err) {
    console.error('    ⚠️  Media download failed:', err.message);
    return null;
  }
}

/**
 * Send text to the CyberMitra server for analysis.
 */
async function analyseText(text, senderInfo, groupTitle) {
  try {
    const resp = await axios.post(
      `${SERVER_URL}/analyse`,
      {
        text,
        _platform: `Telegram Group (${groupTitle})`,
        _telegram_user: senderInfo
      },
      { timeout: 15000 }
    );
    return resp.data;
  } catch (err) {
    console.error('    ❌ Server /analyse failed:', err.message);
    return null;
  }
}

/**
 * Send media (image/video) to the CyberMitra server for deepfake analysis.
 */
async function analyseMedia(mediaData, caption, senderInfo, groupTitle) {
  try {
    const payload = {
      text: caption || '',
      _platform: `Telegram Group (${groupTitle})`,
      _telegram_user: senderInfo
    };

    if (mediaData.isPhoto || (!mediaData.isVideo && mediaData.mimeType?.startsWith('image/'))) {
      payload.image_base64 = mediaData.base64;
    } else if (mediaData.isVideo) {
      // For videos, send as base64 — server handles frame extraction
      payload.image_base64 = mediaData.base64;
    }

    const resp = await axios.post(
      `${SERVER_URL}/analyse-deepfake`,
      payload,
      { timeout: 30000 }
    );
    return resp.data;
  } catch (err) {
    console.error('    ❌ Server /analyse-deepfake failed:', err.message);
    return null;
  }
}

/**
 * Report a user's message as spam and block them.
 *
 * Runs on YOUR account via MTProto, so it needs no admin rights.
 * Effect: files a spam report with Telegram for that message and blocks
 * the sender for your account. It does NOT remove them from the group —
 * only a group admin can do that.
 */
async function reportAndBlockUser(client, { userId, chatId, messageId }) {
  const outcome = { reported: false, blocked: false, errors: [] };

  // Resolve the sender once; both calls need a proper input entity.
  let userEntity = null;
  try {
    userEntity = await client.getInputEntity(
      typeof userId === 'string' && /^-?\d+$/.test(userId) ? BigInt(userId) : userId
    );
  } catch (err) {
    outcome.errors.push(`resolve user: ${err.message}`);
  }

  // 1. Report the specific message as spam inside the group.
  if (chatId && messageId) {
    try {
      const peer = await client.getInputEntity(
        /^-?\d+$/.test(String(chatId)) ? BigInt(chatId) : chatId
      );
      await client.invoke(new Api.messages.Report({
        peer,
        id: [Number(messageId)],
        reason: new Api.InputReportReasonSpam(),
        message: 'Fraud / scam message flagged by CyberMitra AI'
      }));
      outcome.reported = true;
    } catch (err) {
      outcome.errors.push(`report: ${err.message}`);
    }
  } else {
    outcome.errors.push('report: missing chat_id or message_id');
  }

  // 2. Block the sender on your account.
  if (userEntity) {
    try {
      await client.invoke(new Api.contacts.Block({ id: userEntity }));
      outcome.blocked = true;
    } catch (err) {
      outcome.errors.push(`block: ${err.message}`);
    }
  }

  return outcome;
}

/**
 * Small local HTTP control surface so server.js can ask the userbot to
 * report/block. Bound to 127.0.0.1 only — never exposed off-machine.
 */
function startControlServer(client) {
  const http = require('http');
  const PORT = parseInt(process.env.USERBOT_CONTROL_PORT, 10) || 3101;

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/report-block')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }

    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e5) req.destroy(); // guard against oversized payloads
    });
    req.on('end', async () => {
      try {
        const { user_id, chat_id, message_id } = JSON.parse(body || '{}');
        if (!user_id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'user_id is required' }));
        }

        console.log(`\n🚨 Report request → user ${user_id} (chat ${chat_id}, msg ${message_id})`);
        const outcome = await reportAndBlockUser(client, {
          userId: user_id, chatId: chat_id, messageId: message_id
        });
        console.log(`    ${outcome.reported ? '✅' : '⚠️'} reported · ${outcome.blocked ? '✅' : '⚠️'} blocked`
          + (outcome.errors.length ? ` · ${outcome.errors.join('; ')}` : ''));

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(outcome));
      } catch (err) {
        console.error('❌ Control server error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`🎛️  Userbot control server listening on 127.0.0.1:${PORT}`);
  });
  server.on('error', (err) => {
    console.warn(`⚠️  Control server could not start on port ${PORT}: ${err.message}`);
    console.warn('    The dashboard "Report & Block" button will not work until this is fixed.');
  });
}

// ── Main ───────────────────────────────────────────────────
async function main() {
  console.log('\n🕵️  CyberMitra Userbot — Stealth Group Monitor');
  console.log('━'.repeat(50));

  const savedSession = loadSession();
  const session = new StringSession(savedSession);

  const client = new TelegramClient(session, API_ID, API_HASH, {
    connectionRetries: 5,
    retryDelay: 1000,
    autoReconnect: true,
    useWSS: true,           // Use WebSocket Secure instead of raw TCP (fixes connection issues)
  });

  // ── Interactive login (first time only) ──
  await client.start({
    phoneNumber: async () => await input.text('📱 Enter your phone number (with country code, e.g. +91...): '),
    password: async () => await input.text('🔒 Enter your 2FA password (if enabled): '),
    phoneCode: async () => await input.text('📲 Enter the login code sent to your Telegram app: '),
    onError: (err) => console.error('❌ Login error:', err.message),
  });

  // Save session for future runs
  const sessionString = client.session.save();
  if (sessionString && sessionString !== savedSession) {
    saveSession(sessionString);
  }

  const me = await client.getMe();
  console.log(`\n✅ Logged in as: ${me.firstName || ''} ${me.lastName || ''} (@${me.username || me.id})`);
  console.log(`🔗 Server URL: ${SERVER_URL}`);

  if (MONITORED_GROUPS.length > 0) {
    console.log(`🎯 Monitoring specific groups: ${MONITORED_GROUPS.join(', ')}`);
  } else {
    console.log('🎯 Monitoring ALL groups you\'re a member of');
  }

  // ── List joined groups for confirmation ─────────────────
  try {
    const dialogs = await client.getDialogs({ limit: 100 });
    const groups = dialogs.filter(d => d.isGroup || d.isChannel);
    console.log(`\n📋 Found ${groups.length} groups/channels in your account:`);
    groups.forEach(g => {
      const id = g.id?.value || g.id;
      console.log(`    • ${g.title} (ID: ${id})`);
    });
    console.log('');
  } catch (err) {
    console.warn('⚠️  Could not list dialogs:', err.message);
  }

  // Expose the report/block control endpoint for the dashboard.
  startControlServer(client);

  console.log('━'.repeat(50));
  console.log('👁️  Listening for group messages... (Ctrl+C to stop)\n');

  // ── Message handler ──────────────────────────────────────
  client.addEventHandler(async (event) => {
    try {
      const message = event.message;
      if (!message) return;

      // Debug: log every incoming event type
      const peerType = message.peerId?.className || message.peerId?.constructor?.name || 'unknown';
      const chatId = message.peerId?.chatId || message.peerId?.channelId || message.peerId?.userId || null;

      // Detect group/supergroup by peer type string (instanceof is unreliable in GramJS)
      const isGroup = peerType === 'PeerChat' || peerType === 'PeerChannel';

      if (!isGroup) return; // Skip private/DM messages

      // Get chat entity for group info
      let chatEntity;
      try {
        chatEntity = await message.getChat();
      } catch (e) {
        console.log(`    ⚠️  Could not resolve chat: ${e.message}`);
        return;
      }

      if (!chatEntity) return;

      const resolvedChatId = chatEntity.id?.value || chatEntity.id;
      const chatUsername = chatEntity.username || '';
      const groupTitle = getGroupTitle(chatEntity);

      // Check if this group should be monitored
      if (!shouldMonitor(resolvedChatId, chatUsername)) return;

      // Skip our own messages
      const senderId = message.senderId?.value || message.senderId;
      const myId = me.id?.value || me.id;
      if (senderId && myId && String(senderId) === String(myId)) return;

      // Get sender info
      let senderUsername = '';
      let senderFirstName = '';
      try {
        const sender = await message.getSender();
        if (sender) {
          senderUsername = sender.username || '';
          senderFirstName = sender.firstName || sender.title || '';
        }
      } catch { /* ignore */ }

      // chat_id + message_id are carried through so the dashboard's
      // "Report & Block" button can act on this exact message later.
      const senderInfo = {
        id: String(senderId || ''),
        username: senderUsername,
        first_name: senderFirstName,
        group_title: groupTitle,
        chat_id: String(resolvedChatId || ''),
        message_id: Number(message.id) || null
      };

      const text = message.text || message.message || '';
      const hasMedia = !!message.media;

      // ── Handle media (photos/videos) ───────────────────
      if (hasMedia) {
        const mediaData = await downloadMediaAsBase64(client, message);
        if (mediaData) {
          const mediaType = mediaData.isVideo ? '🎥 Video' : '🖼️  Photo';
          console.log(`${mediaType} in "${groupTitle}" from @${senderUsername || senderId}`);

          const result = await analyseMedia(mediaData, text, senderInfo, groupTitle);
          if (result) {
            const emoji = { High: '🔴', Medium: '🟡', Low: '🟢' }[result.risk_level] || '⚪';
            console.log(`    ${emoji} ${result.risk_level} risk — ${result.fraud_type}`);
          }
          return; // Don't also analyse the caption as text
        }
      }

      // ── Handle text messages ───────────────────────────
      if (text && text.trim().length >= 5) {
        console.log(`📨 Message in "${groupTitle}" from @${senderUsername || senderId}: "${text.substring(0, 80)}${text.length > 80 ? '...' : ''}"`);

        const result = await analyseText(text, senderInfo, groupTitle);
        if (result) {
          const emoji = { High: '🔴', Medium: '🟡', Low: '🟢' }[result.risk_level] || '⚪';
          console.log(`    ${emoji} ${result.risk_level} risk — ${result.fraud_type}`);
        }
      }

    } catch (err) {
      // Handle Telegram flood-wait errors gracefully
      if (err.seconds) {
        console.warn(`⏳ Telegram flood-wait: pausing ${err.seconds}s before retrying...`);
        await new Promise(r => setTimeout(r, err.seconds * 1000));
      } else {
        console.error('❌ Message handler error:', err.message);
      }
    }
  }, new NewMessage({ incoming: true }));

  // Keep the process alive
  console.log('🟢 Userbot is running. Messages will appear on your CyberMitra dashboard.\n');
}

// ── Entry point ────────────────────────────────────────────
main().catch((err) => {
  console.error('\n❌ Userbot failed to start:', err.message);
  if (err.message.includes('API_ID_INVALID')) {
    console.error('💡 Your TELEGRAM_API_ID is invalid. Get it from https://my.telegram.org');
  }
  if (err.message.includes('API_HASH_INVALID')) {
    console.error('💡 Your TELEGRAM_API_HASH is invalid. Get it from https://my.telegram.org');
  }
  process.exit(1);
});

// Graceful shutdown
process.once('SIGINT', () => {
  console.log('\n👋 Userbot shutting down...');
  process.exit(0);
});
process.once('SIGTERM', () => {
  console.log('\n👋 Userbot shutting down...');
  process.exit(0);
});
