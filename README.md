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
- **Gemini-powered AI (OpenRouter free fallback)** — real multimodal image understanding + project
  generation on free models (`openrouter/free`, vision model auto-discovered
  from the catalogue), structured JSON validated server-side only.
- **Exciting project cards** — colourful art banners, difficulty colour coding
  (green Beginner / yellow Intermediate / red Advanced), owned ✓ / missing tags,
  and a clear **🛠 Build This** action.

## Features (preserved from v1)
- **AI component recognition** — confidence scores, evidence, friendly
  explanations; uncertain detections are never auto-added, you confirm each one
- **My Component Kit** — confirm/correct/add/remove/search/filter, localStorage
- **AI project discovery** — 5+ projects, 3 modes (Own only / Few missing /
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
in `src/worker.js`. All AI calls (Gemini primary, OpenRouter fallback) are server-side; the key never reaches the
browser or this repo. GitHub Pages alone cannot do this securely — it can only
host the static demo.

```
Browser ──► Cloudflare Worker ──► Gemini API (primary) ──► OpenRouter free (fallback)
              ├─ /api/health    mode + model (no secret exposed)
              ├─ /api/analyze   vision: input_text + input_image data URLs
              ├─ /api/projects  project generation, structured JSON
              └─ /api/idea      idea-to-invention
```

## AI integration (Gemini primary, OpenRouter fallback)
- Endpoint: `POST https://openrouter.ai/api/v1/responses`
- Primary: Google Gemini, secret `GEMINI_API_KEY`, model env `GEMINI_MODEL`
  default `gemini-2.5-flash-lite` (free tier, vision-capable; falls back through
  `gemini-2.5-flash`, `gemini-2.0-flash` on 429/5xx). Get a free key at
  Google AI Studio (aistudio.google.com/apikey).
- Fallback: OpenRouter, model env `OPENROUTER_MODEL`, default `openrouter/free`. For image scans the
  worker discovers a **free vision-capable** model from the OpenRouter model
  catalogue (image input + zero pricing / `:free` variant). It never silently
  switches to a paid model and has no paid fallback.
- **Structured JSON**: prompt-constrained JSON for component scans and project
  ideas, one repair retry on invalid JSON, then server-side
  validation/sanitisation before anything is rendered.
- If the API is unavailable or returns invalid output, the UI shows a clear
  error with a Retry button — AI success is never pretended.
- Protections: same-origin CORS, per-IP rate limit, image type/size/count
  validation, client-side resize/compression, request timeouts, no secret
  logging, no key in frontend code.

## Run locally
```bash
cp .env.example .dev.vars   # put GEMINI_API_KEY in .dev.vars (gitignored)
npx wrangler dev
```

## Deploy (free)
1. Create a free Cloudflare account; install wrangler: `npm i -g wrangler`, `wrangler login`
2. `wrangler secret put GEMINI_API_KEY` ← paste your Gemini key (server-side secret).
   Optionally also `wrangler secret put OPENROUTER_API_KEY` for fallback.
   Or dashboard: Workers & Pages → circuitmind → Settings → Variables and
   Secrets → add secret `GEMINI_API_KEY`.
3. `npx wrangler deploy` → public `https://circuitmind.<your-subdomain>.workers.dev`

## Environment variables
| Name | Where | Default |
|---|---|---|
| `GEMINI_API_KEY` | Worker **secret** only | — (primary; demo mode without any key) |
| `GEMINI_MODEL` | Worker var | `gemini-2.5-flash-lite` |
| `OPENROUTER_API_KEY` | Worker **secret** only | — (fallback) |
| `OPENROUTER_MODEL` | Worker var | `openrouter/free` |

## Known limitations
- AI quality depends on photo clarity and free-model availability (it can
  vary); always confirm
  uncertain identifications.
- Blueprint wiring is *proposed* and must be reviewed; it is not an electrical
  simulation.
- AI Arduino code is unverified until tested on physical hardware.
- Kit/projects persist per-browser (localStorage), no accounts/cloud sync yet.
- Template code is a starter sketch, not complete tested firmware.
- The 3D hero loads Three.js from a CDN; offline it falls back to a gradient.

## Safety
Low-voltage DC only. Never connect mains to hobby circuits. Verify pin voltage
(3.3V vs 5V), polarity, and motor-driver requirements before powering.

## Rate-limit / 429 handling
Free OpenRouter models have provider capacity limits, so a single model can
return HTTP 429. The Worker discovers free models from the OpenRouter
catalogue (vision requests only go to image-capable free models), tries up
to 6 compatible free models with exponential backoff + jitter, respects
short `Retry-After` headers, and never falls back to a paid model. Auth
failures stop immediately. If every free model is busy the API returns
503 `ai_busy` and the UI keeps uploaded images/inventory with a Retry
button. Diagnostics log model, status, category, attempt and duration —
never the API key or image contents.
