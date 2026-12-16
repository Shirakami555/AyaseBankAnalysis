/**
 * Ayase Bank v9.2 — Small-Group Hybrid AI Proxy (Cloudflare Worker)
 * Free tier: 100,000 requests/day
 *
 * Environment Variables (Set in Cloudflare Dashboard -> Settings -> Variables & Secrets):
 * - GEMINI_API_KEY   : Your Google AI Studio Gemini API key (Secret)
 * - GROQ_API_KEY     : (Optional) Groq API key fallback if Gemini hits quota (Secret)
 * - GROUP_TOKEN      : Shared group passcode (e.g. "AYASE-GROUP-2026")
 * - RATE_LIMIT_MIN   : Max requests per user per minute (default: 10)
 */

const rateBucket = new Map();

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Ayase-Token",
    "Content-Type": "application/json; charset=utf-8",
  };
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: corsHeaders() });
}

function checkRateLimit(clientKey, maxPerMin) {
  const now = Date.now();
  const windowMs = 60_000;
  let entry = rateBucket.get(clientKey);
  if (!entry || now - entry.start > windowMs) {
    entry = { start: now, count: 0 };
  }
  entry.count += 1;
  rateBucket.set(clientKey, entry);
  return entry.count <= maxPerMin;
}

async function callGemini(apiKey, model, messages) {
  const sysText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .slice(-8)
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "").slice(0, 3000) }],
    }));

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model || "gemini-3.5-flash-lite"
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(sysText ? { system_instruction: { parts: [{ text: sysText }] } } : {}),
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Gemini HTTP ${res.status}`);
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}

async function callGroq(apiKey, messages) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      messages: messages.slice(-8),
      temperature: 0.7,
      max_tokens: 1024,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Groq HTTP ${res.status}`);
  return data.choices?.[0]?.message?.content || "";
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== "POST") {
      return jsonResp({ ok: true, service: "Ayase Hybrid AI Proxy" }, 200);
    }

    // 1. Verify Group Token so outsiders cannot abuse your quota
    if (env.GROUP_TOKEN) {
      const token = request.headers.get("X-Ayase-Token") || "";
      if (token !== env.GROUP_TOKEN) {
        return jsonResp({ error: "รหัสกลุ่ม (Group Token) ไม่ถูกต้อง" }, 401);
      }
    }

    // 2. Per-user rate limit so nobody in the group drains your quota
    const ip = request.headers.get("CF-Connecting-IP") || "anon";
    const maxPerMin = Number(env.RATE_LIMIT_MIN || 10);
    if (!checkRateLimit(ip, maxPerMin)) {
      return jsonResp({ error: "ส่งคำถามถี่เกินไป กรุณารอสัก 1 นาทีแล้วลองใหม่" }, 429);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ error: "Invalid JSON body" }, 400);
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) return jsonResp({ error: "Empty messages" }, 400);

    try {
      if (env.GEMINI_API_KEY) {
        try {
          const reply = await callGemini(env.GEMINI_API_KEY, body.model, messages);
          return jsonResp({ reply, provider: "gemini" });
        } catch (geminiErr) {
          if (env.GROQ_API_KEY) {
            const reply = await callGroq(env.GROQ_API_KEY, messages);
            return jsonResp({ reply, provider: "groq-fallback" });
          }
          throw geminiErr;
        }
      }
      if (env.GROQ_API_KEY) {
        const reply = await callGroq(env.GROQ_API_KEY, messages);
        return jsonResp({ reply, provider: "groq" });
      }
      return jsonResp({ error: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY หรือ GROQ_API_KEY บน Worker" }, 500);
    } catch (err) {
      return jsonResp({ error: err.message || "AI Proxy Error" }, 502);
    }
  },
};
