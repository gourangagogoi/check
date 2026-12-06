# ReqTrap

A self-hosted webhook inspection tool. Send any HTTP request to a ReqTrap URL and watch it appear in your browser instantly — full headers, body, query params, everything.

**Live:** https://reqtrap-production.up.railway.app

---

## The idea

Debugging webhooks is annoying. You either use webhook.site (no persistence, no control) or add console logs everywhere and redeploy. ReqTrap is the middle ground — capture requests, persist them, inspect them live, and share a session with teammates.

---

## What's under the hood

- Any request to `/in/:token` gets captured and saved to PostgreSQL
- It's pushed to a BullMQ queue for background processing (with retries and a dead-letter queue)
- Connected clients get it over Socket.IO in real time — no polling
- Multiple clients can join a named session, track each other's presence, and share versioned state with optimistic concurrency

---

## Stack

Node.js · Express 5 · TypeScript · Prisma 7 · Neon Postgres · BullMQ · Redis · Socket.IO · Docker · Railway

---

## A few things worth mentioning

**Optimistic concurrency** — shared session state uses a Lua script on Redis to do atomic compare-and-swap. Conflicts come back to the client with the current value so it can retry cleanly.

**Raw body capture** — a custom middleware reads the raw request stream before any body parser touches it, so the original bytes are always preserved regardless of content type.

**Multi-stage Docker build** — TypeScript compiles and Prisma generates in the builder stage with dummy DB URLs. The runner stage gets only compiled output and production deps. Lean image, no dev bloat.

**Horizontal scaling ready** — Redis acts as both the BullMQ store and the Socket.IO pub/sub adapter, so multiple server instances stay in sync.

---

## Run it locally

```bash
git clone https://github.com/gourangagogoi/reqtrap
cd reqtrap/server
```

Create `.env`:

```env
DATABASE_URL="postgresql://your-pooled-url"
DATABASE_URL_UNPOOLED="postgresql://your-direct-url"
REDIS_URL="redis://localhost:6379"
PORT=3000
```

```bash
npm install
npm run db:migrate
npm run dev
```

```bash
curl -X POST http://localhost:3000/in/my-token \
  -H "Content-Type: application/json" \
  -d '{"event": "user.signup"}'
# → {"ok":true,"id":"cm..."}
```