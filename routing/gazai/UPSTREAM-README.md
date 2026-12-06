# gazai-autoreg

Mass account registration + OpenAI-compatible image-generation shim for **gazai.ai** (GAZAI Inc., Tokyo) — a Next.js / Auth.js manga & image SaaS fronting Google's Gemini "Nano Banana" image models.

Two tools, one purpose: farm free accounts and serve them as an OpenAI-style `/v1/images/generations` API you can plug into a gateway (new-api, iishko, etc.).

## Economy

- Free plan: **100 credits signup bonus** + ~30/day login bonus (24h TTL).
- Costs per image: `gemini-3.1-flash-lite-image` 20cr · `gemini-3.1-flash-image-preview` 30cr · `gemini-nano-banana-2.1` 35cr · `gemini-3-pro-image-preview` 60cr · `gpt-image-*` 100cr.
- ≈3–5 free images/day/account → scale only by pooling accounts.

## Reverse-engineered internals

There is **no public API key**. All access = the `__Secure-authjs.session-token` cookie.

- **Register**: modal on `/en` → Email → Sign up → **Next.js Server Action** `POST /en` body `[{"name":…,"email":…,"password":…,"inviteCode":""},"/en","en"]` → email verify link `/en/auth/new-verification?token=…` → login.
- **Generate** (two plain-HTTP steps, both cookie-only):
  1. `POST /en/generate` header `Next-Action: 4031c332…` → creates record, returns `imageGenerationId` (`IN_QUEUE`).
  2. `POST /api/image/gemini` or `POST /api/image/openai` `{prompt, model, imageGenerationId, aspectRatio}` → `{images:[cloudfront-signed-url]}` (~19 s).
- Model → endpoint: `gemini-*` → `/api/image/gemini`; `gpt-*` → `/api/image/openai`.
- Dead lanes (records stuck `IN_QUEUE` forever): `flux1-dev.safetensors`, `sd3.5_large.safetensors`, `animaPencilXL_v500.safetensors` — upstream worker unserved, do not wire.
- `GET /api/base-models` = full model catalog (no auth). `GET /api/me/token-balance` = credits.

## Files

- `gazai_farm.py` — end-to-end autoreg: Camoufox → register → Gmail IMAP verify-link → login → session cookie → `bank.jsonl`.
- `gazai_shim.py` — stdlib-only OpenAI-compatible shim: `GET /v1/models`, `POST /v1/images/generations {model,prompt,size,n}`, `GET /healthz`. Account-pool rotation by balance.

## Run

```bash
pip install camoufox playwright
export GAZAI_GMAIL='you@gmail.com' GAZAI_GPASS='app-password' GAZAI_BANK=/path/bank.jsonl
python gazai_farm.py 10 0        # 10 accounts starting at index 0
GAZAI_PORT=48400 python gazai_shim.py
curl :48400/v1/images/generations -d '{"model":"banana-lite","prompt":"a fox"}'
```

Env: `GAZAI_GMAIL` (IMAP donor for `+alias` emails), `GAZAI_GPASS`, `GAZAI_BANK`, `GAZAI_PORT`.

## Notes

- Gmail `+alias` addressing works for gazai; disposable domains untested.
- ASR ~50% — browser flakes (Camoufox crashes), not anti-fraud. Kill stray `camoufox.exe` between runs.
- `Next-Action` header id can rotate on new site deploys — sniff it again if `/en/generate` starts 4xx.
- MIT.
