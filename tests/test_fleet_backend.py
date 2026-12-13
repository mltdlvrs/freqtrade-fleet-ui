"""Unit & integration tests for Freqtrade Fleet UI backend, analytics, and session auth."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.analytics import (
    aggregate_fleet,
    build_bot_snapshot,
    parse_pair_candles,
    parse_trade_scaling,
)


def _sample_open_short_scaled() -> Dict[str, Any]:
    return {
        "trade_id": 11,
        "pair": "BTC/USDT:USDT",
        "is_short": True,
        "is_open": True,
        "leverage": 3.0,
        "amount": 0.00946,
        "stake_amount": 188.30,
        "max_stake_amount": 268.50,
        "open_rate": 59715.0,
        "current_rate": 46295.8,
        "stop_loss_abs": 62500.0,
        "liquidation_price": 78910.0,
        "profit_ratio": 0.7384,
        "profit_abs": 138.97,
        "realized_profit": 64.20,
        "open_timestamp": 1791482400000,
        "enter_tag": "trend_short",
        "orders": [
            {
                "status": "closed",
                "ft_is_entry": True,
                "ft_order_side": "sell",
                "safe_price": 60420.0,
                "filled": 0.0072,
                "cost": 435.0,
                "order_filled_timestamp": 1791482400000,
                "ft_order_tag": "trend_short",
            },
            {
                "status": "closed",
                "ft_is_entry": True,
                "ft_order_side": "sell",
                "safe_price": 59280.0,
                "filled": 0.0037,
                "cost": 217.5,
                "order_filled_timestamp": 1792389600000,
                "ft_order_tag": "scale_add",
            },
            {
                "status": "closed",
                "ft_is_entry": True,
                "ft_order_side": "sell",
                "safe_price": 58910.0,
                "filled": 0.0026,
                "cost": 153.0,
                "order_filled_timestamp": 1793714400000,
                "ft_order_tag": "scale_add",
            },
            {
                "status": "closed",
                "ft_is_entry": False,
                "ft_order_side": "buy",
                "safe_price": 53120.0,
                "filled": 0.0025,
                "cost": 132.6,
                "order_filled_timestamp": 1795510800000,
                "ft_order_tag": "partial_tp",
            },
            {
                "status": "closed",
                "ft_is_entry": False,
                "ft_order_side": "buy",
                "safe_price": 47890.0,
                "filled": 0.0022,
                "cost": 108.0,
                "order_filled_timestamp": 1796400000000,
                "ft_order_tag": "partial_tp",
            },
        ],
    }


def _sample_closed_scaled() -> Dict[str, Any]:
    return {
        "trade_id": 12,
        "pair": "SOL/USDT:USDT",
        "is_short": True,
        "is_open": False,
        "leverage": 3.0,
        "amount": 3.38,
        "stake_amount": 310.0,
        "max_stake_amount": 550.0,
        "open_rate": 76.50,
        "close_rate": 70.10,
        "profit_ratio": 0.3935,
        "profit_abs": 283.76,
        "realized_profit": 90.00,
        "open_timestamp": 1791745200000,
        "close_timestamp": 1796097720000,
        "enter_tag": "trend_short",
        "exit_reason": "trailing_stop_loss",
        "orders": [
            {"status": "closed", "ft_is_entry": True, "safe_price": 76.5, "filled": 12.1, "cost": 930.0, "order_filled_timestamp": 1791745200000},
            {"status": "closed", "ft_is_entry": True, "safe_price": 78.2, "filled": 9.2, "cost": 720.0, "order_filled_timestamp": 1792648800000},
            {"status": "closed", "ft_is_entry": False, "safe_price": 68.1, "filled": 7.4, "cost": 504.0, "order_filled_timestamp": 1795096800000},
            {"status": "closed", "ft_is_entry": False, "safe_price": 70.1, "filled": 13.9, "cost": 974.0, "order_filled_timestamp": 1796097720000},
        ],
    }


def test_parse_trade_scaling_open_short():
    tr = parse_trade_scaling(_sample_open_short_scaled(), "bot-trend", "Trend Follower", is_open=True, now_ts=1796570000)
    assert tr["side"] == "SHORT"
    assert tr["scale_ins"] == 2
    assert tr["scale_outs"] == 2
    assert tr["total_fills"] == 5
    assert tr["locked_partial_pnl"] == 64.20
    assert tr["peak_stake"] == 268.50
    assert [o["kind"] for o in tr["orders"]] == ["SCALE_OUT", "SCALE_OUT", "SCALE_IN", "SCALE_IN", "ENTRY"]
    assert tr["orders"][0]["stake_delta"] < 0
    assert tr["orders"][-1]["stake_delta"] > 0
    assert abs((tr["orders"][0]["locked_pnl"] + tr["orders"][1]["locked_pnl"]) - 64.20) < 0.05


def test_parse_trade_scaling_closed_and_fallback():
    closed = parse_trade_scaling(_sample_closed_scaled(), "bot-trend", "Trend Follower", is_open=False, now_ts=1796570000)
    assert closed["scale_ins"] == 1
    assert closed["scale_outs"] == 1
    assert closed["orders"][0]["kind"] == "EXIT"
    assert closed["orders"][1]["kind"] == "SCALE_OUT"
    assert closed["exit_reason"] == "trailing_stop_loss"

    minimal = {
        "trade_id": 99,
        "pair": "ETH/USDT:USDT",
        "is_short": False,
        "is_open": True,
        "stake_amount": 100.0,
        "open_rate": 2000.0,
        "current_rate": 2100.0,
        "profit_ratio": 0.05,
        "profit_abs": 5.0,
        "nr_of_successful_entries": 3,
        "nr_of_successful_exits": 1,
    }
    fb = parse_trade_scaling(minimal, "b1", "Bot1", is_open=True, now_ts=1796570000)
    assert fb["scale_ins"] == 2
    assert fb["scale_outs"] == 1
    assert fb["total_fills"] == 4


def test_aggregate_fleet_overlap_offline_and_scope():
    cfg1 = {"id": "bot-trend", "name": "Trend Follower", "color": "#35e6c0"}
    cfg2 = {"id": "bot-reversion", "name": "Mean Reversion", "color": "#66c7e8"}
    cfg3 = {"id": "bot-offline", "name": "OfflineBot", "color": "#edc178"}

    raw1 = {
        "online": True,
        "show_config": {"stake_currency": "USDT", "dry_run": True, "state": "running", "strategy": "TrendStrategy", "timeframe": "1h", "max_open_trades": 5, "dry_run_wallet": 2400.0},
        "balance": {"total": 3619.65, "starting_capital": 2400.0},
        "profit": {"profit_closed_coin": 346.52, "profit_closed_percent": 12.05, "winning_trades": 6, "losing_trades": 10},
        "status": [_sample_open_short_scaled()],
        "trades": [_sample_closed_scaled()],
        "whitelist": {"whitelist": ["BTC/USDT:USDT", "SOL/USDT:USDT"]},
        "locks": {"locks": [{"id": 7, "pair": "SOL/USDT:USDT", "lock_end_time": "2026-12-14 00:00:00", "side": "short", "reason": "manual", "active": True}]},
        "blacklist": {"blacklist": ["DOGE/USDT:USDT"]},
        "recent_logs": [
            {"ts_ms": 1796569500000, "level": "WARNING", "message": "Rate limit approaching"},
            {"ts_ms": 1796569800000, "level": "ERROR", "message": "Order timeout once"},
            {"ts_ms": 1796560000000, "level": "ERROR", "message": "Old error >60m ignored"},
        ],
    }
    raw2 = {
        "online": True,
        "show_config": {"stake_currency": "USDT", "dry_run": True, "state": "running", "strategy": "ReversionStrategy", "timeframe": "1h", "max_open_trades": 5, "dry_run_wallet": 800.0},
        "balance": {"total": 1790.38, "starting_capital": 800.0},
        "profit": {"profit_closed_coin": 378.95, "profit_closed_percent": 31.36, "winning_trades": 6, "losing_trades": 10},
        "status": [{**_sample_open_short_scaled(), "trade_id": 21, "stake_amount": 100.0, "profit_abs": 83.40}],
        "trades": [],
        "whitelist": {"whitelist": ["BTC/USDT:USDT"]},
    }
    raw3 = {"online": False, "error": "Connection refused"}

    s1, t1 = build_bot_snapshot(cfg1, raw1, now_ts=1796570000)
    s2, t2 = build_bot_snapshot(cfg2, raw2, now_ts=1796570000)
    s3, t3 = build_bot_snapshot(cfg3, raw3, now_ts=1796570000)

    fleet = aggregate_fleet([s1, s2, s3], t1 + t2 + t3, scope="ALL", hist_bins=20, now_ts=1796570000)
    assert fleet["summary"]["online_bots"] == 2
    assert fleet["summary"]["total_bots"] == 3
    assert s1["alerts"]["warnings"] == 1
    assert s1["alerts"]["errors"] == 1
    assert s1["locks"][0]["pair"] == "SOL/USDT:USDT"
    assert s1["locks"][0]["id"] == 7
    assert s1["blacklist"] == ["DOGE/USDT:USDT"]
    assert s1["alerts"]["last_level"] == "ERROR"
    assert s3["alerts"]["errors"] == 1
    assert fleet["summary"]["total_balance"] == round(3619.65 + 1790.38, 2)
    assert fleet["summary"]["roi_pct"] > 0
    assert fleet["summary"]["scale_ins"] == 5
    assert fleet["summary"]["scale_outs"] == 5
    assert fleet["summary"]["gross_leverage"] > 0

    btc_exp = next(e for e in fleet["exposure"] if e["symbol"] == "BTC")
    assert btc_exp["overlap"] is True
    assert btc_exp["net_notional"] < 0
    assert len(fleet["profit_over_time"]["days"]) >= 1
    assert len(fleet["wallet_history"]) == 2
    assert len(fleet["profit_distribution"]) >= 1

    feed = fleet["trade_feed"]
    assert len(feed) >= 9
    assert feed[0]["ts"] >= feed[-1]["ts"]
    kinds = {e["kind"] for e in feed}
    assert {"ENTRY", "SCALE_IN", "SCALE_OUT", "EXIT"}.issubset(kinds)
    short_in = next(e for e in feed if e["kind"] == "SCALE_IN" and e["is_short"])
    short_out = next(e for e in feed if e["kind"] == "SCALE_OUT" and e["is_short"])
    assert short_in["action"] == "SELL"
    assert short_out["action"] == "BUY"
    assert short_out["pnl_abs"] is not None
    assert len({e["event_id"] for e in feed}) == len(feed)

    scoped = aggregate_fleet([s1, s2, s3], t1 + t2 + t3, scope="bot-trend", now_ts=1796570000)
    assert len(scoped["bots"]) == 3
    assert scoped["summary"]["total_balance"] == 3619.65
    assert len(scoped["open_trades"]) == 1
    assert scoped["exposure"][0]["overlap"] is False
    assert all(e["bot_id"] == "bot-trend" for e in scoped["trade_feed"])

    ts_all = fleet["trade_stats"]
    assert ts_all["combined"]["closed_count"] == 1
    assert ts_all["combined"]["wins"] == 1
    assert ts_all["combined"]["pf_infinite"] is True
    assert ts_all["combined"]["short"]["count"] == 1
    assert ts_all["combined"]["long"]["count"] == 0
    assert ts_all["combined"]["top_pairs"][0]["symbol"] == "SOL"
    assert ts_all["combined"]["exit_reasons"][0]["reason"] == "trailing_stop_loss"
    assert ts_all["combined"]["enter_tags"][0]["tag"] == "trend_short"
    assert set(ts_all["by_bot"].keys()) == {"bot-trend", "bot-reversion", "bot-offline"}
    assert ts_all["by_bot"]["bot-offline"]["online"] is False
    assert ts_all["by_bot"]["bot-trend"]["closed_pnl"] == 283.76
    assert list(scoped["trade_stats"]["by_bot"].keys()) == ["bot-trend"]


def test_parse_pair_candles_auto_prunes_empty_columns_and_snaps_markers():
    base_ms = 1791482400000
    columns = [
        "date", "open", "high", "low", "close", "volume",
        "ema_fast", "sparse_pivot", "momentum_osc", "volatility_pct",
        "empty_col", "zero_col", "enter_long",
    ]
    rows = []
    for i in range(6):
        ts_ms = base_ms + i * 3_600_000
        rows.append([
            ts_ms,
            60000 - i * 100,
            60200 - i * 100,
            59800 - i * 100,
            59900 - i * 100,
            120.5 + i,
            60050 - i * 95,
            59950.0 if i == 0 else (59520.0 if i == 5 else None),
            -0.30 - i * 0.1,
            12.0 + i * 5.0,
            None,
            0.0,
            0,
        ])
    tr = parse_trade_scaling(_sample_open_short_scaled(), "bot-trend", "Trend Follower", is_open=True, now_ts=1796570000)
    parsed = parse_pair_candles({"columns": columns, "data": rows}, pair_trades=[tr])
    assert len(parsed["candles"]) == 6
    overlays = {x["name"]: x for x in parsed["overlay_indicators"]}
    assert overlays["ema_fast"]["default_on"] is True
    assert overlays["ema_fast"]["plot_type"] == "line"
    assert overlays["sparse_pivot"]["default_on"] is True
    assert "value" not in overlays["sparse_pivot"]["points"][2]
    assert len(parsed["panes"]) == 2
    pane_names = [[s["name"] for s in p["series"]] for p in parsed["panes"]]
    assert ["momentum_osc"] in pane_names
    assert ["volatility_pct"] in pane_names
    assert set(parsed["hidden_empty_columns"]) == {"empty_col", "zero_col"}
    assert any(m["kind"] == "ENTRY" and m["color"] == "#e86f7c" for m in parsed["markers"])
    assert any(pl["kind"] == "entry" and pl["price"] == 59715.0 for pl in parsed["price_lines"])
    assert any(pl["kind"] == "stoploss" and pl["price"] == 62500.0 for pl in parsed["price_lines"])


def test_session_auth_manager_tokens_and_rate_limit():
    try:
        from app.auth import SessionAuthManager
    except ImportError:
        return

    # Disabled when credentials unset
    mgr_off = SessionAuthManager(username="", password="")
    assert mgr_off.is_enabled() is False

    # Enabled with username & password
    mgr = SessionAuthManager(username="admin", password="s3cret-password!", session_secret="unit-test-secret", ttl_hours=12)
    assert mgr.is_enabled() is True
    assert mgr.verify_password("admin", "s3cret-password!") is True
    assert mgr.verify_password("admin", "wrong") is False
    assert mgr.verify_password("other", "s3cret-password!") is False

    token = mgr.create_token("admin")
    assert mgr.verify_token(token) == "admin"
    assert mgr.verify_token(token + "tampered") is None

    # Rotating the password invalidates previously issued tokens even with same session_secret
    mgr_rotated = SessionAuthManager(username="admin", password="new-password!", session_secret="unit-test-secret", ttl_hours=12)
    assert mgr_rotated.verify_token(token) is None

    # Per-IP brute-force rate limit kicks in after max_attempts failures
    ip = "203.0.113.42"
    for _ in range(7):
        mgr.record_failure(ip)
        assert mgr.check_rate_limit(ip) is None
    mgr.record_failure(ip)
    retry_after = mgr.check_rate_limit(ip)
    assert retry_after is not None and retry_after >= 1
    mgr.clear_failures(ip)
    assert mgr.check_rate_limit(ip) is None


def test_fastapi_endpoints_auth_and_fleet_name():
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        return
    from app.auth import SessionAuthManager
    from app.server import create_app

    class MockFleetManager:
        def __init__(self):
            self.config = {
                "fleet_name": "ATLAS",
                "subtitle": "Freqtrade Deck",
                "poll_interval_seconds": 5,
                "bots": [{"id": "bot-trend", "name": "Trend Follower", "color": "#35e6c0"}],
            }
            self.clients = {"bot-trend": self}
            self.cfg = self.config["bots"][0]
            self.name = "Trend Follower"
            self.actions: List[Tuple[str, str, Optional[Dict[str, Any]]]] = []

        def _get_http(self):
            return None

        async def close(self):
            pass

        async def fetch_all_raw(self, force: bool = False):
            raw1 = {
                "online": True,
                "show_config": {"stake_currency": "USDT", "dry_run": True, "state": "running", "strategy": "TrendStrategy", "timeframe": "1h", "max_open_trades": 5, "dry_run_wallet": 2400.0},
                "balance": {"total": 3619.65, "starting_capital": 2400.0},
                "profit": {"profit_closed_coin": 346.52, "winning_trades": 6, "losing_trades": 10},
                "status": [_sample_open_short_scaled()],
                "trades": [_sample_closed_scaled()],
                "whitelist": {"whitelist": ["BTC/USDT:USDT"]},
            }
            return [(self.cfg, raw1)]

        async def fetch_unified_logs(self, limit_per_bot: int = 50):
            return [{"ts": "14:29:04", "ts_ms": 1, "source": "bot-trend", "bot_name": "Trend Follower", "level": "INFO", "message": "ok"}]

        async def execute_action(self, bot_id: str, action: str, payload=None):
            self.actions.append((bot_id, action, payload))
            return {"status": "ok"}

    # 1. Open mode (auth disabled — e.g. localhost or VPN)
    mgr = MockFleetManager()
    client = TestClient(create_app(fleet_manager=mgr, auth_manager=SessionAuthManager("", "")))

    r_health = client.get("/health")
    assert r_health.status_code == 200
    assert r_health.json()["fleet_name"] == "ATLAS"

    r_sum = client.get("/api/fleet/summary")
    assert r_sum.status_code == 200
    assert "etag" in {k.lower() for k in r_sum.headers.keys()}
    assert r_sum.headers.get("x-poll-interval") == "5"
    body = r_sum.json()
    assert body["fleet_name"] == "ATLAS"
    assert body["subtitle"] == "Freqtrade Deck"
    assert body["auth_enabled"] is False
    assert body["summary"]["total_balance"] == 3619.65
    assert body["summary"]["scale_ins"] == 3

    r_304 = client.get("/api/fleet/summary", headers={"If-None-Match": r_sum.headers["ETag"]})
    assert r_304.status_code == 304

    r_logs = client.get("/api/fleet/logs")
    assert r_logs.status_code == 200
    assert len(r_logs.json()["logs"]) == 1

    for payload, exp_action in [
        ({"action": "stopbuy"}, "stopbuy"),
        ({"action": "forceenter", "pair": "BTC/USDT:USDT", "side": "long", "ordertype": "market", "entry_tag": "manual"}, "forceenter"),
        ({"action": "cancel_open_order", "tradeid": "11"}, "cancel_open_order"),
        ({"action": "reload_trade", "tradeid": "11"}, "reload_trade"),
        ({"action": "delete_trade", "tradeid": "11"}, "delete_trade"),
        ({"action": "lock_pair", "pair": "BTC/USDT:USDT", "until": "2026-12-15 00:00:00", "side": "*"}, "lock_pair"),
        ({"action": "unlock_pair", "lockid": 7}, "unlock_pair"),
        ({"action": "blacklist_add", "pair": "DOGE/USDT:USDT"}, "blacklist_add"),
        ({"action": "blacklist_remove", "pair": "DOGE/USDT:USDT"}, "blacklist_remove"),
    ]:
        r = client.post("/api/fleet/bots/bot-trend/action", json=payload)
        assert r.status_code == 200
        assert mgr.actions[-1][1] == exp_action

    assert client.get("/").status_code == 200
    assert client.get("/static/assets/hero-banner-1920.jpg").status_code == 200
    r_fav = client.get("/favicon.ico")
    assert r_fav.status_code == 200 and "<svg" in r_fav.text

    # 2. Protected mode (login screen + HttpOnly session cookie)
    auth = SessionAuthManager(username="trader", password="strong-password", session_secret="test-secret")
    sec_client = TestClient(create_app(fleet_manager=mgr, auth_manager=auth))

    r_root_unauth = sec_client.get("/", follow_redirects=False)
    assert r_root_unauth.status_code == 302
    assert r_root_unauth.headers["location"] == "/login"
    assert sec_client.get("/api/fleet/summary").status_code == 401
    assert sec_client.get("/login").status_code == 200

    # Bad login rejected
    assert sec_client.post("/api/auth/login", json={"username": "trader", "password": "wrong"}).status_code == 401

    # Valid login sets cookie and unlocks API + dashboard
    r_ok = sec_client.post("/api/auth/login", json={"username": "trader", "password": "strong-password"})
    assert r_ok.status_code == 200
    assert sec_client.get("/api/fleet/summary").status_code == 200
    assert sec_client.get("/").status_code == 200

    # Logout clears cookie
    assert sec_client.post("/api/auth/logout").status_code == 200
    assert sec_client.get("/api/fleet/summary").status_code == 401


def test_bot_client_resilience_partial_and_transient_failures():
    try:
        import httpx
    except ImportError:
        return
    from app.fleet_client import FreqtradeBotClient

    class FlakyTransport:
        def __init__(self):
            self.mode = "ok"
            self.remote_proto_once = False

        async def request(self, method: str, url: str, **kwargs):
            req = httpx.Request(method, url)
            if self.mode == "dead":
                raise httpx.ConnectError("Connection refused", request=req)
            if self.mode == "retry_once" and not self.remote_proto_once:
                self.remote_proto_once = True
                raise httpx.RemoteProtocolError("Server disconnected without sending a response", request=req)
            if self.mode == "partial_fail" and ("/status" in url or "/profit" in url):
                raise httpx.ReadTimeout("Timed out", request=req)
            if "/token/login" in url:
                return httpx.Response(200, json={"access_token": "tok"}, request=req)
            if "/balance" in url:
                return httpx.Response(200, json={"total": 2500.0, "starting_capital": 2000.0}, request=req)
            if "/profit" in url:
                return httpx.Response(200, json={"profit_closed_coin": 300.0, "closed_trade_count": 4}, request=req)
            if "/status" in url:
                return httpx.Response(200, json=[_sample_open_short_scaled()], request=req)
            if "/trades" in url:
                return httpx.Response(200, json={"trades": [_sample_closed_scaled()]}, request=req)
            if "/show_config" in url:
                return httpx.Response(200, json={"state": "running", "dry_run": True}, request=req)
            if "/whitelist" in url:
                return httpx.Response(200, json={"whitelist": ["BTC/USDT:USDT"]}, request=req)
            if "/logs" in url:
                return httpx.Response(200, json={"logs": []}, request=req)
            return httpx.Response(200, json={}, request=req)

    async def _run():
        never_up = FreqtradeBotClient({"id": "dead-bot", "name": "Dead", "url": "http://dead:8080"})
        dead_http = FlakyTransport()
        dead_http.mode = "dead"
        r_dead = await never_up.fetch_snapshot(dead_http)
        assert r_dead["online"] is False

        bot = FreqtradeBotClient({"id": "b1", "name": "Trend Follower", "url": "http://b1:8080"})
        http = FlakyTransport()
        r1 = await bot.fetch_snapshot(http)
        assert r1["online"] is True
        assert r1["profit"]["profit_closed_coin"] == 300.0
        assert len(r1["status"]) == 1

        http.mode = "partial_fail"
        r2 = await bot.fetch_snapshot(http)
        assert r2["online"] is True
        assert r2["profit"]["profit_closed_coin"] == 300.0
        assert len(r2["status"]) == 1

        http.mode = "retry_once"
        r3 = await bot.fetch_snapshot(http)
        assert r3["online"] is True
        assert r3["stale"] is False
        assert http.remote_proto_once is True

        http.mode = "dead"
        r4 = await bot.fetch_snapshot(http)
        assert r4["online"] is True and r4["stale"] is True
        assert r4["profit"]["profit_closed_coin"] == 300.0
        r5 = await bot.fetch_snapshot(http)
        assert r5["online"] is True and r5["stale"] is True
        r6 = await bot.fetch_snapshot(http)
        assert r6["online"] is False
        assert r6.get("retry_in_sec", 0) > 0

        class CountingTransport:
            def __init__(self):
                self.calls = 0

            async def request(self, method: str, url: str, **kwargs):
                self.calls += 1
                raise httpx.ConnectError("Still dead", request=httpx.Request(method, url))

        cnt_http = CountingTransport()
        r7 = await bot.fetch_snapshot(cnt_http, force=False)
        assert r7["online"] is False
        assert cnt_http.calls == 0

        r8 = await bot.fetch_snapshot(cnt_http, force=True)
        assert r8["online"] is False
        assert cnt_http.calls >= 1

    asyncio.run(_run())


if __name__ == "__main__":
    test_parse_trade_scaling_open_short()
    test_parse_trade_scaling_closed_and_fallback()
    test_aggregate_fleet_overlap_offline_and_scope()
    test_parse_pair_candles_auto_prunes_empty_columns_and_snaps_markers()
    test_session_auth_manager_tokens_and_rate_limit()
    test_fastapi_endpoints_auth_and_fleet_name()
    test_bot_client_resilience_partial_and_transient_failures()
    print("ALL STANDALONE TESTS PASSED")
