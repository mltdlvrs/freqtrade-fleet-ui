<p align="center">
  <img src="docs/hero-banner.jpg" alt="Freqtrade Fleet UI" width="100%" />
</p>

<h1 align="center">Freqtrade Fleet UI</h1>

<p align="center">
  A modern take on the Freqtrade UI, focused on clean UI/UX and feature parity across one or many bots.
</p>

---

**Freqtrade Fleet UI** is an alternative web interface for [Freqtrade](https://www.freqtrade.io/) built with a focus on layout clarity, readable data density, and day-to-day usability—while aiming for feature parity with Freqtrade's standard controls and charts.

It connects directly to each bot's built-in REST API, works just as well for a single bot or a multi-bot fleet, and lets you switch between a combined overview and any individual instance with one click. It runs as a small Python container alongside your bots and doesn't require its own database.

## What you get

- **Combined & per-bot overview** — See total equity, open/closed P&L, margin usage, win/loss stats, and recent equity curves across every bot, or click any bot to filter the whole screen down to that instance.
- **Cross-bot exposure & overlap** — Spot immediately when two strategies are holding the same pair, and see your net long/short exposure per asset.
- **Position & scaling history** — Inspect every fill on a trade (initial entry, DCA / scale-ins, partial exits, locked profit, entry tags, and exit reasons).
- **Live charts & strategy indicators** — Interactive candlestick charts with entry price lines, stoploss lines, buy/sell markers, volume, and your strategy's own indicators pulled from Freqtrade.
- **Per-bot & fleet trade statistics** — Breakdowns by direction (long vs. short), pair performance, exit reasons, entry tags, and streaks.
- **Full trade & bot controls** — Start, stop, pause entries (`stopbuy`), reload config, force-enter, full or partial force-exit, cancel open orders, reload/delete trades, lock/unlock pairs, and edit runtime blacklists—all with confirmation prompts (which you can optionally skip).
- **Centralized logs & health** — Unified log stream across all bots with level/bot/text filters, pause-on-scroll, and a quick view of active pair locks and blacklists.
- **Privacy mode & alerts** — Press `Shift+P` (or click **Privacy**) to redact balances, bot names, and strategy names for screenshots. Optional audio cues and toast alerts notify you of fills even if the browser tab is in the background.
- **Custom fleet name** — Set your own fleet name and subtitle in `fleet.config.json`.
- **Optional login screen** — Leave authentication off when running over localhost or a VPN like Tailscale, or set a username and password to enable the built-in login screen.

## Quick start (Docker Compose)

1. **Copy the example config and add your bots:**

   ```bash
   cp fleet.config.example.json fleet.config.json
   ```

   Edit `fleet.config.json` with your fleet name and your Freqtrade REST API URLs and credentials:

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
         "password": "your-api-password",
         "color": "#35e6c0"
       }
     ]
   }
   ```

2. **(Optional) Enable the login screen:**

   If you are not accessing the dashboard over a private VPN (such as Tailscale or WireGuard), copy `.env.example` to `.env` and set `UI_AUTH_USER` and `UI_AUTH_PASS`.

   ```bash
   cp .env.example .env
   ```

3. **Start the container:**

   ```bash
   docker compose up -d --build
   ```

4. **Open the dashboard:**

   Visit `http://127.0.0.1:8088` in your browser.

For Docker networking with your Freqtrade containers, HTTPS reverse proxy configs (Caddy / Nginx), Tailscale access, and running without Docker, see the full **[Setup Guide](SETUP.md)**.

## Naming your fleet

You can set the title shown in the UI in `fleet.config.json`:

| Field | Example | Where it appears |
| --- | --- | --- |
| `fleet_name` | `"NORTHSTAR"` | Top-left header, browser tab title, and login screen |
| `subtitle` | `"Freqtrade Deck"` | Next to the fleet name and under the login title |
| `poll_interval_seconds` | `5` | How often the dashboard checks your bots (minimum `2` seconds) |

## Security note

By default, `docker-compose.yml` binds the UI to `127.0.0.1:8088` so it is not exposed to the internet by accident.

- **Recommended:** Access the UI over a private VPN like **Tailscale** or **WireGuard**, or via an SSH tunnel.
- **Without a VPN:** Enable the built-in login screen (`UI_AUTH_USER` + `UI_AUTH_PASS` in `.env`) **and** put the UI behind an HTTPS reverse proxy (Caddy, Nginx, or Cloudflare Tunnel) so your password and session cookies are never sent over plain HTTP. Keep your individual Freqtrade bot API ports private on your server/Docker network.

## Requirements

- Freqtrade with `api_server.enabled: true` on each bot you want to connect
- Docker & Docker Compose (or Python 3.11+)

## Disclaimer

This software is provided **"as is"**, without warranty of any kind, express or implied.

Cryptocurrency and derivatives trading involves a high risk of financial loss. Nothing in this repository is financial, investment, or trading advice. Because this interface can submit live execution commands to your Freqtrade instances (such as starting/stopping bots, entering or exiting positions, and canceling orders), you should always test your setup in `dry_run` mode first and verify your network and authentication configuration before connecting live accounts.

By using this software, you accept full responsibility for your trading decisions, infrastructure security, and any outcomes. The author and contributors assume **no liability** for any financial losses, missed or unintended trades, display inaccuracies, bugs, API/network outages, or security incidents arising from the use or misuse of this application.

This is an independent community project and is not affiliated with or officially endorsed by the Freqtrade project.

## License

MIT — see [LICENSE](LICENSE).
