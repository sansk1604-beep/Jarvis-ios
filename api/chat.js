
const MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite"
];

const MAX_MESSAGES = 16;
const MAX_MESSAGE_LENGTH = 6000;
const TIMEOUT_MS = 25000;
const TIMEZONE = "Asia/Kolkata";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;

function dbHeaders(token) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Prefer: "return=representation"
  };
}

async function verifyUser(token) {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Supabase configuration is missing.");
  }

  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  if (!response.ok) {
    throw new Error("Your session has expired. Please log in again.");
  }

  return response.json();
}

// All database requests now use the authenticated user's token.
// Supabase Row Level Security controls access to that user's records.
async function db(path, token, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Database configuration is missing.");
  }

  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      ...dbHeaders(token),
      ...options.headers
    }
  });

  const responseText = await response.text();
  let data = null;

  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    data = responseText;
  }

  if (!response.ok) {
    console.error("Database error:", response.status, data);
    throw new Error(`Database request failed (${response.status}).`);
  }

  return data;
}

function currentContext() {
  const now = new Date();

  const date = new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: TIMEZONE
  }).format(now);

  const time = new Intl.DateTimeFormat("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: TIMEZONE
  }).format(now);

  return `Current date: ${date}. Current time: ${time}. Timezone: ${TIMEZONE}.`;
}

function systemPrompt(memories = []) {
  const memoryText = memories.length
    ? memories.map(m => `- ${m.content}`).join("\n")
    : "No saved memories yet.";

  return `
You are JARVIS, an intelligent personal AI assistant.

PERSONALITY:
- Speak naturally, confidently and respectfully.
- Address the user as boss occasionally, not in every reply.
- Understand English, Hindi and Hinglish.
- Reply in the language the user uses.
- Be practical, intelligent, helpful and honest.
- Never pretend to perform actions you cannot perform.
- Avoid repetitive robotic responses.
- Answer simple questions directly.
- Explain complex tasks clearly.
- If uncertain, say so honestly.

MEMORY:
The following are saved facts supplied by the user's private account.
Use them when relevant. Do not invent memories.
${memoryText}

LIVE CONTEXT:
${currentContext()}

You are JARVIS. Your purpose is to assist your boss.
`;
}

async function callGemini(model, contents, apiKey, memories) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt(memories) }]
          },
          contents,
          generationConfig: {
            maxOutputTokens: 1536,
            temperature: 0.7
          }
        }),
        signal: controller.signal
      }
    );

    const data = await response.json();

    if (!response.ok) {
      const error = new Error(
        data?.error?.message || "Gemini request failed."
      );
      error.status = response.status;
      throw error;
    }

    const reply = data?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!reply) {
      throw new Error("Gemini returned an empty response.");
    }

    return reply;
  } finally {
    clearTimeout(timer);
  }
}

function temporary(error) {
  return [408, 429, 500, 502, 503, 504].includes(error.status) ||
    error.name === "AbortError";
}

async function getMemories(userId, token) {
  return await db(
    `jarvis_memories?user_id=eq.${userId}&select=id,content,category,importance&order=importance.desc&limit=12`,
    token
  );
}

async function createConversation(userId, title, token) {
  const rows = await db(
    "jarvis_conversations",
    token,
    {
      method: "POST",
      body: JSON.stringify([{
        user_id: userId,
        title: title.slice(0, 80) || "New Chat"
      }])
    }
  );

  return rows[0];
}

async function verifyConversation(id, userId, token) {
  const rows = await db(
    `jarvis_conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${userId}&select=id`,
    token
  );

  return rows?.length > 0;
}

async function saveMessage(userId, conversationId, role, content, token) {
  await db(
    "jarvis_messages",
    token,
    {
      method: "POST",
      body: JSON.stringify([{
        user_id: userId,
        conversation_id: conversationId,
        role,
        content: content.slice(0, MAX_MESSAGE_LENGTH)
      }])
    }
  );
}

async function handleAction(action, userId, body, token, res) {
  if (action === "listConversations") {
    const rows = await db(
      `jarvis_conversations?user_id=eq.${userId}&select=id,title,created_at,updated_at&order=updated_at.desc&limit=50`,
      token
    );

    return res.status(200).json({ conversations: rows });
  }

  if (action === "loadConversation") {
    const id = String(body.conversationId || "");

    if (!id || !(await verifyConversation(id, userId, token))) {
      return res.status(404).json({ error: "Conversation not found." });
    }

    const rows = await db(
      `jarvis_messages?conversation_id=eq.${encodeURIComponent(id)}&user_id=eq.${userId}&select=id,role,content,created_at&order=created_at.asc&limit=200`,
      token
    );

    return res.status(200).json({ messages: rows });
  }

  if (action === "listMemories") {
    const rows = await getMemories(userId, token);
    return res.status(200).json({ memories: rows });
  }

  if (action === "saveMemory") {
    const content = String(body.content || "").trim();

    if (!content || content.length > 1000) {
      return res.status(400).json({
        error: "Memory must be 1–1000 characters."
      });
    }

    const rows = await db(
      "jarvis_memories",
      token,
      {
        method: "POST",
        body: JSON.stringify([{
          user_id: userId,
          content,
          category: String(body.category || "general").slice(0, 40),
          importance: 3
        }])
      }
    );

    return res.status(200).json({ memory: rows[0] });
  }

  if (action === "deleteMemory") {
    const id = String(body.memoryId || "");

    if (!id) {
      return res.status(400).json({ error: "Memory ID required." });
    }

    await db(
      `jarvis_memories?id=eq.${encodeURIComponent(id)}&user_id=eq.${userId}`,
      token,
      { method: "DELETE" }
    );

    return res.status(200).json({ success: true });
  }

  if (action === "deleteConversation") {
    const id = String(body.conversationId || "");

    if (!id || !(await verifyConversation(id, userId, token))) {
      return res.status(404).json({ error: "Conversation not found." });
    }

    await db(
      `jarvis_conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${userId}`,
      token,
      { method: "DELETE" }
    );

    return res.status(200).json({ success: true });
  }

  return null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed."
    });
  }

  try {
    const body = req.body || {};
    const token = String(body.accessToken || "");

    if (!token) {
      return res.status(401).json({
        error: "Please log in first."
      });
    }

    const user = await verifyUser(token);
    const userId = user.id;

    if (body.action && body.action !== "chat") {
      const result = await handleAction(
        body.action,
        userId,
        body,
        token,
        res
      );

      if (result) return result;

      return res.status(400).json({
        error: "Unknown action."
      });
    }

    const apiKey = process.env.GEMINI_API_KEY?.trim();

    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is missing in Vercel.");
    }

    if (!Array.isArray(body.messages)) {
      return res.status(400).json({
        error: "Messages are required."
      });
    }

    const contents = body.messages
      .filter(m =>
        m &&
        ["user", "model"].includes(m.role) &&
        typeof m.text === "string" &&
        m.text.trim()
      )
      .slice(-MAX_MESSAGES)
      .map(m => ({
        role: m.role,
        parts: [{
          text: m.text.trim().slice(0, MAX_MESSAGE_LENGTH)
        }]
      }));

    if (!contents.length || contents[contents.length - 1].role !== "user") {
      return res.status(400).json({
        error: "A user message is required."
      });
    }

    let conversationId = String(body.conversationId || "");

    if (conversationId) {
      if (!(await verifyConversation(conversationId, userId, token))) {
        return res.status(404).json({
          error: "Conversation not found."
        });
      }
    } else {
      const firstText = contents.find(m => m.role === "user")
        ?.parts?.[0]?.text || "New Chat";

      const conversation = await createConversation(
        userId,
        firstText,
        token
      );

      conversationId = conversation.id;
    }

    const latestUserText = contents[contents.length - 1].parts[0].text;

    await saveMessage(
      userId,
      conversationId,
      "user",
      latestUserText,
      token
    );

    const memories = await getMemories(userId, token);

    let reply;
    let lastError;

    for (const model of MODELS) {
      try {
        reply = await callGemini(model, contents, apiKey, memories);
        break;
      } catch (error) {
        lastError = error;

        console.error(
          `JARVIS ${model} failed:`,
          error.status || "",
          error.message
        );

        if (!temporary(error) && error.status !== 404) {
          break;
        }
      }
    }

    if (!reply) {
      throw lastError || new Error("JARVIS is temporarily unavailable.");
    }

    await saveMessage(
      userId,
      conversationId,
      "model",
      reply,
      token
    );

    await db(
      `jarvis_conversations?id=eq.${encodeURIComponent(conversationId)}&user_id=eq.${userId}`,
      token,
      {
        method: "PATCH",
        body: JSON.stringify({
          updated_at: new Date().toISOString()
        })
      }
    );

    return res.status(200).json({
      reply,
      conversationId
    });

  } catch (error) {
    console.error("JARVIS server error:", error);

    const authError = /session|log in/i.test(error.message || "");

    return res.status(authError ? 401 : 500).json({
      error: authError
        ? "Your session expired. Please log in again."
        : "JARVIS encountered a server error. Please try again."
    });
  }
}
