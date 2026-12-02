// LEL Staff Portal assistant (logic; src/worker.js is the Worker entry): a Cloudflare Worker that reads the
// public LEL layers and answers staff questions with Google Gemini (free tier). If the Gemini key is not
// set, or Gemini fails or hits its free limit, it falls back to the free Cloudflare Workers AI model
// (the AI binding). Read-only: it never writes to ArcGIS.
//
// POST /chat   {"code": "<staff access code>", "messages": [{"role": "user"|"assistant", "content": "..."}]}
//          ->  {"answer": "..."}  or  {"error": "..."}
// GET  /health ->  {"ok": true, "snapshot_as_of": "...", "engine": "gemini" | "workers-ai"}
//
// Secrets (set in Cloudflare, never in GitHub or the page): STAFF_CODE, GEMINI_API_KEY.
// Vars (wrangler.toml): ALLOWED_ORIGINS (comma separated), GEMINI_MODEL (Gemini model id),
// MODEL (Workers AI fallback model id).
// Binding (wrangler.toml): AI.

import { fetchSnapshot } from "./data.js";
import { SYSTEM_RULES, snapshotBlock } from "./prompt.js";

// Main model: Google Gemini. Changing it only needs a new GEMINI_MODEL var in wrangler.toml and a deploy.
export const GEMINI_MODEL = "gemini-3.5-flash";
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
// Gemini counts its own "thinking" against this cap, so it is set well above the length of a short answer.
const GEMINI_MAX_OUTPUT_TOKENS = 4096;
// Fallback: Cloudflare Workers AI model. Changing it only needs a new MODEL var in wrangler.toml and a deploy.
export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_OUTPUT_TOKENS = 700;
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const MAX_TURNS = 12;          // most recent messages kept
const MAX_CHARS = 2000;        // per message
const RATE_LIMIT = 30;         // questions per IP per hour (best effort, per worker instance)

let cache = { at: 0, snapshot: null };
const hits = new Map();

function cors(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = origin && allowed.includes(origin);
  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": ok ? origin : "null",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  };
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });

function limited(ip, now) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE_LIMIT;
}

// Equal-time string compare, so the access code can't be guessed from response timing.
function same(a, b) {
  a = String(a || ""); b = String(b || "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export function cleanMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const out = messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }))
    .slice(-MAX_TURNS);
  while (out.length && out[0].role !== "user") out.shift();
  return out.length && out[out.length - 1].role === "user" ? out : null;
}

async function getSnapshot(fetchFn, now) {
  if (!cache.snapshot || now - cache.at > SNAPSHOT_TTL_MS) {
    cache = { at: now, snapshot: await fetchSnapshot(fetchFn, now) };
  }
  return cache.snapshot;
}

const NO_ANSWER = "Sorry, I didn't get an answer for that. Please try again.";

export async function answer(ai, model, snapshot, messages) {
  const result = await ai.run(model, {
    messages: [{ role: "system", content: SYSTEM_RULES + "\n\n" + snapshotBlock(snapshot) }, ...messages],
    max_tokens: MAX_OUTPUT_TOKENS,
    temperature: 0.2,
  });
  const text = String((result && result.response) || "").trim();
  return text || NO_ANSWER;
}

// Asks Gemini. Throws on any failure (bad key, free limit used up, blocked or empty answer) so the
// caller can fall back to Workers AI. The key goes in a header, never in the URL, so it can't end up in logs.
export async function answerGemini(fetchFn, key, model, snapshot, messages) {
  const res = await fetchFn(GEMINI_URL + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_RULES + "\n\n" + snapshotBlock(snapshot) }] },
      contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS },
    }),
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(data && data.error && data.error.message) || "no detail"}`);
  const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.filter((p) => !p.thought && typeof p.text === "string").map((p) => p.text).join("").trim();
  if (!text) throw new Error("Gemini gave no answer (" + ((data && data.candidates && data.candidates[0] && data.candidates[0].finishReason) || "no candidates") + ")");
  return text;
}

export default {
  async fetch(request, env, ctx, deps = {}) {
    const url = new URL(request.url);
    const { ok, headers } = cors(request.headers.get("Origin"), env);
    if (request.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers });
    const fetchFn = deps.fetch || fetch;
    const now = deps.now || Date.now();

    if (request.method === "GET" && url.pathname === "/health") {
      try {
        const s = await getSnapshot(fetchFn, now);
        return json({ ok: true, snapshot_as_of: s.as_of, mobs: s.mobs.length, engine: env.GEMINI_API_KEY ? "gemini" : "workers-ai" }, 200, headers);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, headers);
      }
    }
    if (request.method !== "POST" || url.pathname !== "/chat") return json({ error: "Not found" }, 404, headers);
    if (!ok) return json({ error: "This page is not allowed to use the assistant." }, 403, headers);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Bad request." }, 400, headers); }
    if (!env.STAFF_CODE || !same(body.code, env.STAFF_CODE)) return json({ error: "Wrong staff access code." }, 401, headers);
    const messages = cleanMessages(body.messages);
    if (!messages) return json({ error: "Ask a question first." }, 400, headers);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (limited(ip, now)) return json({ error: "That's a lot of questions this hour. Please try again shortly." }, 429, headers);

    let snapshot;
    try {
      snapshot = await getSnapshot(fetchFn, now);
    } catch (e) {
      console.error("snapshot failed", e);
      return json({ error: "I couldn't read the Project data just now. Please try again in a minute." }, 502, headers);
    }
    if (env.GEMINI_API_KEY) {
      try {
        const text = await answerGemini(fetchFn, env.GEMINI_API_KEY, env.GEMINI_MODEL || GEMINI_MODEL, snapshot, messages);
        return json({ answer: text, as_of: snapshot.as_of }, 200, headers);
      } catch (e) {
        console.error("gemini failed, using Workers AI", e);
      }
    }
    try {
      const ai = deps.ai || env.AI;
      return json({ answer: await answer(ai, env.MODEL || MODEL, snapshot, messages), as_of: snapshot.as_of }, 200, headers);
    } catch (e) {
      console.error("answer failed", e);
      // Workers AI reports a used-up free daily allowance (and overload) as an error from run().
      const busy = /limit|capacity|neuron|429|exceed/i.test(String((e && e.message) || e));
      return json({ error: busy ? "The assistant has reached today's free limit or is busy. Please try again later." : "Something went wrong answering that." }, 502, headers);
    }
  },
};

export function _resetForTests() { cache = { at: 0, snapshot: null }; hits.clear(); }
