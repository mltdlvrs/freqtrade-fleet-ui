"""Async multi-bot Freqtrade REST + JWT client, tiered TTL caching, backoff, and log collector."""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

logger = logging.getLogger("fleet_ui.client")

STATIC_META_TTL_SEC = 60.0      # show_config, whitelist, locks, blacklist rarely change
BALANCE_CACHE_TTL_SEC = 12.0    # /balance hits exchange; refresh immediately on trade-count change
PROFIT_CACHE_TTL_SEC = 15.0     # /profit scans SQLite; refresh immediately on trade-count change
TRADES_CACHE_TTL_SEC = 20.0     # /trades?limit=200 is heavy; refresh immediately on trade-count change
LOG_ALERTS_TTL_SEC = 20.0       # recent WARNING/ERROR badge scan cadence
FLEET_CACHE_TTL_SEC = 4.0       # baseline coalesce floor (scaled by poll_interval_seconds)
OFFLINE_GRACE_FAILURES = 3      # consecutive full failures before flipping a healthy bot OFFLINE
OFFLINE_GRACE_SEC = 30.0        # max staleness window before flipping a healthy bot OFFLINE
OFFLINE_BACKOFF_MAX_SEC = 60.0  # cap exponential backoff for offline bots so recovery stays timely
MIN_FORCE_INTERVAL_SEC = 1.5    # guard manual Sync bursts from overloading Freqtrade SQLite/REST
CLIENT_IDLE_TIMEOUT_SEC = 180.0 # pause background warm-poller when no browser has polled for 3m


class FreqtradeBotClient:
    """Async client for a single Freqtrade REST API instance with JWT refresh, retries, backoff & stale-while-error."""

    def __init__(self, bot_cfg: Dict[str, Any], timeout: float = 12.0, poll_interval: float = 5.0) -> None:
        self.cfg = dict(bot_cfg)
        self.id = str(bot_cfg["id"])
        self.name = str(bot_cfg.get("name") or self.id)
        self.base_url = str(bot_cfg["url"]).rstrip("/")
        self.username = str(bot_cfg.get("username") or "")
        self.password = str(bot_cfg.get("password") or "")
        self.timeout = httpx.Timeout(timeout, connect=3.5)
        self._probe_timeout = httpx.Timeout(4.5, connect=2.2)
        self._poll_interval = max(2.0, float(poll_interval))
        self._meta_ttl = max(STATIC_META_TTL_SEC, self._poll_interval * 10.0)
        self._balance_ttl = max(BALANCE_CACHE_TTL_SEC, self._poll_interval * 2.2)
        self._profit_ttl = max(PROFIT_CACHE_TTL_SEC, self._poll_interval * 2.8)
        self._trades_ttl = max(TRADES_CACHE_TTL_SEC, self._poll_interval * 3.8)
        self._logs_ttl = max(LOG_ALERTS_TTL_SEC, self._poll_interval * 3.8)
        self._access_token: Optional[str] = None
        self._token_ts: float = 0.0
        self._auth_lock = asyncio.Lock()
        # Strict per-bot single-flight + max 2 concurrent endpoints to stay gentle on Freqtrade's QueuePool
        self._poll_lock = asyncio.Lock()
        self._req_sem = asyncio.Semaphore(2)

        # Slow-changing metadata cache
        self._meta_ts: float = 0.0
        self._cached_show_config: Optional[Dict[str, Any]] = None
        self._cached_whitelist: Optional[Dict[str, Any]] = None
        self._cached_locks: Optional[Dict[str, Any]] = None
        self._cached_blacklist: Optional[Dict[str, Any]] = None
        self._cached_plot_config: Optional[Dict[str, Any]] = None

        # Per-endpoint last-known-good telemetry cache (prevents transient metric blips)
        self._cached_balance: Optional[Dict[str, Any]] = None
        self._balance_ts: float = 0.0
        self._cached_profit: Optional[Dict[str, Any]] = None
        self._profit_ts: float = 0.0
        self._cached_status: Optional[List[Dict[str, Any]]] = None
        self._cached_trades: Optional[List[Dict[str, Any]]] = None
        self._trades_ts: float = 0.0
        self._last_closed_count: Optional[int] = None
        self._last_open_count: Optional[int] = None
        self._last_ok_ts: float = 0.0
        self._consecutive_failures: int = 0
        self._is_offline: bool = False
        self._offline_backoff_until: float = 0.0
        self._offline_fail_streak: int = 0
        self._last_error: Optional[str] = None

        # Recent logs cache for alert badges & unified log stream
        self._logs_ts: float = 0.0
        self._cached_logs: List[Dict[str, Any]] = []

    def invalidate_caches(self) -> None:
        self._meta_ts = 0.0
        self._balance_ts = 0.0
        self._profit_ts = 0.0
        self._trades_ts = 0.0
        self._logs_ts = 0.0
        self._offline_backoff_until = 0.0

    async def _send_with_retry(
        self,
        client: httpx.AsyncClient,
        method: str,
        url: str,
        **kwargs: Any,
    ) -> httpx.Response:
        """Retry once on transient keep-alive/socket half-close errors (e.g. Uvicorn 5s idle close)."""
        req_timeout = self._probe_timeout if self._is_offline else self.timeout
        for attempt in range(2):
            try:
                return await client.request(method, url, timeout=req_timeout, **kwargs)
            except (httpx.RemoteProtocolError, httpx.ReadError, httpx.WriteError, httpx.PoolTimeout) as exc:
                if attempt == 0:
                    logger.debug("Bot %s transient transport error on %s (%s), retrying once", self.id, url, exc)
                    await asyncio.sleep(0.08)
                    continue
                raise
        raise RuntimeError("Unreachable retry fallthrough")

    async def _login(self, client: httpx.AsyncClient) -> str:
        async with self._auth_lock:
            now = time.monotonic()
            if self._access_token and (now - self._token_ts) < 600.0:
                return self._access_token
            resp = await self._send_with_retry(
                client,
                "POST",
                f"{self.base_url}/api/v1/token/login",
                auth=(self.username, self.password),
            )
            resp.raise_for_status()
            payload = resp.json()
            token = payload.get("access_token")
            if not token:
                raise RuntimeError(f"Login to {self.id} returned no access_token")
            self._access_token = str(token)
            self._token_ts = time.monotonic()
            return self._access_token

    async def request(
        self,
        client: httpx.AsyncClient,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        json_body: Optional[Any] = None,
    ) -> Any:
        async with self._req_sem:
            token = await self._login(client)
            headers = {"Authorization": f"Bearer {token}"}
            url = f"{self.base_url}{path}"
            resp = await self._send_with_retry(
                client,
                method,
                url,
                params=params,
                json=json_body,
                headers=headers,
            )
            if resp.status_code == 401:
                self._access_token = None
                token = await self._login(client)
                headers = {"Authorization": f"Bearer {token}"}
                resp = await self._send_with_retry(
                    client,
                    method,
                    url,
                    params=params,
                    json=json_body,
                    headers=headers,
                )
            resp.raise_for_status()
            return resp.json()

    async def fetch_logs(
        self,
        client: httpx.AsyncClient,
        limit: int = 60,
        force: bool = False,
    ) -> List[Dict[str, Any]]:
        now = time.monotonic()
        if not force and self._is_offline and now < self._offline_backoff_until:
            return self._cached_logs[:limit]
        if not force and self._cached_logs and (now - self._logs_ts) < self._logs_ttl and len(self._cached_logs) >= min(limit, 30):
            return self._cached_logs[:limit]
        try:
            payload = await self.request(client, "GET", "/api/v1/logs", params={"limit": max(limit, 60)})
            raw_logs = payload.get("logs", []) if isinstance(payload, dict) else []
            entries: List[Dict[str, Any]] = []
            for item in raw_logs:
                # Freqtrade /api/v1/logs returns [datetime_str, timestamp_ms, logger, level, message]
                if isinstance(item, (list, tuple)) and len(item) >= 5:
                    log_name = str(item[2])
                    log_msg = str(item[4])
                    entries.append({
                        "ts": str(item[0])[11:19] if len(str(item[0])) >= 19 else str(item[0]),
                        "ts_ms": float(item[1] or 0),
                        "source": self.id,
                        "bot_name": self.name,
                        "logger": log_name,
                        "level": str(item[3]).upper(),
                        "message": log_msg,
                    })
            self._cached_logs = entries
            self._logs_ts = time.monotonic()
            return entries[:limit]
        except Exception:
            return self._cached_logs[:limit]

    def _build_cached_snapshot(self, stale: bool = False, error: Optional[str] = None) -> Dict[str, Any]:
        return {
            "online": True,
            "stale": stale,
            "error": error,
            "show_config": self._cached_show_config,
            "whitelist": self._cached_whitelist,
            "locks": self._cached_locks,
            "blacklist": self._cached_blacklist,
            "recent_logs": self._cached_logs,
            "balance": self._cached_balance,
            "profit": self._cached_profit,
            "status": self._cached_status,
            "trades": self._cached_trades,
        }

    def _handle_full_failure(self, err_msg: str) -> Dict[str, Any]:
        self._consecutive_failures += 1
        self._last_error = err_msg
        now = time.monotonic()
        within_grace = (
            self._last_ok_ts > 0.0
            and self._consecutive_failures < OFFLINE_GRACE_FAILURES
            and (now - self._last_ok_ts) < OFFLINE_GRACE_SEC
        )
        if within_grace:
            logger.warning(
                "Bot %s transient poll failure (%d/%d): %s — serving last-good snapshot",
                self.id,
                self._consecutive_failures,
                OFFLINE_GRACE_FAILURES,
                err_msg,
            )
            return self._build_cached_snapshot(stale=True, error=err_msg)
        self._is_offline = True
        self._offline_fail_streak += 1
        base_backoff = max(10.0, self._poll_interval * 2.0)
        backoff = min(OFFLINE_BACKOFF_MAX_SEC, base_backoff * (2 ** min(self._offline_fail_streak - 1, 3)))
        self._offline_backoff_until = now + backoff
        return {"online": False, "error": err_msg, "retry_in_sec": round(backoff, 1)}

    async def fetch_snapshot(self, client: httpx.AsyncClient, force: bool = False) -> Dict[str, Any]:
        """Fetch live endpoints with single-flight, bounded concurrency, backoff, retries & stale-while-error."""
        async with self._poll_lock:
            return await self._fetch_snapshot_locked(client, force=force)

    async def _fetch_snapshot_locked(self, client: httpx.AsyncClient, force: bool = False) -> Dict[str, Any]:
        now = time.monotonic()
        if not force and self._is_offline and now < self._offline_backoff_until:
            rem = max(0.0, self._offline_backoff_until - now)
            return {"online": False, "error": self._last_error or "Offline", "retry_in_sec": round(rem, 1)}
        try:
            await self._login(client)
            now = time.monotonic()
            need_meta = (
                force
                or self._cached_show_config is None
                or self._cached_whitelist is None
                or (now - self._meta_ts) >= self._meta_ttl
            )
            need_balance = (
                force
                or self._cached_balance is None
                or (now - self._balance_ts) >= self._balance_ttl
            )
            need_profit = (
                force
                or self._cached_profit is None
                or (now - self._profit_ts) >= self._profit_ttl
            )
            need_trades = (
                force
                or self._cached_trades is None
                or (now - self._trades_ts) >= self._trades_ttl
            )
            need_logs = (now - self._logs_ts) >= self._logs_ttl

            coros: List[Any] = [self.request(client, "GET", "/api/v1/status")]
            keys = ["status"]
            if need_balance:
                coros.append(self.request(client, "GET", "/api/v1/balance"))
                keys.append("balance")
            if need_profit:
                coros.append(self.request(client, "GET", "/api/v1/profit"))
                keys.append("profit")
            if need_trades:
                coros.append(self.request(client, "GET", "/api/v1/trades", params={"limit": 200}))
                keys.append("trades")
            if need_meta:
                coros.extend([
                    self.request(client, "GET", "/api/v1/show_config"),
                    self.request(client, "GET", "/api/v1/whitelist"),
                    self.request(client, "GET", "/api/v1/locks"),
                    self.request(client, "GET", "/api/v1/blacklist"),
                ])
                keys.extend(["show_config", "whitelist", "locks", "blacklist"])
            if need_logs:
                coros.append(self.fetch_logs(client, limit=60, force=True))
                keys.append("recent_logs")

            results = await asyncio.gather(*coros, return_exceptions=True)

            live_ok = 0
            last_err: Optional[str] = None
            for k, res in zip(keys, results):
                if isinstance(res, Exception):
                    last_err = f"{k}: {type(res).__name__}: {res}"
                    logger.warning("Bot %s endpoint %s failed (keeping last-good cache): %s", self.id, k, res)
                    continue

                if k == "balance" and isinstance(res, dict):
                    self._cached_balance = res
                    self._balance_ts = time.monotonic()
                    live_ok += 1
                elif k == "profit" and isinstance(res, dict):
                    self._cached_profit = res
                    self._profit_ts = time.monotonic()
                    live_ok += 1
                elif k == "status" and isinstance(res, list):
                    self._cached_status = res
                    live_ok += 1
                elif k == "trades":
                    self._cached_trades = res.get("trades", []) if isinstance(res, dict) else (res if isinstance(res, list) else [])
                    self._trades_ts = time.monotonic()
                    live_ok += 1
                elif k == "show_config" and isinstance(res, dict):
                    self._cached_show_config = res
                    live_ok += 1
                elif k == "whitelist" and isinstance(res, dict):
                    self._cached_whitelist = res
                elif k == "locks" and isinstance(res, dict):
                    self._cached_locks = res
                elif k == "blacklist" and isinstance(res, dict):
                    self._cached_blacklist = res
                elif k == "recent_logs" and isinstance(res, list):
                    self._cached_logs = res

            if need_meta and self._cached_show_config is not None:
                self._meta_ts = time.monotonic()

            if live_ok == 0:
                return self._handle_full_failure(last_err or "All endpoints unreachable")

            # Refresh heavier endpoints immediately when trade counts change
            curr_closed = int((self._cached_profit or {}).get("closed_trade_count") or 0)
            curr_open = len(self._cached_status or [])
            open_changed = self._last_open_count is not None and curr_open != self._last_open_count
            closed_changed = self._last_closed_count is not None and curr_closed != self._last_closed_count
            self._last_closed_count = curr_closed
            self._last_open_count = curr_open

            if open_changed or closed_changed:
                followup_coros: List[Any] = []
                followup_keys: List[str] = []
                if not need_trades:
                    followup_coros.append(self.request(client, "GET", "/api/v1/trades", params={"limit": 200}))
                    followup_keys.append("trades")
                if open_changed and not need_profit:
                    followup_coros.append(self.request(client, "GET", "/api/v1/profit"))
                    followup_keys.append("profit")
                if open_changed and not need_balance:
                    followup_coros.append(self.request(client, "GET", "/api/v1/balance"))
                    followup_keys.append("balance")
                if followup_coros:
                    f_res = await asyncio.gather(*followup_coros, return_exceptions=True)
                    for fk, fv in zip(followup_keys, f_res):
                        if isinstance(fv, Exception):
                            logger.debug("Bot %s on-demand %s refresh failed: %s", self.id, fk, fv)
                            continue
                        if fk == "trades":
                            self._cached_trades = fv.get("trades", []) if isinstance(fv, dict) else []
                            self._trades_ts = time.monotonic()
                        elif fk == "profit" and isinstance(fv, dict):
                            self._cached_profit = fv
                            self._profit_ts = time.monotonic()
                            self._last_closed_count = int(fv.get("closed_trade_count") or 0)
                        elif fk == "balance" and isinstance(fv, dict):
                            self._cached_balance = fv
                            self._balance_ts = time.monotonic()

            self._consecutive_failures = 0
            self._is_offline = False
            self._offline_backoff_until = 0.0
            self._offline_fail_streak = 0
            self._last_error = None
            self._last_ok_ts = time.monotonic()
            return self._build_cached_snapshot(stale=False, error=None)
        except Exception as exc:
            return self._handle_full_failure(f"{type(exc).__name__}: {exc}")

    async def fetch_pair_candles(
        self,
        client: httpx.AsyncClient,
        pair: str,
        timeframe: str,
        limit: int = 250,
    ) -> Dict[str, Any]:
        return await self.request(
            client,
            "GET",
            "/api/v1/pair_candles",
            params={"pair": pair, "timeframe": timeframe, "limit": limit},
        )

    async def fetch_plot_config(self, client: httpx.AsyncClient) -> Dict[str, Any]:
        now = time.monotonic()
        if self._cached_plot_config is not None and (now - self._meta_ts) < self._meta_ttl:
            return self._cached_plot_config
        try:
            res = await self.request(client, "GET", "/api/v1/plot_config")
            if isinstance(res, dict):
                self._cached_plot_config = res
                return res
            return {}
        except Exception:
            return self._cached_plot_config or {}


class FleetManager:
    """Coordinates polling all configured Freqtrade bots with strict rate protection."""

    def __init__(self, config: Dict[str, Any]) -> None:
        self.config = config
        self.poll_interval: float = max(2.0, float(config.get("poll_interval_seconds", 5)))
        self.fleet_cache_ttl: float = max(1.0, self.poll_interval * 0.88)
        self.clients: Dict[str, FreqtradeBotClient] = {
            str(b["id"]): FreqtradeBotClient(b, poll_interval=self.poll_interval)
            for b in (config.get("bots") or [])
        }
        self._http: Optional[httpx.AsyncClient] = None
        self._snap_lock = asyncio.Lock()
        self._snap_ts: float = 0.0
        self._force_ts: float = 0.0
        self._snap_rev: int = 0
        self._snap_cache: Optional[List[Tuple[Dict[str, Any], Dict[str, Any]]]] = None

        # Demand-driven background warm poller (active while any tab is open, idles when closed)
        self._last_client_ts: float = 0.0
        self._bg_task: Optional[asyncio.Task[Any]] = None
        self._bg_stop: Optional[asyncio.Event] = None

    def touch_client(self) -> None:
        self._last_client_ts = time.monotonic()

    @property
    def snapshot_rev(self) -> int:
        return self._snap_rev

    def start_background_poller(self) -> None:
        if self._bg_task is not None and not self._bg_task.done():
            return
        self._bg_stop = asyncio.Event()
        self._bg_task = asyncio.create_task(self._bg_poller_loop(), name="fleet-ui-poller")

    async def stop_background_poller(self) -> None:
        if self._bg_stop is not None:
            self._bg_stop.set()
        if self._bg_task is not None:
            try:
                await asyncio.wait_for(self._bg_task, timeout=3.0)
            except Exception:
                self._bg_task.cancel()
            self._bg_task = None

    async def _bg_poller_loop(self) -> None:
        idle_window = max(CLIENT_IDLE_TIMEOUT_SEC, self.poll_interval * 18.0)
        stop_ev = self._bg_stop
        while stop_ev is not None and not stop_ev.is_set():
            try:
                await asyncio.wait_for(stop_ev.wait(), timeout=self.poll_interval)
                break
            except asyncio.TimeoutError:
                pass
            if not self.clients:
                continue
            now = time.monotonic()
            if self._last_client_ts > 0.0 and (now - self._last_client_ts) <= idle_window:
                try:
                    await self.fetch_all_raw(force=False)
                except Exception as exc:
                    logger.debug("Background warm poll error: %s", exc)

    def _get_http(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(
                limits=httpx.Limits(
                    max_connections=48,
                    max_keepalive_connections=20,
                    keepalive_expiry=3.5,
                ),
                timeout=httpx.Timeout(12.0, connect=3.5),
            )
        return self._http

    async def close(self) -> None:
        await self.stop_background_poller()
        if self._http is not None and not self._http.is_closed:
            await self._http.aclose()

    async def fetch_all_raw(self, force: bool = False) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
        """Coalesced multi-bot poll respecting configured poll_interval_seconds & force cooldown."""
        now = time.monotonic()
        force_guard = min(MIN_FORCE_INTERVAL_SEC, self.poll_interval * 0.4)
        effective_force = bool(force and (self._snap_ts == 0.0 or (now - self._force_ts) >= force_guard))
        if not effective_force and self._snap_cache is not None and (now - self._snap_ts) < self.fleet_cache_ttl:
            return self._snap_cache
        async with self._snap_lock:
            now = time.monotonic()
            effective_force = bool(force and (self._snap_ts == 0.0 or (now - self._force_ts) >= force_guard))
            if not effective_force and self._snap_cache is not None and (now - self._snap_ts) < self.fleet_cache_ttl:
                return self._snap_cache
            http = self._get_http()
            bot_list = list(self.clients.values())
            tasks = [b.fetch_snapshot(http, force=effective_force) for b in bot_list]
            results = await asyncio.gather(*tasks)
            bot_pairs = [(b.cfg, res) for b, res in zip(bot_list, results)]
            self._snap_cache = bot_pairs
            done_ts = time.monotonic()
            self._snap_ts = done_ts
            if effective_force:
                self._force_ts = done_ts
            self._snap_rev += 1
            return self._snap_cache

    async def fetch_unified_logs(self, limit_per_bot: int = 60, force: bool = False) -> List[Dict[str, Any]]:
        http = self._get_http()
        results = await asyncio.gather(
            *(b.fetch_logs(http, limit=limit_per_bot, force=force) for b in self.clients.values())
        )
        merged: List[Dict[str, Any]] = []
        for chunk in results:
            merged.extend(chunk)
        merged.sort(key=lambda x: x.get("ts_ms", 0), reverse=True)
        return merged[:240]

    async def execute_action(
        self,
        bot_id: str,
        action: str,
        payload: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        bot = self.clients.get(bot_id)
        if bot is None:
            raise KeyError(f"Unknown bot_id: {bot_id}")
        data = dict(payload or {})
        http = self._get_http()

        if action in ("start", "stop", "stopbuy", "reload_config"):
            res = await bot.request(http, "POST", f"/api/v1/{action}")
        elif action == "forceexit":
            res = await bot.request(http, "POST", "/api/v1/forceexit", json_body=data)
        elif action == "forceenter":
            res = await bot.request(http, "POST", "/api/v1/forceenter", json_body=data)
        elif action == "cancel_open_order":
            tid = str(data.get("tradeid") or "").strip()
            if not tid:
                raise ValueError("tradeid is required for cancel_open_order")
            res = await bot.request(http, "DELETE", f"/api/v1/trades/{tid}/open-order")
        elif action == "reload_trade":
            tid = str(data.get("tradeid") or "").strip()
            if not tid:
                raise ValueError("tradeid is required for reload_trade")
            res = await bot.request(http, "POST", f"/api/v1/trades/{tid}/reload")
        elif action == "delete_trade":
            tid = str(data.get("tradeid") or "").strip()
            if not tid:
                raise ValueError("tradeid is required for delete_trade")
            res = await bot.request(http, "DELETE", f"/api/v1/trades/{tid}")
        elif action == "lock_pair":
            pair = str(data.get("pair") or "").strip()
            until = str(data.get("until") or "").strip()
            if not pair or not until:
                raise ValueError("pair and until are required for lock_pair")
            lock_item = {
                "pair": pair,
                "until": until,
                "side": str(data.get("side") or "*"),
                "reason": str(data.get("reason") or "Manual lock"),
            }
            res = await bot.request(http, "POST", "/api/v1/locks", json_body=[lock_item])
        elif action == "unlock_pair":
            lockid = data.get("lockid")
            if lockid is None or str(lockid).strip() == "":
                raise ValueError("lockid is required for unlock_pair")
            res = await bot.request(http, "DELETE", f"/api/v1/locks/{int(lockid)}")
        elif action == "blacklist_add":
            pair = str(data.get("pair") or "").strip()
            if not pair:
                raise ValueError("pair is required for blacklist_add")
            res = await bot.request(http, "POST", "/api/v1/blacklist", json_body={"blacklist": [pair]})
        elif action == "blacklist_remove":
            pair = str(data.get("pair") or "").strip()
            if not pair:
                raise ValueError("pair is required for blacklist_remove")
            res = await bot.request(http, "DELETE", "/api/v1/blacklist", params={"blacklist": pair})
        else:
            raise ValueError(f"Unsupported action: {action}")

        bot.invalidate_caches()
        self._snap_ts = 0.0
        self._force_ts = 0.0
        return res
