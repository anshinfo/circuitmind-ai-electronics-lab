// CircuitMind — Cloudflare Worker: static assets + secure Gemini AI proxy.
// Provider: Google Gemini API only (official REST). Secret GEMINI_API_KEY is
// server-side only — never sent to the browser, never in code/GitHub.
// Model is configurable via GEMINI_MODEL (must support text + image input).
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_MODEL = "gemini-3.5-flash-lite"; // free tier, text + image input
// One same-provider fallback if the configured model is rate-limited/down.
// Both are free-tier, vision-capable Gemini models. Never a paid model.
const FALLBACK_MODEL = "gemini-4-hydrogen";
// Bump on every deploy-visible change; surfaced in /api/health + asset headers
// so a refresh can be verified to load the new build (no stale cache).
const APP_VERSION = "2026-12-31-codecheck-zoomfix";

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
        // Minimal generationConfig only: gemini-3.5-flash-lite rejects
        // thinkingConfig (and other optional fields) with HTTP 400
        // "Request contains an invalid argument." JSON shape is enforced
        // by the prompt + parseJSON/validation below instead.
        generationConfig: { maxOutputTokens: maxTokens }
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
async function callGemini(env, { prompt, images = [], maxTokens, timeoutMs, budgetMs = 75000, validate }) {
  const deadline = Date.now() + budgetMs; // overall cap across BOTH models
  const primary = env.GEMINI_MODEL || DEFAULT_MODEL;
  const models = [...new Set([primary, FALLBACK_MODEL])];
  const tried = []; let last;
  for (let i = 0; i < models.length; i++) {
    const model = models[i]; tried.push(model);
    const remaining = deadline - Date.now();
    if (i > 0 && remaining < 8000) break; // no time for a useful fallback attempt
    try {
      const text = await geminiOnce(env, model, prompt, images, maxTokens,
        Math.max(5000, Math.min(timeoutMs, remaining)));
      const out = validate(parseJSON(text)); // throws bad_output
      return { provider: "gemini", model, out, attempts: tried.length, models_tried: tried };
    } catch (e) {
      last = e;
      logDiag({ model, status: e.status || 0, category: e.code || "error", attempt: i + 1,
        will_retry: RETRYABLE.has(e.code) && i < models.length - 1 });
      if (!RETRYABLE.has(e.code)) throw e; // auth, invalid_request, refusal: stop
      if (i < models.length - 1 && deadline - Date.now() > 9000) {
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


// ---- Deterministic owned/missing matching (never trust the AI for this) ----
// Mirrored in public/index.html for starter templates; keep both in sync.
const MATCH_STOP = new Set(["module","board","component","components","assortment","assorted","various","pack","set","kit","the","a","an","for","with","and"]);
function normTokens(name) {
  return String(name || "").toLowerCase()
    .replace(/Ω|ω/g, " ohm ").replace(/ohms?\b/g, " ohm ")
    .replace(/[^a-z0-9.]+/g, " ").split(/\s+/).filter(Boolean)
    .map(t => t.replace(/s$/, "")) // resistors->resistor, leds->led, motors->motor
    .filter(t => t && !MATCH_STOP.has(t));
}
// Parse a resistance in ohms: "220Ω", "220 ohm", "220R", "4.7k", "10k ohm", "1M".
function resistorOhms(name) {
  const s = String(name || "").toLowerCase().replace(/Ω|ω/g, " ohm ");
  const m = s.match(/(\d+(?:\.\d+)?)\s*([km])?\s*(?:ohm|r\b)/) ||
            s.match(/(\d+(?:\.\d+)?)\s*([km])\b[^a-z]*resistor/);
  if (!m) return null;
  const v = parseFloat(m[1]) * (m[2] === "k" ? 1000 : m[2] === "m" ? 1e6 : 1);
  return isFinite(v) && v > 0 ? v : null;
}
function isResistor(name) { return /\bresistors?\b/i.test(name || "") || resistorOhms(name) != null; }
function voltageOf(name) {
  const m = String(name || "").toLowerCase().match(/(\d+(?:\.\d+)?)\s*v\b/);
  return m ? parseFloat(m[1]) : null;
}
// Does one owned item satisfy one required item?
function itemMatches(required, owned) {
  // Resistors: value matters. A generic/assorted resistor stock counts
  // (user picks the value); a specific wrong value does NOT count.
  if (isResistor(required)) {
    if (!/\bresistors?\b/i.test(owned)) return false; // photoresistor/LDR is not a resistor
    const variable = /variable|potentiometer|trimpot|preset/i;
    if (variable.test(required) !== variable.test(owned)) return false;
    if (variable.test(required)) return true;
    const need = resistorOhms(required), have = resistorOhms(owned);
    if (need == null || have == null) return true; // generic stock / generic need
    return Math.abs(have - need) / need <= 0.1; // exact value (±10% tolerance band)
  }
  if (/\bresistors?\b/i.test(owned)) return false;
  const rv = voltageOf(required), ov = voltageOf(owned);
  if (rv != null && ov != null && rv !== ov) return false; // 5V need != 12V supply
  const rt = normTokens(required).filter(t => t !== "ohm" && !/^\d+(\.\d+)?v?$/.test(t));
  const ot = normTokens(owned).filter(t => t !== "ohm" && !/^\d+(\.\d+)?v?$/.test(t));
  if (!rt.length || !ot.length) return false;
  const rSet = new Set(rt), oSet = new Set(ot);
  // Match when one side's core tokens are contained in the other
  // ("LED" owned satisfies "red LED"; "HC-SR04 ultrasonic sensor" owned
  // satisfies "ultrasonic sensor") — but a single shared first word like
  // "water" no longer makes a water-level sensor count as a water pump.
  if (rt.every(t => oSet.has(t))) return true;
  // Owned-generic satisfies a qualified need ("LED" -> "red LED") unless the
  // extra required words change the part type ("LED" is not an "LED strip",
  // a plain "motor" is not a "servo motor").
  const TYPE_WORDS = new Set(["strip","servo","stepper","gear","brushless","peristaltic","submersible","capacitive","waterproof","bluetooth","wifi","wireless","solar"]);
  return ot.every(t => rSet.has(t)) && !rt.some(t => !oSet.has(t) && TYPE_WORDS.has(t));
}
function matchInventory(required, inventoryNames) {
  const owned = [], missing = [];
  for (const r of required || [])
    (inventoryNames.some(o => itemMatches(r, o)) ? owned : missing).push(r);
  return { owned, missing };
}

const WIRE_COLORS = ["red","black","yellow","green","blue","orange","white","purple","brown","grey"];
function cleanConnections(p) {
  let list = Array.isArray(p.connections) ? p.connections : [];
  if (!list.length && Array.isArray(p.wiring))
    list = p.wiring.map(w => ({ from_component: w.from, from_pin: "", to_component: w.to, to_pin: "", note: w.note }));
  return list.slice(0, 16).map((c, i) => ({
    from_component: str(c.from_component, 80), from_pin: str(c.from_pin, 30),
    to_component: str(c.to_component, 80), to_pin: str(c.to_pin, 30),
    wire_color: WIRE_COLORS.includes(String(c.wire_color || "").toLowerCase())
      ? String(c.wire_color).toLowerCase() : WIRE_COLORS[i % WIRE_COLORS.length],
    note: str(c.note, 160)
  })).filter(c => c.from_component && c.to_component);
}

// ---- Arduino code validation (deterministic; AI output is never trusted) ----
// Clean the common ways AI code arrives broken: markdown fences around the
// sketch, literal \n escapes instead of real newlines, trailing prose.
function normalizeCode(raw) {
  let c = String(raw || "").replace(/\r\n?/g, "\n").trim();
  const fence = c.match(/```(?:cpp|c\+\+|arduino|ino)?\s*\n([\s\S]*?)(?:```|$)/i);
  if (fence) c = fence[1].trim();
  if ((c.match(/\n/g) || []).length < 3 && /\\n/.test(c))
    c = c.replace(/\\n/g, "\n").replace(/\\t/g, "  ").replace(/\\"/g, '"');
  return c.slice(0, 12000).trim();
}
function stripCommentsStrings(c) {
  return c.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ")
          .replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/'(?:\\.|[^'\\])'/g, "''");
}
const normPin = v => {
  const t = String(v || "").trim().toUpperCase().replace(/\s+/g, "");
  let m = t.match(/^D(\d{1,2})$/); if (m) return m[1];
  m = t.match(/^GPIO(\d{1,2})$/); if (m) return m[1];
  m = t.match(/^A(\d)$/); if (m) return "A" + m[1];
  m = t.match(/^(\d{1,2})$/); if (m) return m[1];
  return null;
};
// Board signal pins named in connections[] (D7/A0/GPIO7), power pins excluded.
function boardPins(connections) {
  const pins = new Set();
  for (const c of connections || [])
    for (const [comp, pin] of [[c.from_component, c.from_pin], [c.to_component, c.to_pin]]) {
      const n = normPin(pin);
      if (n && /arduino|esp32|esp8266|uno|nano|mega|nodemcu|board/i.test(comp || "")) pins.add(n);
    }
  return pins;
}
// Pins the sketch actually drives/reads, resolving named constants.
function codePins(code) {
  const clean = stripCommentsStrings(code), consts = {}, used = new Set();
  for (const m of clean.matchAll(/(?:const\s+)?(?:int|byte|uint8_t|long)\s+([A-Za-z_]\w*)\s*=\s*(A\d|D\d{1,2}|GPIO\s?\d{1,2}|\d{1,2})\s*;/gi)) {
    const n = normPin(m[2]); if (n && /pin/i.test(m[1])) consts[m[1]] = n;
  }
  for (const m of clean.matchAll(/#define\s+([A-Za-z_]\w*)\s+(A\d|D\d{1,2}|\d{1,2})\b/gi)) {
    const n = normPin(m[2]); if (n && /pin/i.test(m[1])) consts[m[1]] = n;
  }
  const fns = "pinMode|digitalWrite|digitalRead|analogRead|analogWrite|tone|noTone|pulseIn|attach";
  for (const m of clean.matchAll(new RegExp("\\b(?:" + fns + ")\\s*\\(\\s*([A-Za-z_]\\w*|A\\d|D\\d{1,2}|\\d{1,2})", "g"))) {
    const n = consts[m[1]] || normPin(m[1]); if (n) used.add(n);
  }
  // Named pin constants count as referenced even via a library object call.
  for (const [name, n] of Object.entries(consts))
    if (new RegExp("\\b" + name + "\\b").test(clean.replace(new RegExp(name + "\\s*=[^;]+;"), ""))) used.add(n);
  return used;
}
function validateArduinoCode(rawCode, connections) {
  const code = normalizeCode(rawCode), issues = [], warnings = [];
  if (!code) issues.push("No Arduino code was generated.");
  if (/```/.test(code)) issues.push("Code contains markdown fences — remove them before uploading.");
  if (/\bTODO\b|placeholder|your code here|add your/i.test(code))
    issues.push("Code is a placeholder, not a complete sketch.");
  if (!/\bvoid\s+setup\s*\(/.test(code)) issues.push("Missing void setup().");
  if (!/\bvoid\s+loop\s*\(/.test(code)) issues.push("Missing void loop().");
  const clean = stripCommentsStrings(code);
  for (const [open, close, label] of [["{","}","braces"],["(",")","parentheses"],["[","]","brackets"]]) {
    const a = clean.split(open).length - 1, b = clean.split(close).length - 1;
    if (a !== b) issues.push("Unbalanced " + label + " (" + a + " open / " + b + " close) — code may be truncated.");
  }
  const want = boardPins(connections), used = codePins(code);
  // Pin agreement is the core promise: diagram/table/code must match.
  for (const n of used) if (want.size && !want.has(n))
    issues.push("Code uses pin " + n + " but the wiring table does not connect it.");
  for (const n of want) if (!used.has(n))
    issues.push("Wiring connects pin " + n + " but the code never uses it.");
  if (!/Serial\.begin\s*\(/.test(code)) warnings.push("No Serial.begin() — debugging output will not work.");
  const libs = [...code.matchAll(/#include\s*[<"]([^>"]+)[>"]/g)].map(m => m[1]);
  return { code, ok: issues.length === 0, issues, warnings,
           pins_used: [...used], board_pins: [...want], libraries: libs };
}

function cleanProject(p, inventoryNames = []) {
  const conns = cleanConnections(p);
  const check = validateArduinoCode(p.code, conns);
  return {
    title: str(p.title || "Untitled invention", 100), pitch: str(p.pitch, 220),
    what: str(p.what, 350), why: str(p.why, 250),
    difficulty: ["Beginner", "Intermediate", "Advanced"].includes(p.difficulty) ? p.difficulty : "Beginner",
    time: str(p.time, 40), required: strArr(p.required, 10),
    // owned/missing recomputed deterministically below — AI values ignored.
    owned: [], missing: [], compatibility: str(p.compatibility, 300),
    alternatives: str(p.alternatives, 200), learning: strArr(p.learning, 4),
    feasibility: str(p.feasibility, 150), next_steps: strArr(p.next_steps, 5),
    // connections[] is the SINGLE SOURCE OF TRUTH: diagram, wiring table and
    // code pin check all derive from it. Legacy wiring[] is converted.
    connections: conns,
    wiring: conns.map(c => ({
      from: c.from_component + " " + c.from_pin,
      to: c.to_component + " " + c.to_pin, note: c.note })),
    code: check.code, code_check: { ok: check.ok, issues: check.issues,
      warnings: check.warnings, pins_used: check.pins_used,
      board_pins: check.board_pins, libraries: check.libraries },
    safety: strArr(p.safety, 4)
  };
}
// Fill owned/missing from the real inventory (resistor values included).
function withMatch(p, inventoryNames) {
  const req = p.required.length ? p.required : [...p.owned, ...p.missing];
  p.required = req;
  Object.assign(p, matchInventory(req, inventoryNames));
  return p;
}

async function generate(env, body, kind) {
  const invItems = (Array.isArray(body.inventory) ? body.inventory : []).slice(0, 40);
  const inventoryNames = invItems.map(c => str(c && c.name, 80)).filter(Boolean);
  // Compact inventory for the prompt: name + qty only (evidence/notes bloat
  // the request and slow generation for no benefit here).
  const inv = JSON.stringify(invItems.map(c => ({
    name: str(c && c.name, 60), qty: Math.max(1, parseInt(c && c.quantity) || 1)
  })).filter(c => c.name));
  const common = `You are an electronics engineer/inventor explaining simply for students. Inventory JSON: ${inv}. Skill: ${str(body.skill || "Beginner", 30)}. Use exact inventory names in "required" for parts the user owns; name any other essential part in "required" too (the server computes owned/missing — do not output them). For resistors always state the value (e.g. "220 ohm resistor"). Never claim buildable if essential parts are missing. Low-voltage DC only, never mains. Arduino code is unverified until tested; wiring is proposed and must be reviewed.
ACCURACY: connections[] is the single source for diagram, wiring table AND code. List EVERY wire (VCC, GND, signals; max 14) with exact component + pin names (e.g. Arduino Uno D7/A0/5V/GND; sensor VCC/GND/OUT). Code must define pin constants matching connections[] and use no other pins. Check 3.3V/5V compatibility, common ground, current (never power motors/pumps/servos/relay coils from GPIO — driver/relay module + suitable supply), I2C/pull-ups. If a pinout is uncertain, say so in compatibility instead of guessing.
BE CONCISE (speed matters): pitch/what/why/compatibility = 1 short sentence each; learning max 3 items; next_steps max 4 short steps; safety max 3; code 25-45 lines with brief comments, complete and compilable: no markdown fences, no TODO/placeholder, define a named const for EVERY D/A/GPIO pin in connections[] and use exactly those pins (no others), pinMode every digital pin, include needed libraries, Serial.begin(9600).`;
  const prompt = kind === "idea"
    ? `${common} User idea: "${str(body.idea, 500)}". Design ONE practical build using owned parts where possible.`
    : `${common} Mode: ${str(body.mode || "own", 20)} (own=only owned parts, few=allow a few missing, dream=big new inventions). Duration: ${str(body.duration || "any", 40)}. Generate exactly 3 diverse, creative, realistic projects (vary: smart home, robotics, IoT, automation, environment, agriculture, security, wearable, assistive, education). Prioritise owned components; avoid basic LED-blink. Vary difficulty.`;
  const shape = ' Return ONLY JSON: {"projects":[{"title":"","pitch":"","what":"","why":"","difficulty":"Beginner|Intermediate|Advanced","time":"","required":[],"compatibility":"","alternatives":"","learning":[],"feasibility":"","next_steps":[],"connections":[{"from_component":"","from_pin":"","to_component":"","to_pin":"","wire_color":"red|black|yellow|green|blue|orange|white|purple","note":""}],"code":"Arduino sketch string","safety":[]}]}';
  const budgetMs = Math.min(85000, Math.max(10000,
    parseInt(env.AI_BUDGET_MS) || 75000)); // overall cap, both models
  const res = await callGemini(env, {
    prompt: prompt + shape,
    maxTokens: kind === "idea" ? 4096 : 6144, // room for complete sketches, still bounded
    timeoutMs: 50000, budgetMs,
    validate: o => { if (!Array.isArray(o.projects) || !o.projects.length) throw new AIError("Gemini JSON had no projects. Please retry.", "bad_output", 502);
      // Never ship broken Arduino code: if a sketch fails the deterministic
      // check (missing setup/loop, unbalanced/truncated, pin mismatch with
      // its own wiring), treat it as bad output so the fallback model retries.
      for (const p of o.projects.slice(0, 3)) {
        const chk = validateArduinoCode(p.code, cleanConnections(p));
        if (!chk.ok) throw new AIError("Gemini code failed validation (" + chk.issues[0] + "). Please retry.", "bad_output", 502);
      }
      return o }
  });
  return {
    provider: res.provider, model: res.model, attempts: res.attempts, models_tried: res.models_tried,
    projects: res.out.projects.slice(0, kind === "idea" ? 1 : 3)
      .map(p => withMatch(cleanProject(p, inventoryNames), inventoryNames))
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
    if (url.pathname === "/sw.js") {
      // Kill-switch service worker: clears every cache and unregisters
      // itself, so no stale page can survive a refresh after a deploy.
      return new Response(
        "self.addEventListener('install',e=>self.skipWaiting());" +
        "self.addEventListener('activate',e=>e.waitUntil((async()=>{" +
        "for(const k of await caches.keys())await caches.delete(k);" +
        "await self.registration.unregister();" +
        "for(const c of await self.clients.matchAll())c.navigate(c.url);})()));",
        { headers: { "content-type": "application/javascript",
            "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
            "service-worker-allowed": "/" } });
    }
    if (!url.pathname.startsWith("/api/")) {
      // Cache-bust: never let browser/CDN serve a stale page after deploy.
      // Strip conditional headers so ASSETS cannot answer 304, then force
      // no-store on the response — every refresh loads the newest build.
      const headers = new Headers(req.headers);
      for (const h of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since"]) headers.delete(h);
      const res = await env.ASSETS.fetch(new Request(req, { headers }));
      const out = new Headers(res.headers);
      out.set("cache-control", "no-store, no-cache, must-revalidate, max-age=0");
      out.set("pragma", "no-cache");
      out.set("expires", "0");
      out.set("x-circuitmind-version", APP_VERSION);
      out.set("cdn-cache-control", "no-store");
      out.set("cloudflare-cdn-cache-control", "no-store");
      out.set("surrogate-control", "no-store");
      out.delete("etag"); out.delete("last-modified");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    }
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
        ok: true, version: APP_VERSION, provider: "gemini", key_configured: !!env.GEMINI_API_KEY,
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
