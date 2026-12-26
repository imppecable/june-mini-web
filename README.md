# June Mini Web

Multi-session **WhatsApp Mini-Bot + June Web** hosting platform built on Node.js, Express, SQLite, and Baileys (`junexbaileys`).

Users visit one public website, enter their WhatsApp number (or scan a QR code), and instantly get:
- **Their own isolated June Web dashboard** (full chats, media, statuses, calls, reactions, read ticks, search, polls, view-once)
- **Their own isolated Mini-Bot** (`.menu`, `.ping`, `.alive`, `.web`, `.vv`, `.sticker`, `.mode`, `.autostatus`, `.antidelete`, `.antilink`, `.tagall`, `.hidetag`, `.groupinfo`, `.kick`, `.promote`, `.demote`)

---

## Architecture (Track A — In-Process Multi-Session + Multi-Node Ready)

- **One shared Node.js process** manages up to `MAX_SESSIONS` isolated WhatsApp sessions (`Map<phone, Session>`), each with its own:
  - Baileys auth folder (`data/sessions/<phone>/auth/`)
  - SQLite database (`data/sessions/<phone>/webchat.db`)
  - Strictly capped in-memory message/media cache (~45–70 MB RAM per active user)
  - Isolated June Web Express router + signed HttpOnly session cookie
- **Public pairing with protection:**
  - Sliding-window **IP rate limiting** & **phone rate limiting** (`PAIR_RATE_IP_MAX`, `PAIR_RATE_PHONE_MAX`)
  - Configurable `MAX_SESSIONS` capacity cap
  - Automatic cleanup of unfinished pairings after `PAIRING_TTL_SEC`
  - **Staggered startup reconnect queue** (`BOOT_BATCH_SIZE` / `BOOT_BATCH_DELAY_MS`) to prevent WhatsApp reconnect storms after restarts
- **Multi-Node Cluster Support:**
  - Leave `CLUSTER_NODES` empty to run **Standalone All-in-One** on a single panel/VPS.
  - Add `CLUSTER_NODES=https://s1.example.com,https://s2.example.com` + `CLUSTER_SECRET=...` to scale horizontally across multiple servers behind one unified pairing website.

---

## Quick Start (Pterodactyl Panel or VPS)

```bash
git clone https://github.com/imppecable/june-mini-web.git
cd june-mini-web
npm install
cp .env.example .env
# Edit .env (set ADMIN_PASSWORD, PUBLIC_URL, MAX_SESSIONS, PORT)
npm start
```

### Routes
| Path | Description |
|---|---|
| `/` | Public Pairing Page (8-digit Pairing Code + QR Code + live stats) |
| `/login` | Multi-User June Web Sign-In (WhatsApp number + password) |
| `/chat` | Authenticated user's private June Web interface |
| `/admin` | Owner Admin Dashboard (RAM, live sessions, kick/delete, maintenance mode, `MAX_SESSIONS`) |
| `/health` | Lightweight JSON health check |

---

## Running on a Raw Ubuntu VPS (with PM2)

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git ffmpeg
npm install -g pm2
git clone https://github.com/imppecable/june-mini-web.git
cd june-mini-web
npm install
cp .env.example .env
# Edit .env with nano .env
pm2 start index.js --name june-mini-web
pm2 save
pm2 startup
```

## Tests

```bash
npm test
# Also verify pure-JS SQLite fallback:
JUNE_FORCE_SQLJS=1 npm test
```
