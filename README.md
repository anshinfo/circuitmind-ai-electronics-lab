# CircuitMind — Snap. Discover. Build. 🚀

**Your components. Your imagination. Your next invention.**

A playful AI electronics lab for children, students, teachers and makers. Upload a
photo of your Arduino boards, sensors, motors and modules — AI identifies them,
you confirm your kit, and AI invents projects from what you actually own, with
wiring, a circuit blueprint, Arduino code, testing and safety.

**The journey:** 📸 Upload → 🤖 AI spots it → 🧰 Your kit → 💡 Discover → 🛠 Build

## What's new in v2
- **Playful redesign** — bright colours, chunky rounded cards/buttons, friendly
  Baloo 2 / Nunito type, animated micro-interactions, mobile bottom navigation.
- **Interactive 3D hero** (Three.js) — a floating Arduino-style board, ultrasonic
  "eyes" sensor, motor + wheel, glowing LEDs, resistor and battery that bob,
  spin and follow your mouse/finger. Performance-capped (DPR limit, pauses
  off-screen, respects `prefers-reduced-motion`, graceful gradient fallback).
- **Gemini-powered AI** — real multimodal image understanding + project
  generation via the official Google Gemini API, structured JSON validated
  server-side only.
- **Exciting project cards** — colourful art banners, difficulty colour coding
  (green Beginner / yellow Intermediate / red Advanced), owned ✓ / missing tags,
  and a clear **🛠 Build This** action.

## Features (preserved from v1)
- **AI component recognition** — confidence scores, evidence, friendly
  explanations; uncertain detections are never auto-added, you confirm each one
- **My Component Kit** — confirm/correct/add/remove/search/filter, localStorage
- **AI project discovery** — 3 concise projects per run (kept small so Gemini
  answers well inside the timeout; overall 75s budget across both models,
  tunable via `AI_BUDGET_MS`), 3 modes (Own only / Few missing /
  Dream Big), skill + duration filters
- **Idea-to-invention** — describe it, AI designs against your kit
- **Project workspace** — overview, owned/missing components, circuit blueprint
  (zoom/pan/highlight), wiring, editable Arduino code (copy/download `.ino`),
  assembly, testing, safety, save/download project JSON
- **16 curated starter ideas** with rules-based inventory matching — never
  called buildable if essential parts are missing
- **Honest demo mode** when no API key is configured — labelled, never faked

## Architecture
Single Cloudflare Worker (free plan): static assets from `public/` + API routes
in `src/worker.js`. All AI calls go to the Google Gemini API server-side; the key never reaches the
browser or this repo. GitHub Pages alone cannot do this securely — it can only
host the static demo.

```
Browser ──► Cloudflare Worker ──► Google Gemini API (generateContent)
              ├─ /api/health    mode + model; ?test=1 real text call, ?test=image image call
              ├─ /api/analyze   vision: inlineData base64 image parts
              ├─ /api/projects  project generation, structured JSON
              └─ /api/idea      idea-to-invention
```

## AI integration (Google Gemini API only)
- Endpoint: `POST https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent`
  with the `x-goog-api-key` header (secret `GEMINI_API_KEY`, server-side only).
- Model env `GEMINI_MODEL`, default `gemini-3.5-flash-lite` (free tier, text +
  image input). On rate-limit/server errors the worker makes ONE retry on
  `gemini-4-hydrogen`; it never switches to a paid model or another provider.
- Images are sent as Gemini `inlineData` parts (`mimeType` + base64 `data`)
  after MIME/size validation. `generationConfig` is deliberately minimal
  (`maxOutputTokens` only): `gemini-3.5-flash-lite` rejects `thinkingConfig`
  and other optional fields with HTTP 400 "invalid argument".
- **Structured JSON**: enforced by prompt + server-side parse/validation/
  sanitisation before anything is rendered.
- **Real diagnostics**: failures return a stable category — `rate_limited`
  (429), `auth` (401/403), `model_not_found` (404), `invalid_request` (400),
  `provider_unavailable` (5xx), `timeout`, `network`, `invalid_image`,
  `bad_output` (empty/truncated/malformed JSON), `refusal` — with a friendly
  explanation. Server logs record model, status, category, attempt and
  duration; never the API key or image contents.
- **Connection test**: `GET /api/health?test=1` makes a real Gemini text call
  and returns status/model/response time; `?test=image` tests image input.
- Protections: same-origin CORS, per-IP rate limit, image type/size/count
  validation, client-side resize/compression, request timeouts, duplicate
  request prevention in the UI, no secret logging, no key in frontend code.

## Run locally
```bash
cp .env.example .dev.vars   # put GEMINI_API_KEY in .dev.vars (gitignored)
npx wrangler dev
```

## Deploy (free)
1. Create a free Cloudflare account; install wrangler: `npm i -g wrangler`, `wrangler login`
2. `wrangler secret put GEMINI_API_KEY` ← paste your Gemini key (server-side secret).
   Or dashboard: Workers & Pages → circuitmind → Settings → Variables and
   Secrets → add secret `GEMINI_API_KEY`.
3. `npx wrangler deploy` → public `https://circuitmind.<your-subdomain>.workers.dev`

## Environment variables
| Name | Where | Default |
|---|---|---|
| `GEMINI_API_KEY` | Worker **secret** only | — (demo mode without it) |
| `GEMINI_MODEL` | Worker var | `gemini-3.5-flash-lite` |

## Known limitations
- AI quality depends on photo clarity and free-model availability (it can
  vary); always confirm
  uncertain identifications.
- Blueprint wiring is *proposed* and must be reviewed; it is not an electrical
  simulation.
- AI Arduino code passes a deterministic server check before it is shown
  (setup/loop present, brackets balanced/not truncated, no markdown fences
  or placeholders, and code pins exactly match the wiring table's board
  pins); a failing sketch is rejected and the fallback model retries.
  The workspace shows the check result and a "Check code" button re-validates
  edited code. Still unverified until tested on physical hardware.
- Diagram zoom is gentle (12% button steps, max 200%, zooms around the
  centre/pinch point, pan clamped) so it never jumps off-screen.
- Refresh always loads the newest build: assets are served no-store
  (browser + CDN), `/sw.js` is a kill-switch service worker that clears
  caches and unregisters, the page unregisters old service workers, clears
  Cache Storage (localStorage inventory is kept), reloads from bfcache, and
  auto-reloads once if `/api/health` reports a newer version than the page.
- Owned/missing is computed deterministically from your inventory (resistor
  values included: generic/assorted resistor stock counts, a specific wrong
  value does not) — never taken from the AI's own claim.
- Kit/projects persist per-browser (localStorage), no accounts/cloud sync yet.
- Template code is a starter sketch, not complete tested firmware.
- The 3D hero loads Three.js from a CDN; offline it falls back to a gradient.

## Safety
Low-voltage DC only. Never connect mains to hobby circuits. Verify pin voltage
(3.3V vs 5V), polarity, and motor-driver requirements before powering.

## Rate-limit / 429 handling
Gemini free tier has per-minute/per-day quotas. On HTTP 429 the worker makes
one retry on the fallback Gemini model and otherwise returns category
`rate_limited` with a clear message; uploaded images and inventory are kept
in the browser and a Retry button is shown. Auth/invalid-request errors are
never retried and surface with their real category.
