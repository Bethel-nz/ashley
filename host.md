# Hosting Ashley + WhatsApp Bridge

Plan for exposing Ashley over WhatsApp so she's reachable from anywhere — text first, voice notes once that works, eventually a small VPS for 24/7 availability.

Last updated: 2026-05-10

---

## WhatsApp API options

| Path | Setup time | Cost (solo use) | Risk | When to pick |
|---|---|---|---|---|
| **Meta Cloud API (direct)** | ~30 min | Free (1k conversations/month, ~30 expected) | None | **Recommended** |
| **Baileys** (unofficial WhatsApp Web client) | ~10 min | Free | Account ban risk — low for solo personal use, real long-term | Throwaway prototypes |
| **Twilio WhatsApp** | ~15 min | ~$0.005/msg + Meta's per-conversation fees | None | Only if you already use Twilio |
| **360dialog / Infobip** | varies | Enterprise | None | Not for personal use |

### Why Meta Cloud API direct

- Meta provides a **test phone number** that can send to up to 5 verified destinations without business verification. Solo use → you're the only destination → you skip the entire Facebook Business Verification process.
- The 1,000 conversations/month free tier is more than enough for personal use.
- Official, signed webhooks, no risk of account ban.

### Setup steps

1. Go to [developers.facebook.com](https://developers.facebook.com) → create an app (type: **Business**).
2. Add the **WhatsApp** product to the app.
3. Get your **test phone number** (Meta provides one) and a **temporary access token** (24h validity).
4. In the WhatsApp dashboard, add your personal WhatsApp number to the test recipient list and verify it.
5. Configure a **webhook URL** (Meta will POST inbound messages here) and a **verify token** (a random string of your choosing, used by Meta to confirm endpoint ownership).
6. The dashboard provides curl examples to test sending. Run one to confirm the round trip before writing any code.

Once it works with the test token, swap in a **System User permanent token** so you don't have to refresh every 24h.

---

## Architecture

Ashley already has `ASHLEY_AGENT_MODE === "server"` with `runAgentHttpServer()` (`src/server.ts`) — the entry point for non-TUI invocations. The WhatsApp bridge attaches to that.

```
WhatsApp client (your phone)
        ↓
Meta servers
        ↓ HTTPS POST (signed with HMAC-SHA256)
your /whatsapp/webhook endpoint
        ↓
parse message + sender phone number
        ↓
sessionId = sender_phone   (one session per WhatsApp contact)
        ↓
loop.turn(text)            (Ashley generates a reply)
        ↓
Meta send-message API      (POST reply back to Meta)
        ↓
Meta servers
        ↓
WhatsApp client            (user sees Ashley's reply)
```

### Why per-phone-number = sessionId works for free

ashley-core's memory model already partitions episodic recall by `sessionId`. WhatsApp DMs are *also* "long-running coherent thread per user." The mapping is 1:1 with no new abstractions:

- One WhatsApp contact → one continuous Ashley session, regardless of message gaps.
- ashley-core's facts and recall stay scoped per contact automatically.
- If you ever add multiple WhatsApp contacts, each one gets isolated memory for free.

### Voice notes (both directions)

WhatsApp supports audio messages as a first-class message type. Once text works, voice is a natural next step:

**Inbound (user sends voice note → Ashley):**
1. Webhook receives a `messages.audio` payload with `id` field.
2. Hit Meta's media endpoint to get a download URL: `GET /{media_id}`.
3. Download the audio (encrypted .ogg or .opus).
4. Run STT — either ElevenLabs realtime STT (already wired) or OpenAI Whisper for one-shot.
5. Feed the transcript to `loop.turn`.

**Outbound (Ashley speaks back as voice note):**
1. Take Ashley's reply text → `ElevenLabsTtsProvider.synthesize` (already in `src/voice/providers/elevenlabs-tts.ts`).
2. Upload the resulting MP3 to Meta's media endpoint: `POST /{phone_number_id}/media`.
3. Send a message of type `audio` referencing the uploaded media ID.

Net effect: user talks to Ashley in voice notes, Ashley replies in voice notes with the picked ElevenLabs voice. Qualitatively different from text-only — closer to Pi/Sesame voice mode than to a chatbot.

---

## Hosting

### Option 1 — Cloudflare Tunnel from your Mac (free, fast)

```sh
brew install cloudflared
cloudflared tunnel --url http://localhost:3000
# Cloudflare prints a public HTTPS URL — use that as the Meta webhook URL
```

**Pros:**
- Zero cost.
- Deploy by saving a file (no rebuild/redeploy).
- HTTPS handled by Cloudflare.

**Cons:**
- When your Mac sleeps, Ashley sleeps. Inbound messages queue at Meta and arrive when you wake up — but real-time replies aren't possible.
- Single point of failure (your laptop).
- Tunnel URL is regenerated each launch unless you set up a named tunnel.

**Use this for:** initial validation of the WhatsApp loop. Get the round trip working in an afternoon, then move on.

### Option 2 — Cheap VPS (~$5/mo, true 24/7)

Recommended providers:
- **Hetzner CX22** — €4.50/mo, 2 vCPU / 4 GB RAM / 40 GB SSD. Best price/perf in 2026.
- **DigitalOcean basic droplet** — $6/mo, 1 vCPU / 1 GB RAM / 25 GB SSD.
- **Linode Nanode** — $5/mo, similar specs to DO.

**What runs there:**
- `ashley-core` Rust binary (cross-compiled for Linux x86_64 from the Mac).
- `ashley-agent` Bun script (Bun has Linux binaries — no rebuild needed).
- Caddy or Cloudflare in front for automatic HTTPS.
- SQLite memory file lives on the VM disk; back up to S3/B2 nightly.

**Deploy flow:**
```sh
# Build core for Linux from Mac
cargo build --release --target x86_64-unknown-linux-gnu -p ashley-core

# Ship binary + agent source
rsync -avz --exclude node_modules \
  ashley-core/target/x86_64-unknown-linux-gnu/release/ashley-core \
  ashley-agent/ \
  user@vps:/opt/ashley/

# Run as systemd unit on VPS
systemctl enable --now ashley
```

**Use this for:** once Option 1 has proven the loop works, move here. The migration is straightforward because the architecture is the same — just a different host.

### Option 3 (skip) — Fly.io / Railway / Render

Not recommended for this use case. Bun + Rust together is awkward to deploy on PaaS platforms; cargo build at deploy time is slow (3-5 min per push). VPS gives you faster iteration once the binary is built.

---

## Security

**Verify Meta's webhook signature on every inbound request.**

Meta signs the body with HMAC-SHA256 using your **App Secret**. The signature comes in `X-Hub-Signature-256: sha256=<hex>`. Without verification, anyone who finds your webhook URL can fake messages and trigger Ashley's tools.

Given Ashley's tool surface — filesystem access, screen observation, shell execution — this is **load-bearing**. Skipping it is the kind of thing that gets your Mac compromised.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyMetaSignature(rawBody: string, signature: string, appSecret: string): boolean {
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return signature.length === expected.length &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

Reject any request that fails this check with 403 — don't process it, don't log the body.

Other guardrails:
- Whitelist allowed sender phone numbers in the webhook handler. Reject anything not from your verified contacts.
- Set the **verify token** in Meta's webhook config to a random 32+ char string. Only you and Meta know it.
- Use a permanent token via System User (not a personal access token) so a leaked token is scoped narrowly.

---

## Recommended path

Single evening of work to get end-to-end:

1. **Set up Meta Cloud API** (~30 min) — get test number, token, verify webhook can be configured.
2. **Add `/whatsapp/webhook` endpoint** to `ashley-agent`'s server mode (~50 lines: signature verify, parse, dispatch to `loop.turn`, send reply).
3. **Cloudflare Tunnel** to expose it.
4. **Send the first text** — Ashley replies, you've got it working.

Then iterate:

5. **Voice notes both directions** (~150 lines additional, plus Meta media upload/download).
6. **VPS migration** when you actually want 24/7.
7. **Per-contact memory isolation already works** thanks to `sessionId`.

---

## Open questions to decide before starting

1. **Cloud API direct, or scaffold Baileys too** as fallback in case verification gets annoying?
2. **Voice notes both directions, or text-only first**?
3. **Hosting target now** (Mac + Cloudflare Tunnel) **or wire it future-ready** for VPS deploy from the start?

Default recommendation: **Cloud API direct, text-first, Mac+tunnel for now.** Validates the loop in one evening, then voice and VPS layer on top.
