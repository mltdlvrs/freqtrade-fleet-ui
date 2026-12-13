# Setup Guide

This guide walks through connecting your Freqtrade bots to Freqtrade Fleet UI, exposing it safely on your network, and customizing how it behaves.

---

## 1. Enable the REST API on each Freqtrade bot

Freqtrade Fleet UI talks to your bots through Freqtrade's standard REST API. Make sure each bot's `config.json` has `api_server` enabled:

```json
"api_server": {
  "enabled": true,
  "listen_ip_address": "0.0.0.0",
  "listen_port": 8080,
  "verbosity": "error",
  "enable_openapi": false,
  "jwt_secret_key": "replace-with-a-long-random-string",
  "CORS_origins": [],
  "username": "freqtrader",
  "password": "replace-with-a-strong-password"
}
```

> **Tip:** If you want to use the **Force Enter** or **Increase Position** controls from the dashboard, your bot's config also needs `"force_entry_enable": true`. All other controls (stop, pause entries, force exit, pair locks, blacklists, reload config) work without it.

Keep each Freqtrade bot's API port (`8080`) on localhost or an internal Docker network—only Freqtrade Fleet UI needs to reach your bots.

---

## 2. Create `fleet.config.json`

Start from the example file:

```bash
cp fleet.config.example.json fleet.config.json
```

Fill in your fleet name and bot list:

```json
{
  "fleet_name": "MY FLEET",
  "subtitle": "Freqtrade Deck",
  "poll_interval_seconds": 5,
  "bots": [
    {
      "id": "bot-trend",
      "name": "Trend Follower",
      "url": "http://freqtrade-trend:8080",
      "username": "freqtrader",
      "password": "your-bot-password",
      "color": "#35e6c0"
    },
    {
      "id": "bot-reversion",
      "name": "Mean Reversion",
      "url": "http://freqtrade-reversion:8080",
      "username": "freqtrader",
      "password": "your-bot-password",
      "color": "#64b5f6"
    }
  ]
}
```

### Config options

- **`fleet_name`** — Main name shown in the top bar, browser tab, and login screen.
- **`subtitle`** — Secondary label shown next to your fleet name (defaults to `Freqtrade Deck`).
- **`poll_interval_seconds`** — Refresh interval in seconds (default `5`, minimum `2`). Raise this to `10`–`15` if you run many bots on a small VPS.
- **`bots[]`** — One entry per Freqtrade instance:
  - `id`: Short unique identifier (no spaces, e.g. `bot-1`, `btc-trend`).
  - `name`: Display name shown in the dashboard.
  - `url`: Base URL of the bot's Freqtrade REST API (without `/api/v1`).
  - `username` / `password`: Must match `api_server.username` and `api_server.password` in that bot's Freqtrade config.
  - `color`: Hex color used for the bot's indicator dot and equity curve line.

> `fleet.config.json` is listed in `.gitignore` so you won't accidentally commit bot passwords.

---

## 3. Connect Docker networking

By default, Docker isolates each `docker-compose.yml` stack on its own private network. Inside the `fleet-ui` container, `http://localhost:8080` points to the UI container itself—not to your Freqtrade bots.

Pick the setup that matches how your bots are running.

---

### Option A: Bots run in Docker on the same host (recommended)

Putting `fleet-ui` and your Freqtrade bots on the same user-defined Docker network lets `fleet-ui` reach each bot by container name (e.g. `http://freqtrade-trend:8080`) without exposing any bot API ports on the host.

> **Important:** Inside a shared Docker network, always use the bot's **container name** and its **internal `api_server.listen_port`** (typically `8080`), even if you mapped a different host port like `8081:8080`.

#### Step 1: Check which network your bots currently use

Run:

```bash
docker ps --format "table {{.Names}}\t{{.Networks}}"
```

Look at the `NETWORKS` column for your Freqtrade containers, then follow whichever case matches:

#### Case A1: All your bots already share one user-defined network

For example, if all your bots are listed under `freqtrade_default` (or another named network that is **not** `bridge`):

1. Uncomment the `networks:` blocks in `freqtrade-fleet-ui/docker-compose.yml` and set the network name:

   ```yaml
   services:
     fleet-ui:
       ...
       networks:
         - freqtrade_default

   networks:
     freqtrade_default:
       external: true
   ```

2. In `fleet.config.json`, set each bot's `url` using its container name from `docker ps` and its internal Freqtrade port (e.g. `http://freqtrade-trend:8080`).

#### Case A2: Your bots are on separate networks, or on the default `bridge` network

If each bot has its own `docker-compose.yml` (so each got its own `<folder>_default` network), or if `docker ps` shows `bridge` (Docker's default `bridge` network does not support container-name DNS), create one shared network and connect your bots + `fleet-ui` to it:

1. **Create a shared network once:**

   ```bash
   docker network create freqtrade-net
   ```

2. **Connect your running Freqtrade bots to `freqtrade-net`:**

   - **Make it permanent (recommended):** In each bot's `docker-compose.yml`, add `freqtrade-net` to the bot service (keep its `default` network if it uses one for anything else):

     ```yaml
     services:
       freqtrade:
         container_name: freqtrade-trend
         ...
         networks:
           - default
           - freqtrade-net

     networks:
       freqtrade-net:
         external: true
     ```

     Then apply the change for each bot:

     ```bash
     docker compose up -d
     ```

   - **Or attach live without restarting your bots right now:**

     ```bash
     docker network connect freqtrade-net freqtrade-trend
     docker network connect freqtrade-net freqtrade-reversion
     ```

     *(This connects immediately with zero downtime, though you should still add `freqtrade-net` to each bot's `docker-compose.yml` so the attachment survives future container recreations.)*

3. **Connect `fleet-ui` to `freqtrade-net`:**

   Uncomment the `networks:` sections in `freqtrade-fleet-ui/docker-compose.yml`:

   ```yaml
   services:
     fleet-ui:
       ...
       networks:
         - freqtrade-net

   networks:
     freqtrade-net:
       external: true
   ```

4. **Set each bot's `url` in `fleet.config.json`** to `http://<container-name>:<internal-port>` (e.g. `http://freqtrade-trend:8080`).

#### Verify container-to-bot connectivity

Once `fleet-ui` is running, test that it can reach a bot directly:

```bash
docker exec freqtrade-fleet-ui python -c "import urllib.request; print(urllib.request.urlopen('http://freqtrade-trend:8080/api/v1/ping', timeout=3).read().decode())"
```

If networking is set up properly, this prints `{"status":"pong"}`.

---

### Option B: Bots run on the host (non-Docker), use published host ports, or live on another server

#### Case B1: Bots run directly on the same Linux host (or publish ports to `127.0.0.1`)

If your bots run in a local Python venv—or in Docker with ports mapped to `127.0.0.1:8081`, `127.0.0.1:8082`, etc.—the simplest approach on **Linux** is host networking for `fleet-ui`:

1. Update `docker-compose.yml` to use `network_mode: host` and bind `HOST=127.0.0.1` (remember that `ports:` is ignored when `network_mode: host` is set):

   ```yaml
   services:
     fleet-ui:
       build: .
       container_name: freqtrade-fleet-ui
       restart: unless-stopped
       network_mode: host
       volumes:
         - ./fleet.config.json:/app/fleet.config.json:ro
       env_file:
         - path: .env
           required: false
       environment:
         - FLEET_CONFIG_PATH=/app/fleet.config.json
         - HOST=127.0.0.1
         - PORT=8088
   ```

   *(If you access the UI over Tailscale, set `HOST=100.x.y.z` to your server's Tailscale IP.)*

2. In `fleet.config.json`, use each bot's localhost port directly (e.g. `http://127.0.0.1:8081`, `http://127.0.0.1:8082`).

#### Case B2: Bots listen on host ports (Docker Desktop on macOS/Windows, or Linux without host networking)

If you want to keep `fleet-ui` on its normal bridge network and reach bots listening on the host:

1. Make sure each bot's API is reachable on the host interface (not restricted solely to `127.0.0.1` on Linux, and firewall-blocked from the public internet).
2. Add `extra_hosts` under `fleet-ui` in `docker-compose.yml`:

   ```yaml
   services:
     fleet-ui:
       ...
       extra_hosts:
         - "host.docker.internal:host-gateway"
   ```

3. In `fleet.config.json`, use `http://host.docker.internal:<host-port>` (for example `http://host.docker.internal:8081`).

#### Case B3: Bots run on another VPS or remote server

- **Over a private VPN (recommended):** Connect both machines with **Tailscale** or **WireGuard**, bind each remote bot's API port to its VPN IP (e.g. `100.x.y.z:8080:8080`), and use `http://100.x.y.z:8080` in `fleet.config.json`.
- **Without a VPN:** Put an HTTPS reverse proxy in front of each remote bot's API and use its `https://...` URL in `fleet.config.json`. Never send Freqtrade API credentials over plain HTTP across the public internet.

---

## 4. Choose how you access the dashboard

### Option A: Private VPN (Tailscale / WireGuard) — recommended

If your server and devices are on Tailscale, you don't need to expose any public port or set up a domain.

1. In `docker-compose.yml`, bind the port to your server's Tailscale IP:

   ```yaml
   ports:
     - "100.x.y.z:8088:8088"
   ```

2. Leave `UI_AUTH_USER` and `UI_AUTH_PASS` empty if you want passwordless access on your tailnet (or set them as well for an extra layer).
3. Start the container and open `http://100.x.y.z:8088`.

### Option B: No VPN (built-in login screen + HTTPS reverse proxy)

If you want to reach the dashboard over the internet without a VPN:

1. **Enable the login screen:**

   Copy `.env.example` to `.env` and fill in your credentials and a random session secret:

   ```bash
   cp .env.example .env
   ```

   ```env
   UI_AUTH_USER=admin
   UI_AUTH_PASS=use-a-long-random-password-here
   UI_SESSION_SECRET=paste-output-of-openssl-rand-hex-32
   UI_SESSION_TTL_HOURS=24
   UI_COOKIE_SECURE=true
   ```

   Generate a random secret with:

   ```bash
   openssl rand -hex 32
   ```

   When `UI_AUTH_USER` and `UI_AUTH_PASS` are set:
   - Unauthenticated visitors are redirected to `/login`.
   - Sessions use signed `HttpOnly` cookies (`SameSite=Lax`).
   - Repeated failed sign-in attempts from the same IP are temporarily rate-limited (`429 Too Many Requests`).
   - Changing `UI_AUTH_PASS` immediately invalidates existing browser sessions.

2. **Put an HTTPS reverse proxy in front of `127.0.0.1:8088`:**

   Keep `ports: ["127.0.0.1:8088:8088"]` in `docker-compose.yml` and terminate TLS with Caddy or Nginx.

   **Caddy example (`Caddyfile`):**

   ```caddyfile
   fleet.yourdomain.com {
       reverse_proxy 127.0.0.1:8088
   }
   ```

   **Nginx example:**

   ```nginx
   server {
       listen 443 ssl http2;
       server_name fleet.yourdomain.com;

       ssl_certificate     /etc/letsencrypt/live/fleet.yourdomain.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/fleet.yourdomain.com/privkey.pem;

       location / {
           proxy_pass http://127.0.0.1:8088;
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

   > **Why HTTPS matters:** Without HTTPS, your login password and session cookie travel in plain text. If you ever open `/login` over plain HTTP on a non-local address, the login page will show a warning banner to remind you.

---

## 5. Start & verify

```bash
docker compose up -d --build
```

Check container status and logs:

```bash
docker compose ps
docker compose logs -f fleet-ui
```

You can also check the health endpoint directly:

```bash
curl http://127.0.0.1:8088/health
```

---

## 6. Running locally without Docker

If you prefer running with Python directly (Python 3.11+):

```bash
python -m venv .venv
source .venv/bin/activate        # On Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
cp fleet.config.example.json fleet.config.json
# Edit fleet.config.json with your bots
uvicorn app.server:app --host 127.0.0.1 --port 8088
```

To enable login locally, export `UI_AUTH_USER` and `UI_AUTH_PASS` before running `uvicorn`.

---

## Troubleshooting

- **A bot shows `OFFLINE` in the dashboard:**
  - Confirm the bot is running and `api_server.enabled` is `true`.
  - Check that the `url`, `username`, and `password` in `fleet.config.json` match the bot.
  - If using Docker, verify `fleet-ui` is attached to the same Docker network as the bot container (`docker network inspect <network>`).
- **Charts show no candles:**
  - Freqtrade only serves `/pair_candles` for pairs currently in the bot's whitelist (or with open trades) and on the bot's configured timeframe (or informative timeframes).
- **Force Enter fails with an error:**
  - Make sure `"force_entry_enable": true` is set in that bot's Freqtrade `config.json`, then reload the bot's config.
- **Logged out after restarting the container:**
  - Set `UI_SESSION_SECRET` in `.env` so the signing key stays stable across restarts.
- **Browser shows a login loop behind a reverse proxy:**
  - Make sure your reverse proxy forwards `X-Forwarded-Proto: https` (or set `UI_COOKIE_SECURE=false` only if you are intentionally testing over plain HTTP on a local LAN).
