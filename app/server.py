"""FastAPI BFF & Static SPA server for Freqtrade Fleet UI."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel
from fastapi.staticfiles import StaticFiles

from app.analytics import aggregate_fleet, build_bot_snapshot, parse_pair_candles
from app.auth import SESSION_COOKIE_NAME, SessionAuthManager
from app.fleet_client import FleetManager

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [%(name)s] %(message)s")
logger = logging.getLogger("fleet_ui")

ROOT_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = ROOT_DIR / "static"
DEFAULT_CONFIG_PATH = ROOT_DIR / "fleet.config.json"


def load_fleet_config(path: Optional[Path] = None) -> Dict[str, Any]:
    env_cfg = os.environ.get("FLEET_CONFIG_PATH") or os.environ.get("FLEET_CONFIG")
    cfg_path = path or Path(env_cfg or str(DEFAULT_CONFIG_PATH))
    if not cfg_path.exists():
        logger.warning("Fleet config %s not found; starting with empty bot list", cfg_path)
        return {
            "fleet_name": "FLEET",
            "subtitle": "Freqtrade Deck",
            "poll_interval_seconds": 5,
            "bots": [],
        }
    return json.loads(cfg_path.read_text(encoding="utf-8"))


def _resolve_fleet_identity(cfg: Dict[str, Any]) -> Tuple[str, str, str]:
    fleet_name = str(cfg.get("fleet_name") or "").strip()
    subtitle = str(cfg.get("subtitle") or "").strip()
    raw_title = str(cfg.get("title") or "").strip()
    if not fleet_name and raw_title:
        parts = [p.strip() for p in raw_title.split("·", 1)]
        fleet_name = parts[0] or "FLEET"
        if not subtitle and len(parts) > 1:
            subtitle = parts[1]
    fleet_name = fleet_name or "FLEET"
    subtitle = subtitle or "Freqtrade Deck"
    title = raw_title or f"{fleet_name} · {subtitle}"
    return fleet_name, subtitle, title


class LoginRequest(BaseModel):
    username: str
    password: str


class BotActionRequest(BaseModel):
    action: str
    tradeid: Optional[str] = None
    ordertype: Optional[str] = None
    amount: Optional[float] = None
    pair: Optional[str] = None
    side: Optional[str] = None
    price: Optional[float] = None
    stakeamount: Optional[float] = None
    leverage: Optional[float] = None
    entry_tag: Optional[str] = None
    until: Optional[str] = None
    reason: Optional[str] = None
    lockid: Optional[int] = None


def create_app(
    fleet_manager: Optional[FleetManager] = None,
    auth_manager: Optional[SessionAuthManager] = None,
) -> FastAPI:
    cfg = load_fleet_config() if fleet_manager is None else fleet_manager.config
    manager = fleet_manager or FleetManager(cfg)
    auth = auth_manager or SessionAuthManager()
    fleet_name, subtitle_name, page_title = _resolve_fleet_identity(manager.config)

    def verify_api_auth(request: Request) -> None:
        auth.require_api_auth(request)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        logger.info(
            "Starting %s with %d configured bots (poll=%ss, auth=%s)",
            page_title,
            len(manager.clients),
            int(manager.config.get("poll_interval_seconds", 5)),
            "enabled" if auth.is_enabled() else "disabled",
        )
        if hasattr(manager, "start_background_poller"):
            manager.start_background_poller()
        yield
        await manager.close()

    application = FastAPI(title=page_title, lifespan=lifespan)
    application.add_middleware(GZipMiddleware, minimum_size=800, compresslevel=4)
    application.state.fleet = manager
    application.state.auth = auth

    candle_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
    candle_locks: Dict[str, asyncio.Lock] = {}
    CANDLE_CACHE_TTL_SEC = 90.0
    parsed_snap_cache: Dict[str, Any] = {"key": None, "bot_snaps": [], "all_trades": []}
    summary_cache: Dict[Tuple[int, int, str, int], Tuple[str, bytes]] = {}
    summary_cache_rev: List[int] = [-1]
    poll_interval_sec = max(2, int(manager.config.get("poll_interval_seconds", 5)))

    def _get_parsed_fleet(bot_pairs: List[Tuple[Dict[str, Any], Dict[str, Any]]], rev: int = 0):
        pkey = (rev, id(bot_pairs))
        if parsed_snap_cache["key"] == pkey:
            return parsed_snap_cache["bot_snaps"], parsed_snap_cache["all_trades"]
        bot_snaps: List[Dict[str, Any]] = []
        all_trades: List[Dict[str, Any]] = []
        for b_cfg, raw_res in bot_pairs:
            snap, trades = build_bot_snapshot(b_cfg, raw_res)
            bot_snaps.append(snap)
            all_trades.extend(trades)
        parsed_snap_cache["key"] = pkey
        parsed_snap_cache["bot_snaps"] = bot_snaps
        parsed_snap_cache["all_trades"] = all_trades
        return bot_snaps, all_trades

    @application.get("/health")
    async def health() -> Dict[str, Any]:
        return {
            "status": "ok",
            "fleet_name": fleet_name,
            "configured_bots": list(manager.clients.keys()),
            "poll_interval_seconds": poll_interval_sec,
            "auth_enabled": auth.is_enabled(),
            "snapshot_rev": int(getattr(manager, "snapshot_rev", 0)),
        }

    @application.get("/api/auth/status")
    async def auth_status(request: Request) -> Dict[str, Any]:
        enabled = auth.is_enabled()
        user = auth.get_authenticated_user(request) if enabled else None
        return {
            "auth_enabled": enabled,
            "authenticated": (not enabled) or (user is not None),
            "username": user,
            "fleet_name": fleet_name,
            "subtitle": subtitle_name,
            "title": page_title,
            "https": auth.is_https_request(request),
        }

    @application.post("/api/auth/login")
    async def auth_login(request: Request, body: LoginRequest) -> Response:
        if not auth.is_enabled():
            return JSONResponse({"status": "ok", "auth_enabled": False})
        ip = auth.client_ip(request)
        retry_after = auth.check_rate_limit(ip)
        if retry_after is not None:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Too many failed attempts. Try again in {retry_after}s.",
                headers={"Retry-After": str(retry_after)},
            )
        if not auth.verify_password(body.username.strip(), body.password):
            auth.record_failure(ip)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid username or password.",
            )
        auth.clear_failures(ip)
        token = auth.create_token(body.username.strip())
        resp = JSONResponse({"status": "ok", "username": body.username.strip()})
        resp.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=token,
            httponly=True,
            samesite="lax",
            secure=auth.should_set_secure_cookie(request),
            max_age=auth.session_ttl_seconds(),
            path="/",
        )
        return resp

    @application.post("/api/auth/logout")
    async def auth_logout() -> Response:
        resp = JSONResponse({"status": "ok"})
        resp.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
        return resp

    @application.get("/api/fleet/summary", dependencies=[Depends(verify_api_auth)])
    async def fleet_summary(
        request: Request,
        scope: str = Query(default="ALL"),
        hist_bins: int = Query(default=20, ge=5, le=40),
        force: bool = Query(default=False),
    ) -> Response:
        if hasattr(manager, "touch_client"):
            manager.touch_client()
        bot_pairs = await manager.fetch_all_raw(force=force)
        rev = int(getattr(manager, "snapshot_rev", 0))
        if summary_cache_rev[0] != rev:
            summary_cache.clear()
            summary_cache_rev[0] = rev
        skey = (rev, id(bot_pairs), scope, hist_bins)
        cached_resp = summary_cache.get(skey)
        if cached_resp is None:
            bot_snaps, all_trades = _get_parsed_fleet(bot_pairs, rev=rev)
            payload = aggregate_fleet(
                bot_snaps,
                all_trades,
                scope=scope,
                hist_bins=hist_bins,
            )
            payload["poll_interval_seconds"] = poll_interval_sec
            payload["fleet_name"] = fleet_name
            payload["subtitle"] = subtitle_name
            payload["title"] = page_title
            payload["auth_enabled"] = auth.is_enabled()
            gen_ts = int(payload.get("generated_at") or 0)
            payload["generated_at"] = gen_ts // 60
            hash_bytes = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            etag = f'W/"{hashlib.blake2b(hash_bytes, digest_size=10).hexdigest()}"'
            payload["generated_at"] = gen_ts
            body_bytes = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            if len(summary_cache) >= 24:
                summary_cache.clear()
            summary_cache[skey] = (etag, body_bytes)
        else:
            etag, body_bytes = cached_resp

        headers = {
            "ETag": etag,
            "Cache-Control": "no-cache",
            "X-Poll-Interval": str(poll_interval_sec),
        }
        inm = request.headers.get("if-none-match", "").strip()
        if not force and inm and inm == etag:
            return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
        return Response(content=body_bytes, media_type="application/json", headers=headers)

    @application.get("/api/fleet/candles", dependencies=[Depends(verify_api_auth)])
    async def fleet_candles(
        bot_id: str = Query(...),
        pair: str = Query(...),
        timeframe: str = Query(default="1h"),
        limit: int = Query(default=1000, ge=50, le=2000),
        force: bool = Query(default=False),
    ) -> Dict[str, Any]:
        bot = manager.clients.get(bot_id)
        if bot is None:
            raise HTTPException(status_code=404, detail=f"Unknown bot_id: {bot_id}")

        cache_key = f"{bot_id}|{pair}|{timeframe}|{limit}"
        now_m = time.monotonic()
        cached = candle_cache.get(cache_key)
        if not force and cached is not None and (now_m - cached[0]) < CANDLE_CACHE_TTL_SEC:
            return cached[1]

        lock = candle_locks.setdefault(cache_key, asyncio.Lock())
        async with lock:
            now_m = time.monotonic()
            cached = candle_cache.get(cache_key)
            if not force and cached is not None and (now_m - cached[0]) < CANDLE_CACHE_TTL_SEC:
                return cached[1]

            http = manager._get_http()
            try:
                raw_candles = await bot.fetch_pair_candles(http, pair=pair, timeframe=timeframe, limit=limit)
            except Exception as exc:
                if cached is not None:
                    return cached[1]
                raise HTTPException(status_code=502, detail=f"Failed fetching candles from {bot_id}: {exc}")

            pair_trades: List[Dict[str, Any]] = []
            plot_cfg: Dict[str, Any] = {}
            try:
                bot_pairs = await manager.fetch_all_raw(force=False)
                _, all_trades = _get_parsed_fleet(bot_pairs, rev=int(getattr(manager, "snapshot_rev", 0)))
                pair_trades = [t for t in all_trades if t["bot_id"] == bot_id and t["pair"] == pair]
            except Exception:
                pass
            try:
                plot_cfg = await bot.fetch_plot_config(http)
            except Exception:
                pass

            parsed = parse_pair_candles(raw_candles, pair_trades=pair_trades, plot_config=plot_cfg)
            resp = {
                "bot_id": bot_id,
                "bot_name": bot.name,
                "pair": pair,
                "timeframe": timeframe,
                "limit": limit,
                "cached_ttl_seconds": int(CANDLE_CACHE_TTL_SEC),
                **parsed,
            }
            candle_cache[cache_key] = (time.monotonic(), resp)
            if len(candle_cache) > 96:
                oldest_key = min(candle_cache.items(), key=lambda kv: kv[1][0])[0]
                candle_cache.pop(oldest_key, None)
                candle_locks.pop(oldest_key, None)
            return resp

    @application.get("/api/fleet/logs", dependencies=[Depends(verify_api_auth)])
    async def fleet_logs(limit: int = Query(default=50, ge=10, le=200)) -> Dict[str, Any]:
        logs = await manager.fetch_unified_logs(limit_per_bot=limit)
        return {"logs": logs}

    @application.post("/api/fleet/bots/{bot_id}/action", dependencies=[Depends(verify_api_auth)])
    async def bot_action(bot_id: str, body: BotActionRequest) -> Dict[str, Any]:
        payload: Optional[Dict[str, Any]] = None
        act = body.action
        if act == "forceexit":
            if not body.tradeid:
                raise HTTPException(status_code=400, detail="tradeid is required for forceexit")
            payload = {"tradeid": str(body.tradeid)}
            if body.ordertype:
                payload["ordertype"] = body.ordertype
            if body.amount is not None:
                payload["amount"] = body.amount
        elif act == "forceenter":
            if not body.pair:
                raise HTTPException(status_code=400, detail="pair is required for forceenter")
            payload = {"pair": body.pair}
            if body.side:
                payload["side"] = body.side
            if body.price is not None:
                payload["price"] = body.price
            if body.ordertype:
                payload["ordertype"] = body.ordertype
            if body.stakeamount is not None:
                payload["stakeamount"] = body.stakeamount
            if body.leverage is not None:
                payload["leverage"] = body.leverage
            if body.entry_tag:
                payload["entry_tag"] = body.entry_tag
        elif act in ("cancel_open_order", "reload_trade", "delete_trade"):
            if not body.tradeid:
                raise HTTPException(status_code=400, detail=f"tradeid is required for {act}")
            payload = {"tradeid": str(body.tradeid)}
        elif act == "lock_pair":
            if not body.pair or not body.until:
                raise HTTPException(status_code=400, detail="pair and until are required for lock_pair")
            payload = {
                "pair": body.pair,
                "until": body.until,
                "side": body.side or "*",
                "reason": body.reason or "Manual lock",
            }
        elif act == "unlock_pair":
            if body.lockid is None:
                raise HTTPException(status_code=400, detail="lockid is required for unlock_pair")
            payload = {"lockid": int(body.lockid)}
        elif act in ("blacklist_add", "blacklist_remove"):
            if not body.pair:
                raise HTTPException(status_code=400, detail=f"pair is required for {act}")
            payload = {"pair": body.pair}
        try:
            res = await manager.execute_action(bot_id, act, payload=payload)
            return {"status": "ok", "bot_id": bot_id, "action": act, "result": res}
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Upstream bot error: {exc}")

    if STATIC_DIR.exists():
        application.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

        @application.get("/login")
        async def login_page(request: Request) -> Response:
            if not auth.is_enabled() or auth.get_authenticated_user(request) is not None:
                return RedirectResponse(url="/", status_code=status.HTTP_302_FOUND)
            return FileResponse(STATIC_DIR / "login.html")

        @application.get("/")
        async def index(request: Request) -> Response:
            if auth.is_enabled() and auth.get_authenticated_user(request) is None:
                return RedirectResponse(url="/login", status_code=status.HTTP_302_FOUND)
            return FileResponse(STATIC_DIR / "index.html")

        @application.get("/favicon.ico")
        async def favicon() -> FileResponse:
            return FileResponse(STATIC_DIR / "assets" / "favicon.svg", media_type="image/svg+xml")

    return application


app = create_app()
