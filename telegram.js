require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

if (!process.env.TELEGRAM_TOKEN) {
  console.error('❌ TELEGRAM_TOKEN is missing in .env file');
  process.exit(1);
}
if (!process.env.GROQ_API_KEY) {
  console.warn('⚠️  GROQ_API_KEY is missing — analyses will use fallback responses');
}

const bot = new Telegraf(process.env.TELEGRAM_TOKEN);
const SERVER_URL = process.env.SERVER_URL || 'http://localhost:3000';

// Helper: Determine platform source label & chat context
function getChatContext(ctx) {
  const isGroup = ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup';
  const groupTitle = isGroup ? (ctx.chat.title || 'Telegram Group') : null;
  const sourceLabel = isGroup ? `Telegram Group (${groupTitle})` : 'Telegram Bot';
  return { isGroup, groupTitle, sourceLabel };
}

// Commands: Only respond in private 1-on-1 chats
bot.command('start', (ctx) => {
  const { isGroup } = getChatContext(ctx);
  if (isGroup) return; // Silent in groups
  ctx.reply(
    '✅ <b>CyberMitra AI is Active</b>\n\n' +
    '🔍 Send or forward any suspicious message, Instagram link, or Twitter/X link.\n' +
    '🖼️ Send a photo or video to check for deepfakes.\n' +
    '👥 Add me to any Telegram Group to monitor and auto-scan group messages live on your dashboard!\n\n' +
    '<b>Commands</b>\n' +
    '/stats — see total detections & risk breakdown\n' +
    '/status — check if the server is online',
    { parse_mode: 'HTML' }
  );
});

bot.command('status', async (ctx) => {
  const { isGroup } = getChatContext(ctx);
  if (isGroup) return;
  try {
    const r = await axios.get(`${SERVER_URL}/health`, { timeout: 4000 });
    if (r.data?.ok) {
      ctx.reply(`✅ Server is online.\n📡 Dashboard clients connected: ${r.data.clients ?? 0}`);
    } else {
      ctx.reply('⚠️ Server responded but reported an unhealthy state.');
    }
  } catch {
    ctx.reply(`❌ Server unreachable at ${SERVER_URL}\nMake sure server.js is running.`);
  }
});

bot.command('stats', async (ctx) => {
  const { isGroup } = getChatContext(ctx);
  if (isGroup) return;
  try {
    const r = await axios.get(`${SERVER_URL}/stats`, { timeout: 5000 });
    const d = r.data || {};
    const byRisk = d.by_risk || {};
    const top = (d.top_fraud_types || []).slice(0, 3);

    let msg =
      `📊 <b>CYBERMITRA STATS</b> 📊\n\n` +
      `🧮 Total analyses: <b>${d.total || 0}</b>\n` +
      `🔴 High risk:   <b>${byRisk.High || 0}</b>\n` +
      `🟡 Medium risk: <b>${byRisk.Medium || 0}</b>\n` +
      `🟢 Low risk:    <b>${byRisk.Low || 0}</b>`;

    if (top.length) {
      msg += `\n\n🏷️ <b>Top fraud types</b>\n` +
        top.map((f, i) => `${i + 1}. ${f.fraud_type} — ${f.count}`).join('\n');
    }

    await ctx.reply(msg, { parse_mode: 'HTML' });
  } catch (e) {
    console.error('❌ /stats failed:', e.message);
    await ctx.reply(`❌ Could not fetch stats. Is the server running at ${SERVER_URL}?`);
  }
});

// ─── PHOTO → DEEPFAKE / IMAGE ANALYSIS ─────────────────────
bot.on('photo', async (ctx) => {
  try {
    const photos = ctx.message.photo;
    const largest = photos[photos.length - 1];
    const caption = ctx.message.caption || '';
    const { isGroup, groupTitle, sourceLabel } = getChatContext(ctx);

    console.log(`\n🖼️ Telegram photo from @${ctx.from?.username || ctx.from?.id} in ${sourceLabel} (caption: "${caption.substring(0, 60)}")`);
    
    // Only send typing indicator in private DMs (keep groups 100% silent & stealthy)
    if (!isGroup) await ctx.sendChatAction('typing');

    const fileLink = await ctx.telegram.getFileLink(largest.file_id);
    const imgResp = await axios.get(fileLink.href, { responseType: 'arraybuffer', timeout: 15000 });
    const imageBase64 = Buffer.from(imgResp.data).toString('base64');

    const resp = await axios.post(
      `${SERVER_URL}/analyse-deepfake`,
      {
        text: caption,
        image_base64: imageBase64,
        _platform: sourceLabel,
        _telegram_user: {
          id: ctx.from?.id,
          username: ctx.from?.username,
          first_name: ctx.from?.first_name,
          group_title: groupTitle
        }
      },
      { timeout: 30000 }
    );

    const a = resp.data;
    const emoji = { High: '🔴', Medium: '🟡', Low: '🟢' }[a.risk_level] || '⚪';

    // Strictly send reply ONLY in private 1-on-1 chats (ZERO messages sent in group chats)
    if (!isGroup) {
      const v = a.visual_analysis;
      const visualLine = v
        ? `\n🔬 Visual scan: <b>${v.verdict}</b>`
        : '\n🔬 Visual scan: not available';

      await ctx.reply(
        `🎭 <b>DEEPFAKE / IMAGE ANALYSIS</b> 🎭\n\n` +
        `${emoji} Risk Level: <b>${a.risk_level}</b>\n` +
        `🏷️ Type: <b>${a.fraud_type}</b>${visualLine}\n\n` +
        `💬 ${a.action_hindi}\n\n` +
        `<i>📊 Live status updated on dashboard.</i>`,
        { parse_mode: 'HTML' }
      );
    }
  } catch (error) {
    console.error('❌ Telegram photo handler error:', error.message);
    if (!ctx.chat?.type?.includes('group')) {
      await ctx.reply('⚠️ Could not analyse that image. Make sure the server is running.');
    }
  }
});

// ─── VIDEO → FRAME-BY-FRAME DEEPFAKE ANALYSIS ─────────────
bot.on(['video', 'animation'], async (ctx) => {
  try {
    const video = ctx.message.video || ctx.message.animation;
    const caption = ctx.message.caption || '';
    const { isGroup, groupTitle, sourceLabel } = getChatContext(ctx);

    console.log(`\n🎥 Telegram video from @${ctx.from?.username || ctx.from?.id} in ${sourceLabel}`);
    if (!isGroup) await ctx.sendChatAction('typing');

    const fileLink = await ctx.telegram.getFileLink(video.file_id);

    const resp = await axios.post(
      `${SERVER_URL}/analyse-deepfake`,
      {
        text: caption,
        video_url: fileLink.href,
        _platform: sourceLabel,
        _telegram_user: {
          id: ctx.from?.id,
          username: ctx.from?.username,
          first_name: ctx.from?.first_name,
          group_title: groupTitle
        }
      },
      { timeout: 60000 }
    );

    const a = resp.data;
    const emoji = { High: '🔴', Medium: '🟡', Low: '🟢' }[a.risk_level] || '⚪';

    // Strictly send reply ONLY in private 1-on-1 chats (ZERO messages sent in group chats)
    if (!isGroup) {
      await ctx.reply(
        `🎥 <b>FRAME-BY-FRAME VIDEO DEEPFAKE ANALYSIS</b> 🎥\n\n` +
        `${emoji} Risk Level: <b>${a.risk_level}</b>\n` +
        `🏷️ Type: <b>${a.fraud_type}</b>\n\n` +
        `💬 ${a.action_hindi}\n\n` +
        `<i>📊 Live status updated on dashboard.</i>`,
        { parse_mode: 'HTML' }
      );
    }
  } catch (error) {
    console.error('❌ Telegram video handler error:', error.message);
    if (!ctx.chat?.type?.includes('group')) {
      await ctx.reply('⚠️ Could not process that video file.');
    }
  }
});

// ─── MESSAGE (TEXT / GROUP AUTO-FORWARD) ─────────────────────
bot.on('message', async (ctx) => {
  try {
    if (ctx.message.photo || ctx.message.video || ctx.message.animation) return;

    let text = ctx.message.text || ctx.message.caption || '';
    const { isGroup, groupTitle, sourceLabel } = getChatContext(ctx);

    if (ctx.message.forward_origin || ctx.message.forward_from || ctx.message.forward_from_chat) {
      text += '\n[FORWARDED MESSAGE]';
    }

    if (!text || text.trim().length < 5) return;

    console.log(`\n📨 Telegram message in ${sourceLabel} from @${ctx.from?.username || ctx.from?.id}: "${text.substring(0, 80)}..."`);
    if (!isGroup) await ctx.sendChatAction('typing');

    const resp = await axios.post(
      `${SERVER_URL}/analyse`,
      {
        text,
        _platform: sourceLabel,
        _telegram_user: {
          id: ctx.from?.id,
          username: ctx.from?.username,
          first_name: ctx.from?.first_name,
          group_title: groupTitle
        }
      },
      { timeout: 15000 }
    );

    const analysis = resp.data;
    const riskEmoji = { High: '🔴', Medium: '🟡', Low: '🟢' }[analysis.risk_level] || '⚪';

    // Strictly send reply ONLY in private 1-on-1 chats (ZERO messages sent in group chats)
    if (!isGroup) {
      const reply =
        `🚨 <b>CYBERMITRA ANALYSIS</b> 🚨\n\n` +
        `${riskEmoji} Risk Level: <b>${analysis.risk_level}</b>\n` +
        `🏷️ Type: <b>${analysis.fraud_type}</b>\n\n` +
        `💬 ${analysis.action_hindi}\n\n` +
        `<i>📊 Forwarded & visible on your live dashboard.</i>`;

      await ctx.reply(reply, { parse_mode: 'HTML' });
    }

  } catch (error) {
    console.error('❌ Telegram handler error:', error.message);
  }
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

bot.launch()
  .then(() => {
    console.log('🤖 Telegram Bot active in 100% STEALTH mode for Group chats!');
    console.log(`🔗 Server URL: ${SERVER_URL}`);
    console.log('💡 TIP FOR TELEGRAM GROUPS: Turn OFF Privacy Mode in @BotFather (/mybots -> Bot Settings -> Group Privacy -> Turn off) to auto-scan all group messages live on dashboard.\n');
  })
  .catch((err) => {
    console.error('❌ Bot failed to start:', err.message);
    if (err.message.includes('401')) {
      console.error('💡 Your TELEGRAM_TOKEN is invalid. Get a new one from @BotFather.');
    }
    process.exit(1);
  });