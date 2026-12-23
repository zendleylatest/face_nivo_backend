const OpenAI = require("openai");
const { getOpenAiApiKey } = require("../services/openAiKeyService");
const { recordOpenAiUsage } = require("../services/openAiUsageService");
const ChatUsage = require("../models/chatUsageModel");
const { computeUserIsPro } = require("../services/careLimitService");

// Face Nivo coach proxy. The app sends scan numbers only (never images);
// the OpenAI key stays on the server (key service, falling back to OPENAI_API_KEY).

const MAX_SYSTEM = 2000;
const MAX_PROMPT = 6000;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 20;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > MAX_PER_WINDOW;
}

// Product limits (spec: free 8 messages per calendar month, Pro fair use 50 a day).
const FREE_PER_MONTH = Number(process.env.COACH_FREE_PER_MONTH || 8);
const PRO_PER_DAY = Number(process.env.COACH_PRO_PER_DAY || 50);

/** Coach replies this user already got in the current window (UTC). */
async function coachUsage(userId, pro) {
  const now = new Date();
  const since = pro
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const used = await ChatUsage.countDocuments({ userId, requestType: "coach", createdAt: { $gte: since } });
  const limit = pro ? PRO_PER_DAY : FREE_PER_MONTH;
  return { used, limit, remaining: Math.max(0, limit - used), period: pro ? "day" : "month" };
}

let client = null;
let clientKey = "";

async function getClient() {
  const key = await getOpenAiApiKey();
  if (!key) return null;
  if (!client || key !== clientKey) {
    client = new OpenAI({ apiKey: key });
    clientKey = key;
  }
  return client;
}

async function coach(req, res) {
  try {
    if (req.authUser?.isBanned) {
      return res.status(403).json({ error: "Your account is banned. Please contact support.", bannedReason: req.authUser.bannedReason || "" });
    }
    if (rateLimited(req.ip)) {
      return res.status(429).json({ error: "Too many requests" });
    }
    const pro = computeUserIsPro(req.authUser);
    const quota = await coachUsage(req.authUser._id, pro);
    if (quota.remaining <= 0) {
      return res.status(429).json({
        code: pro ? "COACH_FAIR_USE" : "COACH_LIMIT",
        error: pro ? "Daily fair-use limit reached" : "Monthly free messages used",
        ...quota,
      });
    }

    const system = typeof req.body?.system === "string" ? req.body.system.trim() : "";
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_PROMPT || system.length > MAX_SYSTEM) {
      return res.status(400).json({ error: "Invalid prompt" });
    }

    const openai = await getClient();
    if (!openai) return res.status(503).json({ error: "AI is not configured" });

    const completion = await openai.chat.completions.create({
      model: (process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),
      temperature: 0.5,
      max_tokens: 300,
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content: prompt },
      ],
    });
    recordOpenAiUsage({ userId: req.authUser?._id, requestType: "coach", model: completion.model, completion });
    const text = completion.choices?.[0]?.message?.content?.trim();
    if (!text) return res.status(502).json({ error: "Empty AI response" });
    return res.json({ text, limit: quota.limit, remaining: Math.max(0, quota.remaining - 1), period: quota.period });
  } catch (e) {
    console.error("[coach]", e.message);
    return res.status(502).json({ error: "AI request failed" });
  }
}

module.exports = { coach };
