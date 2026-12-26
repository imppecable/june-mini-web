# June Mini Web — Worker Node Engine

WhatsApp Multi-Session **Worker Node** powering **June Web** + **Mini-Bot** for [june-mini-hub](https://github.com/imppecable/june-mini-hub).

Each Worker Node runs on a VPS or Pterodactyl panel and handles all WhatsApp Baileys sockets, per-user SQLite `webchat.db` storage, media streaming, and Mini-Bot commands — while reporting live health/heartbeats to your **Render Control Plane (`june-mini-hub`)**.

---

## How Proxy Mode vs Direct Mode Works

- **Proxy Mode (default for Pterodactyl panels / raw `http://IP:PORT`):**
  - Leave `DIRECT_PUBLIC_URL=` blank.
  - Set `WORKER_INTERNAL_URL=http://YOUR_PANEL_IP:YOUR_PORT`.
  - Render automatically proxies `/chat` & `/api/*` over HTTPS so mobile voice notes and clipboard work seamlessly and your raw IP stays hidden.
- **Direct Mode (for a VPS with its own HTTPS domain):**
  - Set `DIRECT_PUBLIC_URL=https://s1.yourdomain.com` (and `WORKER_INTERNAL_URL=https://s1.yourdomain.com`).
  - Render hands users directly to `https://s1.yourdomain.com/sso?token=...` — zero chat/media bandwidth passes through Render!

---

## Quick Start (Worker Connected to Render Hub)

```bash
git clone https://github.com/imppecable/june-mini-web.git
cd june-mini-web
npm install
cp .env.example .env
```

Edit `.env`:
```env
NODE_ID=Node-1
COORDINATOR_URL=https://your-june-mini-hub.onrender.com
CLUSTER_SECRET=same-secret-as-render-hub
WORKER_INTERNAL_URL=http://YOUR_PANEL_IP:YOUR_PORT
DIRECT_PUBLIC_URL=
MAX_SESSIONS=30
```

Start the worker:
```bash
npm start
```

Within seconds you'll see `[worker] Registered with Coordinator (...) as Node-1`, and the node automatically appears on your Render pairing site and `/admin` dashboard!

## Standalone Mode (No Render Required)
Leave `COORDINATOR_URL=` empty to run this repo completely standalone with its own built-in pairing page, login, and `/admin`.

## Tests
```bash
npm test
JUNE_FORCE_SQLJS=1 npm test
```
