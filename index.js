require("dotenv").config();

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const TelegramBot = require("node-telegram-bot-api");
const OpenAI = require("openai");

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const BOT_USERNAME = (process.env.BOT_USERNAME || "").toLowerCase();
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5.4";

if (!TELEGRAM_BOT_TOKEN) throw new Error("Missing TELEGRAM_BOT_TOKEN in .env");
if (!OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY in .env");

const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });
const client = new OpenAI({ apiKey: OPENAI_API_KEY });

const MEMORY_FILE = path.join(__dirname, "memory.json");
const MAX_MESSAGES_PER_CHAT = 120;
const MAX_EVENTS_PER_CHAT = 60;

/* =========================
   MEMORY
========================= */

function loadMemory() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) {
      return { chats: {} };
    }
    const raw = fs.readFileSync(MEMORY_FILE, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.error("Failed to load memory.json:", err.message);
    return { chats: {} };
  }
}

function saveMemoryToDisk(data) {
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to save memory.json:", err.message);
  }
}

const db = loadMemory();

function ensureChat(chatId) {
  const key = String(chatId);
  if (!db.chats[key]) {
    db.chats[key] = {
      messages: [],
      events: [],
    };
  }
  return db.chats[key];
}

function addMessage(chatId, role, user, text, extra = {}) {
  const chat = ensureChat(chatId);

  chat.messages.push({
    role,
    user,
    text,
    time: new Date().toISOString(),
    ...extra,
  });

  if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
    chat.messages = chat.messages.slice(-MAX_MESSAGES_PER_CHAT);
  }

  saveMemoryToDisk(db);
}

function addEvent(chatId, eventData) {
  const chat = ensureChat(chatId);

  chat.events.push({
    ...eventData,
    time: new Date().toISOString(),
  });

  if (chat.events.length > MAX_EVENTS_PER_CHAT) {
    chat.events = chat.events.slice(-MAX_EVENTS_PER_CHAT);
  }

  saveMemoryToDisk(db);
}

function getRecentMessages(chatId, limit = 40) {
  return ensureChat(chatId).messages.slice(-limit);
}

function getRecentEvents(chatId, limit = 20) {
  return ensureChat(chatId).events.slice(-limit);
}

function buildHistory(chatId, limit = 40) {
  return getRecentMessages(chatId, limit)
    .map((m) => `[${m.time}] ${m.user}: ${m.text}`)
    .join("\n");
}

function buildEventHistory(chatId, limit = 20) {
  return getRecentEvents(chatId, limit)
    .map(
      (e) =>
        `[${e.time}] brand=${e.brand || "-"} | type=${e.type || "-"} | name=${e.campaignName || "-"} | status=${e.status || "-"} | summary=${e.summary || "-"}`
    )
    .join("\n");
}

/* =========================
   HELPERS
========================= */

function normalizeQuestion(text) {
  let q = text || "";

  if (q.toLowerCase().startsWith("/ask")) {
    q = q.replace(/^\/ask(@\w+)?/i, "").trim();
  }

  if (BOT_USERNAME) {
    const regex = new RegExp(`@${BOT_USERNAME}`, "ig");
    q = q.replace(regex, "").trim();
  }

  return q.trim();
}

function mayBeCampaignText(text) {
  if (!text) return false;

  const t = text.toLowerCase();
  const keywords = [
    "campaign",
    "promo",
    "promotion",
    "event",
    "blasting",
    "crm",
    "ads",
    "launch",
    "bonus",
    "free spin",
    "rebate",
    "welcome bonus",
    "daily bonus",
    "活动",
    "促销",
    "推广",
    "投放",
    "短信",
    "首存",
    "奖励",
  ];

  return keywords.some((k) => t.includes(k));
}

// 保留 <b>，其他 HTML 先转义，避免 Telegram HTML 报错
function sanitizeTelegramHtml(text = "") {
  const placeholders = {
    OPEN_B: "___OPEN_B___",
    CLOSE_B: "___CLOSE_B___",
  };

  let safe = String(text)
    .replace(/<b>/gi, placeholders.OPEN_B)
    .replace(/<\/b>/gi, placeholders.CLOSE_B)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(new RegExp(placeholders.OPEN_B, "g"), "<b>")
    .replace(new RegExp(placeholders.CLOSE_B, "g"), "</b>");

  return safe;
}

async function sendLongHtmlMessage(chatId, htmlText, replyToMessageId = null) {
  const MAX_LEN = 3500;
  const finalText = sanitizeTelegramHtml(htmlText || "");

  if (!finalText) {
    await bot.sendMessage(chatId, "⚠️ 没有内容可发送", {
      reply_to_message_id: replyToMessageId || undefined,
    });
    return;
  }

  const chunks = [];
  let remaining = finalText;

  while (remaining.length > MAX_LEN) {
    let chunk = remaining.slice(0, MAX_LEN);

    const lastBreak = chunk.lastIndexOf("\n");
    if (lastBreak > 1800) {
      chunk = chunk.slice(0, lastBreak);
    }

    chunks.push(chunk);
    remaining = remaining.slice(chunk.length).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  for (let i = 0; i < chunks.length; i++) {
    await bot.sendMessage(chatId, chunks[i], {
      reply_to_message_id: i === 0 ? replyToMessageId || undefined : undefined,
      parse_mode: "HTML",
    });
  }
}

async function getTelegramFileUrl(fileId) {
  const res = await axios.get(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile`,
    {
      params: { file_id: fileId },
    }
  );

  const filePath = res?.data?.result?.file_path;
  if (!filePath) {
    throw new Error("Unable to get file_path from Telegram");
  }

  return `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`;
}

/* =========================
   AI LOGIC
========================= */

async function extractCampaignSummary(rawText, sourceUser) {
  const prompt = `
You are a marketing operations assistant.

Task:
Determine whether the following message is a new promotion / campaign / event / blasting update.

Rules:
- If yes, return ONLY valid JSON.
- If no, return ONLY: {"isCampaign": false}
- No markdown.
- No explanation.

JSON schema:
{
  "isCampaign": true,
  "brand": "",
  "type": "",
  "campaignName": "",
  "summary": "",
  "status": "",
  "sourceUser": "${sourceUser}"
}

Message:
${rawText}
`;

  const res = await client.responses.create({
    model: OPENAI_MODEL,
    input: prompt,
  });

  const output = res.output_text || '{"isCampaign": false}';

  try {
    return JSON.parse(output);
  } catch {
    return { isCampaign: false };
  }
}

async function askTextAI(question, chatId) {
  const history = buildHistory(chatId, 40);
  const eventHistory = buildEventHistory(chatId, 20);

  const prompt = `
You are a senior Telegram operations AI assistant.

Reply in SIMPLE HTML format for Telegram.
Use ONLY these tags if needed: <b>
Do NOT use markdown.
Do NOT use tables.
Keep it neat, compact, readable, not messy.
Keep total response under 900 Chinese characters if possible.

You MUST follow this exact structure:

📊 <b>Summary</b>
• ...
• ...

⚠️ <b>Key Issue</b>
• ...
• ...

💡 <b>Insight</b>
• ...
• ...

✅ <b>Action Plan</b>
1. ...
2. ...
3. ...

📌 <b>Priority</b>
• High / Medium / Low — short reason

If information is insufficient, still use the same structure.

Chat History:
${history || "暂无"}

Event History:
${eventHistory || "暂无"}

User question:
${question}
`;

  const res = await client.responses.create({
    model: OPENAI_MODEL,
    input: prompt,
  });

  return res.output_text || "⚠️ <b>暂时没有拿到 AI 回复。</b>";
}

async function askImageAI(imageUrl, userPrompt, chatId) {
  const eventHistory = buildEventHistory(chatId, 20);

  const res = await client.responses.create({
    model: OPENAI_MODEL,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: `
You are a senior campaign analysis AI.

Analyze the image and reply in SIMPLE HTML for Telegram.
Use ONLY these tags if needed: <b>
Do NOT use markdown.
Do NOT use tables in the output.
Keep it neat, compact, readable, not messy.
Keep total response under 1000 Chinese characters if possible.

You MUST follow this exact structure:

📈 <b>Executive Summary</b>
• ...
• ...

📍 <b>Key Findings</b>
• ...
• ...

⚠️ <b>Risks / Gaps</b>
• ...
• ...

💡 <b>Insights</b>
• ...
• ...

✅ <b>Recommended Actions</b>
1. ...
2. ...
3. ...

📌 <b>Priority</b>
• High / Medium / Low — short reason

If the image is related to campaign / promotion / blasting, you may refer to these past events:
${eventHistory || "暂无"}

User request:
${userPrompt || "分析这个图并给我 action plan"}
`
          },
          {
            type: "input_image",
            image_url: imageUrl,
          },
        ],
      },
    ],
  });

  return res.output_text || "⚠️ <b>AI 已读取图片，但暂时没有输出结果。</b>";
}

/* =========================
   TELEGRAM HANDLER
========================= */

bot.on("message", async (msg) => {
  try {
    const chatId = msg.chat.id;
    const text = (msg.text || msg.caption || "").trim();
    const isPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;

    const fromName =
      [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ||
      msg.from?.username ||
      "User";

    if (text) {
      addMessage(chatId, "user", fromName, text, {
        type: isPhoto ? "photo_caption" : "text",
      });

      if (mayBeCampaignText(text)) {
        const extracted = await extractCampaignSummary(text, fromName);

        if (extracted.isCampaign) {
          addEvent(chatId, {
            brand: extracted.brand || "",
            type: extracted.type || "",
            campaignName: extracted.campaignName || "",
            summary: extracted.summary || "",
            status: extracted.status || "Running",
            sourceUser: fromName,
            rawMessage: text,
          });
        }
      }
    }

    const lower = text.toLowerCase();
    const isAsk = lower.startsWith("/ask");
    const isMention = BOT_USERNAME ? lower.includes(`@${BOT_USERNAME}`) : false;

    if (!isAsk && !isMention && !isPhoto) {
      return;
    }

    const question = normalizeQuestion(text);

    // 图片分析
    if (isPhoto) {
      const fileId = msg.photo[msg.photo.length - 1].file_id;
      const imageUrl = await getTelegramFileUrl(fileId);

      await bot.sendChatAction(chatId, "typing");

      const imagePrompt =
        question || "分析这个图，给我整齐、有重点、适合 Telegram 看的 advanced report";

      const reply = await askImageAI(imageUrl, imagePrompt, chatId);

      addMessage(chatId, "assistant", "AI Bot", reply, {
        type: "image_analysis",
      });

      await sendLongHtmlMessage(chatId, reply, msg.message_id);
      return;
    }

    // 没有问题内容
    if (!question) {
      await sendLongHtmlMessage(
        chatId,
        "📝 <b>请输入问题</b>\n• 例如：/ask 之前跑过什么 event\n• 或直接发图让我分析。",
        msg.message_id
      );
      return;
    }

    // 文字分析
    await bot.sendChatAction(chatId, "typing");

    const answer = await askTextAI(question, chatId);

    addMessage(chatId, "assistant", "AI Bot", answer, {
      type: "text_answer",
    });

    await sendLongHtmlMessage(chatId, answer, msg.message_id);
  } catch (err) {
    console.error("Error:", err?.response?.data || err?.message || err);

    try {
      await sendLongHtmlMessage(
        msg.chat.id,
        "⚠️ <b>AI 暂时出问题，请稍后再试。</b>",
        msg.message_id
      );
    } catch (_) {}
  }
});

console.log("Bot is running...");