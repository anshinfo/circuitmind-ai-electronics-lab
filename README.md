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
- **OpenAI-powered AI** — real multimodal image understanding + project
  generation with strict structured outputs (JSON schema), server-side only.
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
in `src/worker.js`. All OpenAI calls are server-side; the key never reaches the
browser or this repo. GitHub Pages alone cannot do this securely — it can only
host the static demo.

```
Browser ──► Cloudflare Worker ──► OpenAI Responses API (secret key)
              ├─ /api/health    mode + model (no secret exposed)
              ├─ /api/analyze   vision: input_text + input_image data URLs
              ├─ /api/projects  project generation, structured JSON
              └─ /api/idea      idea-to-invention
```

## OpenAI integration
- Endpoint: `POST https://api.openai.com/v1/responses`
- Model: env `OPENAI_MODEL`, default `gpt-4o-mini` (vision-capable). Set any
  current vision-capable OpenAI model. No other provider, no silent fallback.
- **Structured outputs**: strict `json_schema` for component scans and project
  ideas, then server-side validation/sanitisation before anything is rendered.
- If the API is unavailable or returns invalid output, the UI shows a clear
  error with a Retry button — AI success is never pretended.
- Protections: same-origin CORS, per-IP rate limit, image type/size/count
  validation, client-side resize/compression, request timeouts, no secret
  logging, no key in frontend code.

## Run locally
```bash
cp .env.example .dev.vars   # put OPENAI_API_KEY in .dev.vars (gitignored)
npx wrangler dev
```

## Deploy (free)
1. Create a free Cloudflare account; install wrangler: `npm i -g wrangler`, `wrangler login`
2. `wrangler secret put OPENAI_API_KEY` ← paste your OpenAI key (server-side secret).
   Or dashboard: Workers & Pages → circuitmind → Settings → Variables and
   Secrets → add secret `OPENAI_API_KEY`.
3. `npx wrangler deploy` → public `https://circuitmind.<your-subdomain>.workers.dev`

## Environment variables
| Name | Where | Default |
|---|---|---|
| `OPENAI_API_KEY` | Worker **secret** only | — (demo mode without it) |
| `OPENAI_MODEL` | Worker var | `gpt-4o-mini` |

## Known limitations
- AI quality depends on photo clarity and the chosen model; always confirm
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
