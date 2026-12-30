// CircuitMind — Cloudflare Worker: static assets + secure Gemini AI proxy.
// Provider: Google Gemini API only (official REST). Secret GEMINI_API_KEY is
// server-side only — never sent to the browser, never in code/GitHub.
// Model is configurable via GEMINI_MODEL (must support text + image input).
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_MODEL = "gemini-3.5-flash-lite"; // free tier, text + image input
// One same-provider fallback if the configured model is rate-limited/down.
// Both are free-tier, vision-capable Gemini models. Never a paid model.
const FALLBACK_MODEL = "gemini-4-hydrogen";

const hits = new Map();
function rate(ip, limit) {
  const n = Date.now(), a = (hits.get(ip) || []).filter(t => n - t < 60000);
  a.push(n); hits.set(ip, a); return a.length <= limit;
}
function json(o, s = 200) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}
// Error with a stable machine category + friendly message. Never carries the key.
class AIError extends Error {
  constructor(message, code, status, retryAfter) {
    super(message); this.code = code; this.status = status; this.retryAfter = retryAfter;
  }
}
function logDiag(o) { try { console.log(JSON.stringify({ event: "gemini_attempt", ...o })) } catch {} }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Map a Gemini HTTP failure to a category + honest user-facing explanation.
function classify(status, msg) {
  if (status === 429) return ["rate_limited",
    "Gemini free-tier rate limit / quota reached (HTTP 429). Please wait a minute and retry."];
  if (status === 401 || status === 403 || /api key|permission|unauthenticated/i.test(msg))
    return ["auth",
      "Gemini rejected the server API key (HTTP " + status + "). The site owner needs to check GEMINI_API_KEY."];
  if (status === 404 || /not found|not supported|unknown model/i.test(msg))
    return ["model_not_found",
      "The configured Gemini model was not found (HTTP 404). Check GEMINI_MODEL."];
  if (status === 400 || status === 422)
    return ["invalid_request",
      "Gemini rejected the request as invalid (HTTP " + status + "): " + (msg || "malformed payload").slice(0, 200)];
  if (status >= 500 || status === 408)
    return ["provider_unavailable",
      "Gemini server error (HTTP " + status + "). This is temporary — please retry shortly."];
  return ["provider_error", "Gemini error (HTTP " + status + "): " + (msg || "").slice(0, 200)];
}
const RETRYABLE = new Set(["rate_limited", "provider_unavailable", "timeout", "network", "model_not_found", "bad_output"]);

// One Gemini generateContent call. images: [{mimeType, data(base64)}]
async function geminiOnce(env, model, prompt, images, maxTokens, timeoutMs) {
  const parts = [{ text: prompt }];
  for (const im of images || []) parts.push({ inlineData: { mimeType: im.mimeType, data: im.data } });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const r = await fetch(GEMINI_BASE + encodeURIComponent(model) + ":generateContent", {
      method: "POST", signal: ctl.signal,
      headers: { "x-goog-api-key": env.GEMINI_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          responseMimeType: "application/json",
          temperature: 0.4,
          // Flash models may "think" by default; thinking tokens eat the output
          // budget and add long latency. Structured JSON tasks don't need it.
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    });
    const txt = await r.text();
    let data; try { data = JSON.parse(txt) } catch { data = {} }
    if (!r.ok) {
      const msg = data?.error?.message || "";
      const [code, friendly] = classify(r.status, msg);
      const ra = parseFloat(r.headers.get("retry-after") || "");
      logDiag({ model, status: r.status, category: code, duration_ms: Date.now() - t0,
        provider_message: msg.slice(0, 300) });
      throw new AIError(friendly, code, r.status, isFinite(ra) ? ra : null);
    }
    const cand = data.candidates?.[0];
    if (data.promptFeedback?.blockReason || cand?.finishReason === "SAFETY") {
      logDiag({ model, status: r.status, category: "refusal", duration_ms: Date.now() - t0 });
      throw new AIError("Gemini declined this request (safety filter). Try a clearer photo of the components.", "refusal", 422);
    }
    if (cand?.finishReason === "MAX_TOKENS") {
      logDiag({ model, status: r.status, category: "truncated", duration_ms: Date.now() - t0 });
      throw new AIError("Gemini response was cut off (output limit). Please retry.", "bad_output", 502);
    }
    const text = (cand?.content?.parts || []).map(p => p.text || "").join("");
    if (!text.trim()) {
      logDiag({ model, status: r.status, category: "empty_response", duration_ms: Date.now() - t0 });
      throw new AIError("Gemini returned an empty response. Please retry.", "bad_output", 502);
    }
    logDiag({ model, status: r.status, category: "ok", duration_ms: Date.now() - t0 });
    return text;
  } catch (e) {
    if (e instanceof AIError) throw e;
    const code = e.name === "AbortError" ? "timeout" : "network";
    logDiag({ model, status: 0, category: code, duration_ms: Date.now() - t0 });
    throw new AIError(
      code === "timeout"
        ? "Gemini did not respond in time (network timeout). Please retry."
        : "Could not reach Gemini (network error). Please retry.",
      code, 0, null);
  } finally { clearTimeout(timer) }
}

function parseJSON(t) {
  const s = String(t).replace(/```json|```/g, "").trim();
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i < 0 || j < 0) throw new AIError("Gemini returned text that was not valid JSON. Please retry.", "bad_output", 502);
  try { return JSON.parse(s.slice(i, j + 1)) }
  catch { throw new AIError("Gemini returned malformed JSON. Please retry.", "bad_output", 502) }
}

// Configured model first; on retryable failure, ONE fallback Gemini model.
// Auth/invalid/refusal errors surface immediately with their real category.
async function callGemini(env, { prompt, images = [], maxTokens, timeoutMs, validate }) {
  const primary = env.GEMINI_MODEL || DEFAULT_MODEL;
  const models = [...new Set([primary, FALLBACK_MODEL])];
  const tried = []; let last;
  for (let i = 0; i < models.length; i++) {
    const model = models[i]; tried.push(model);
    try {
      const text = await geminiOnce(env, model, prompt, images, maxTokens, timeoutMs);
      const out = validate(parseJSON(text)); // throws bad_output
      return { provider: "gemini", model, out, attempts: tried.length, models_tried: tried };
    } catch (e) {
      last = e;
      logDiag({ model, status: e.status || 0, category: e.code || "error", attempt: i + 1,
        will_retry: RETRYABLE.has(e.code) && i < models.length - 1 });
      if (!RETRYABLE.has(e.code)) throw e; // auth, invalid_request, refusal: stop
      if (i < models.length - 1) {
        let wait = 600 + Math.random() * 400;
        if (e.retryAfter != null && e.retryAfter <= 3) wait = Math.max(wait, e.retryAfter * 1000);
        await sleep(wait);
      }
    }
  }
  throw last; // real category of the last failure — never a generic "busy"
}

const str = (v, n) => String(v ?? "").slice(0, n);
const strArr = (v, n = 12) => Array.isArray(v) ? v.slice(0, n).map(x => str(x, 300)) : [];
const CATS = ["microcontroller", "sensor", "motor", "display", "led", "passive", "communication", "power", "robotics", "accessory"];

const VISION_PROMPT = `You are an expert electronics component identification assistant for students and makers.
Examine the uploaded photograph(s) carefully. Identify visible electronic components, development boards, modules, sensors, actuators, connectors and accessories.
For every component return name, likely model/part, category, estimated quantity, confidence 0-1, visual evidence, main function in simple friendly words, and notes (important specs only if confidently identifiable).
Distinguish confirmed from uncertain. Do not invent models, specs or quantities. If unreliable, mark unknown/uncertain and ask a follow-up question. Do not assume similar modules are interchangeable.`;

function parseImages(body) {
  const imgs = body.images || [];
  if (!Array.isArray(imgs) || !imgs.length || imgs.length > 4)
    throw new AIError("Send 1-4 images.", "invalid_image", 400);
  return imgs.map(im => {
    const m = typeof im === "string" && im.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw new AIError("Only JPG/PNG/WEBP images are supported.", "invalid_image", 400);
    if (m[2].length > 4_500_000)
      throw new AIError("Image too large after compression (max ~3MB each).", "invalid_image", 400);
    return { mimeType: m[1], data: m[2] };
  });
}

async function analyze(env, body) {
  const images = parseImages(body);
  const shape = ' Return ONLY JSON: {"components":[{"name":"","model":"","category":"microcontroller|sensor|motor|display|led|passive|communication|power|robotics|accessory","quantity":1,"confidence":0.0,"identification_status":"likely_identified|uncertain|unknown","function":"","evidence":"","notes":""}],"uncertain_items":[],"image_summary":"","follow_up_questions":[]}';
  const res = await callGemini(env, {
    prompt: VISION_PROMPT + shape, images, maxTokens: 2048, timeoutMs: 45000,
    validate: o => { if (!Array.isArray(o.components)) throw new AIError("Gemini JSON had no components list. Please retry.", "bad_output", 502); return o }
  });
  const out = res.out;
  out.components = out.components.slice(0, 60).map(c => ({
    name: str(c.name || "Unknown", 120), model: str(c.model, 80),
    category: CATS.includes(c.category) ? c.category : "accessory",
    quantity: Math.max(1, Math.min(999, parseInt(c.quantity) || 1)),
    confidence: Math.max(0, Math.min(1, +c.confidence || 0)),
    identification_status: ["likely_identified", "uncertain", "unknown"].includes(c.identification_status) ? c.identification_status : "uncertain",
    function: str(c.function, 300), evidence: str(c.evidence, 300), notes: str(c.notes, 300)
  }));
  out.uncertain_items = strArr(out.uncertain_items);
  out.image_summary = str(out.image_summary, 500);
  out.follow_up_questions = strArr(out.follow_up_questions, 6);
  return { provider: res.provider, model: res.model, attempts: res.attempts, models_tried: res.models_tried, ...out };
}

const WIRE_COLORS = ["red","black","yellow","green","blue","orange","white","purple","brown","grey"];
function cleanConnections(p) {
  let list = Array.isArray(p.connections) ? p.connections : [];
  if (!list.length && Array.isArray(p.wiring))
    list = p.wiring.map(w => ({ from_component: w.from, from_pin: "", to_component: w.to, to_pin: "", note: w.note }));
  return list.slice(0, 32).map((c, i) => ({
    from_component: str(c.from_component, 80), from_pin: str(c.from_pin, 30),
    to_component: str(c.to_component, 80), to_pin: str(c.to_pin, 30),
    wire_color: WIRE_COLORS.includes(String(c.wire_color || "").toLowerCase())
      ? String(c.wire_color).toLowerCase() : WIRE_COLORS[i % WIRE_COLORS.length],
    note: str(c.note, 300)
  })).filter(c => c.from_component && c.to_component);
}
function cleanProject(p) {
  return {
    title: str(p.title || "Untitled invention", 140), pitch: str(p.pitch, 400),
    what: str(p.what, 800), why: str(p.why, 600),
    difficulty: ["Beginner", "Intermediate", "Advanced"].includes(p.difficulty) ? p.difficulty : "Beginner",
    time: str(p.time, 60), required: strArr(p.required, 24), owned: strArr(p.owned, 24),
    missing: strArr(p.missing, 24), compatibility: str(p.compatibility, 600),
    alternatives: str(p.alternatives, 600), learning: strArr(p.learning),
    feasibility: str(p.feasibility, 300), next_steps: strArr(p.next_steps, 14),
    // connections[] is the SINGLE SOURCE OF TRUTH: diagram, wiring table and
    // code pin check all derive from it. Legacy wiring[] is converted.
    connections: cleanConnections(p),
    wiring: cleanConnections(p).map(c => ({
      from: c.from_component + " " + c.from_pin,
      to: c.to_component + " " + c.to_pin, note: c.note })),
    code: str(p.code, 20000), safety: strArr(p.safety)
  };
}

async function generate(env, body, kind) {
  const inv = JSON.stringify((Array.isArray(body.inventory) ? body.inventory : []).slice(0, 80));
  const common = `You are an experienced electronics engineer, robotics developer and creative inventor who explains things simply for students and teachers. Inventory JSON: ${inv}. Skill: ${str(body.skill || "Beginner", 30)}. Never claim a project is buildable if essential parts are missing — list them under missing. Wiring is proposed and must be reviewed; say so in notes. Arduino code is unverified until tested on hardware; include pin definitions and comments, keep each sketch concise (under 60 lines). Low-voltage DC only, never mains. Keep every text field brief (1-2 sentences) so the JSON stays compact.
ACCURACY RULES (critical): connections[] is the single source of truth for the circuit diagram, wiring table AND code. List EVERY wire: power (VCC/5V/3.3V), ground (GND), and each signal, with exact component names and exact pin names (e.g. Arduino Uno D7, A0, 5V, GND; sensor VCC, GND, OUT). The Arduino code MUST use exactly the pins named in connections[] — define them as named constants at the top (e.g. const int SOIL_PIN = A0;) and never use a pin that is not in connections[]. Check voltage compatibility (3.3V vs 5V logic), common ground, current limits (never power motors/pumps/servos/relays coils directly from a GPIO pin — use a driver/transistor/relay module and a suitable supply), I2C addresses, and pull-up resistors where needed. If a part's exact pinout is uncertain, say so in compatibility instead of guessing.`;
  const prompt = kind === "idea"
    ? `${common} User idea: "${str(body.idea, 500)}". Design ONE practical build that uses owned parts where possible: concept, working principle, architecture, components owned/missing, wiring, Arduino code, assembly/testing steps, safety and improvements.`
    : `${common} Mode: ${str(body.mode || "own", 20)} (own=only owned parts, few=allow a few missing, dream=big new inventions). Duration: ${str(body.duration || "any", 40)}. Generate 5 diverse, creative, realistic projects across smart home, robotics, IoT, automation, environment, agriculture, security, wearable, assistive tech, education and creative inventions. Prioritise owned components; avoid basic LED-blink projects. Vary difficulty: Beginner, Intermediate, Advanced.`;
  const shape = ' Return ONLY JSON: {"projects":[{"title":"","pitch":"","what":"","why":"","difficulty":"Beginner|Intermediate|Advanced","time":"","required":[],"owned":[],"missing":[],"compatibility":"","alternatives":"","learning":[],"feasibility":"","next_steps":[],"connections":[{"from_component":"","from_pin":"","to_component":"","to_pin":"","wire_color":"red|black|yellow|green|blue|orange|white|purple","note":""}],"code":"Arduino sketch string","safety":[]}]}';
  const res = await callGemini(env, {
    prompt: prompt + shape, maxTokens: 8192, timeoutMs: 60000,
    validate: o => { if (!Array.isArray(o.projects) || !o.projects.length) throw new AIError("Gemini JSON had no projects. Please retry.", "bad_output", 502); return o }
  });
  return {
    provider: res.provider, model: res.model, attempts: res.attempts, models_tried: res.models_tried,
    projects: res.out.projects.slice(0, 8).map(cleanProject)
  };
}

async function listModels(env){
 if(!env.GEMINI_API_KEY) return {ok:false,category:"auth",error:"GEMINI_API_KEY is not configured."};
 const t0=Date.now();
 try{
  const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",{headers:{"x-goog-api-key":env.GEMINI_API_KEY}});
  const d=await r.json().catch(()=>({}));
  if(!r.ok){const [code,friendly]=classify(r.status,d?.error?.message||"");return{ok:false,category:code,http_status:r.status,error:friendly,response_ms:Date.now()-t0}}
  const models=(d.models||[]).filter(m=>(m.supportedGenerationMethods||[]).includes("generateContent")).map(m=>String(m.name||"").replace(/^models\//,"")).filter(Boolean).sort();
  return {ok:true,configured_model:env.GEMINI_MODEL||DEFAULT_MODEL,fallback_model:FALLBACK_MODEL,count:models.length,models,response_ms:Date.now()-t0,note:"Listing does not guarantee project eligibility; ?test=1 proves generation."};
 }catch(e){return{ok:false,category:"network",error:"Could not reach Gemini models list.",response_ms:Date.now()-t0}}
}
// Real connection test: actually calls Gemini (text, and optionally image).
// 1x1 red PNG used only to prove the image path accepts inlineData.
const TEST_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
async function healthTest(env, withImage) {
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;
  const base = { provider: "gemini", model, key_configured: !!env.GEMINI_API_KEY };
  if (!env.GEMINI_API_KEY)
    return { ...base, ok: false, mode: "demo", category: "auth",
      error: "GEMINI_API_KEY is not configured on the server." };
  const t0 = Date.now();
  try {
    const prompt = withImage
      ? 'Describe the colour of this image. Return ONLY JSON: {"ok":true,"colour":""}'
      : 'Return ONLY JSON: {"ok":true}';
    const text = await geminiOnce(env, model, prompt,
      withImage ? [{ mimeType: "image/png", data: TEST_PNG }] : [], 256, 30000);
    const parsed = parseJSON(text);
    return { ...base, ok: parsed.ok === true, mode: "live",
      test: withImage ? "image" : "text", response_ms: Date.now() - t0,
      ...(withImage ? { colour: str(parsed.colour, 40) } : {}) };
  } catch (e) {
    return { ...base, ok: false, mode: "live", test: withImage ? "image" : "text",
      response_ms: Date.now() - t0, category: e.code || "error",
      http_status: e.status || 0, error: e.message };
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const origin = req.headers.get("origin");
    if (origin) {
      try { if (new URL(origin).host !== url.host) return json({ error: "Cross-origin API calls are not allowed", code: "invalid_request" }, 403) }
      catch { return json({ error: "Bad origin", code: "invalid_request" }, 403) }
    }
    const model = env.GEMINI_MODEL || DEFAULT_MODEL;
    if (url.pathname === "/api/health") {
      const test = url.searchParams.get("test");
      if (url.searchParams.get("models") === "1") {
        if (!rate("models:" + (req.headers.get("cf-connecting-ip") || "local"), 6))
          return json({ ok: false, category: "rate_limited", error: "Too many model list requests — wait a minute." }, 429);
        return json(await listModels(env));
      }
      if (test === "1" || test === "text" || test === "image") {
        if (!rate("health:" + (req.headers.get("cf-connecting-ip") || "local"), 6))
          return json({ ok: false, category: "rate_limited", error: "Too many health tests — wait a minute." }, 429);
        return json(await healthTest(env, test === "image"));
      }
      return json({
        ok: true, provider: "gemini", key_configured: !!env.GEMINI_API_KEY,
        ai_configured: !!env.GEMINI_API_KEY, model,
        mode: env.GEMINI_API_KEY ? "live" : "demo",
        note: "Add ?test=1 for a real Gemini text call, ?test=image for an image call, ?models=1 to list generateContent models."
      });
    }
    if (req.method !== "POST") return json({ error: "POST only", code: "invalid_request" }, 405);
    if (!rate(req.headers.get("cf-connecting-ip") || "local", 12))
      return json({ error: "Too many requests — wait a minute and retry.", code: "rate_limited", retry: true }, 429);
    if (!env.GEMINI_API_KEY)
      return json({ error: "Demo mode: GEMINI_API_KEY is not configured on the server. Add it as a Cloudflare Worker secret to enable real AI.", code: "auth", demo: true }, 503);
    let body;
    try { body = await req.json() }
    catch { return json({ error: "Invalid JSON body", code: "invalid_request" }, 400) }
    try {
      if (url.pathname === "/api/analyze") return json(await analyze(env, body));
      if (url.pathname === "/api/projects") return json(await generate(env, body, "projects"));
      if (url.pathname === "/api/idea") return json(await generate(env, body, "idea"));
      return json({ error: "Unknown endpoint", code: "invalid_request" }, 404);
    } catch (e) {
      if (e instanceof AIError) {
        const status = e.status === 400 ? 400
          : e.code === "rate_limited" ? 429
          : e.code === "auth" ? 502
          : e.code === "refusal" ? 422 : 502;
        return json({
          error: e.message, code: e.code,
          retry: RETRYABLE.has(e.code),
          retry_after_seconds: e.retryAfter || undefined
        }, status);
      }
      logDiag({ category: "internal", message: String(e && e.message || e).slice(0, 200) });
      return json({ error: "Internal server error. Please retry shortly.", code: "internal", retry: true }, 500);
    }
  }
};
