"""Universal Freqtrade fleet analytics, native Scale-In/Scale-Out parser, and candle pruner.

Consumes strictly standard Freqtrade REST API payloads (`/api/v1/status`, `/api/v1/trades`,
`/api/v1/balance`, `/api/v1/profit`, `/api/v1/daily`, `/api/v1/pair_candles`, `/api/v1/show_config`).
Zero custom-strategy assumptions and zero Freqtrade codebase modifications.
"""

from __future__ import annotations

import math
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple


RESERVED_CANDLE_COLS = {
    "date",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "enter_long",
    "exit_long",
    "enter_short",
    "exit_short",
    "buy",
    "sell",
    "enter_tag",
    "exit_tag",
    "buy_tag",
    "__date_ts",
    "date_ts",
}


def _sf(val: Any, default: float = 0.0) -> float:
    """Safe float conversion that coerces None/NaN/Inf to default."""
    if val is None:
        return default
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def _si(val: Any, default: int = 0) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def _parse_ts_sec(ts_ms: Any = None, iso_str: Any = None) -> int:
    """Parse Freqtrade ms timestamp or ISO/datetime string into UTC epoch seconds."""
    if ts_ms is not None:
        try:
            v = float(ts_ms)
            if math.isfinite(v) and v > 0:
                return int(v / 1000.0) if v > 1e11 else int(v)
        except (TypeError, ValueError):
            pass
    if isinstance(iso_str, str) and iso_str.strip():
        s = iso_str.strip().replace("Z", "+00:00")
        for candidate in (s, s.replace(" ", "T")):
            try:
                dt = datetime.fromisoformat(candidate)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return int(dt.timestamp())
            except ValueError:
                continue
    return 0


def _fmt_short_ts(ts_sec: int, fallback: str = "") -> str:
    if ts_sec > 0:
        return datetime.fromtimestamp(ts_sec, tz=timezone.utc).strftime("%b %d %H:%M")
    return fallback[:16] if fallback else "—"


def _fmt_iso_date(ts_sec: int, fallback: str = "") -> str:
    if ts_sec > 0:
        return datetime.fromtimestamp(ts_sec, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")
    return fallback[:16] if fallback else "—"


def _fmt_duration_secs(secs: float) -> str:
    s = int(round(secs))
    if s <= 0:
        return "—"
    days, rem = divmod(s, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days > 0:
        return f"{days}d {hours:02d}h"
    if hours > 0:
        return f"{hours}h {mins:02d}m"
    if mins > 0:
        return f"{mins}m"
    return f"{s}s"


def _fmt_duration(open_ts: int, end_ts: int) -> str:
    if open_ts <= 0 or end_ts <= open_ts:
        return "—"
    return _fmt_duration_secs(end_ts - open_ts)


def parse_trade_scaling(
    raw: Dict[str, Any],
    bot_id: str,
    bot_name: str,
    is_open: bool,
    now_ts: Optional[int] = None,
) -> Dict[str, Any]:
    """Normalize a Freqtrade trade and extract native Scale-In / Scale-Out fill ladders."""
    now_s = now_ts if now_ts is not None else int(datetime.now(timezone.utc).timestamp())
    trade_id = _si(raw.get("trade_id"), 0)
    pair = str(raw.get("pair", ""))
    is_short = bool(raw.get("is_short", False))
    side = "SHORT" if is_short else "LONG"
    leverage = max(_sf(raw.get("leverage"), 1.0), 1.0)

    stake = _sf(raw.get("stake_amount"), 0.0)
    max_stake = max(_sf(raw.get("max_stake_amount"), stake), stake)
    amount = _sf(raw.get("amount"), 0.0)
    open_rate = _sf(raw.get("open_rate"), 0.0)
    curr_rate = _sf(raw.get("current_rate") if is_open else raw.get("close_rate"), open_rate)
    if curr_rate <= 0.0:
        curr_rate = open_rate
    liq_price = _sf(raw.get("liquidation_price"), 0.0)
    liq_rate = liq_price if liq_price > 0.0 else None
    sl_raw = _sf(raw.get("stop_loss_abs") or raw.get("initial_stop_loss_abs"), 0.0)
    stop_loss_abs = round(sl_raw, 6) if sl_raw > 0.0 else None
    stop_loss_pct = (
        round(_sf(raw.get("stop_loss_pct"), 0.0), 2)
        if raw.get("stop_loss_pct") is not None
        else None
    )
    sl_dist_pct = (
        round(_sf(raw.get("stoploss_current_dist_pct"), 0.0), 2)
        if raw.get("stoploss_current_dist_pct") is not None
        else None
    )

    profit_ratio = _sf(raw.get("profit_ratio"), 0.0)
    profit_abs = _sf(raw.get("profit_abs"), 0.0)
    realized_profit = _sf(raw.get("realized_profit"), 0.0)
    funding_fees = _sf(raw.get("funding_fees"), 0.0)

    open_ts = _parse_ts_sec(raw.get("open_timestamp"), raw.get("open_date") or raw.get("open_date_utc"))
    close_ts = 0 if is_open else _parse_ts_sec(raw.get("close_timestamp"), raw.get("close_date") or raw.get("close_date_utc"))

    # Parse trade.orders[] chronologically for scale-in / scale-out ladder
    raw_orders = raw.get("orders") or []
    filled_orders: List[Tuple[int, Dict[str, Any]]] = []
    entry_side_token = "sell" if is_short else "buy"
    for ord_obj in raw_orders:
        if not isinstance(ord_obj, dict):
            continue
        status = str(ord_obj.get("status", "")).lower()
        filled_qty = _sf(ord_obj.get("filled"), _sf(ord_obj.get("amount"), 0.0))
        if status not in ("closed", "filled") and filled_qty <= 0.0:
            continue
        if status in ("canceled", "cancelled", "expired", "rejected") and filled_qty <= 0.0:
            continue
        o_ts = _parse_ts_sec(
            ord_obj.get("order_filled_timestamp") or ord_obj.get("order_timestamp"),
            ord_obj.get("order_filled_date") or ord_obj.get("order_date"),
        )
        filled_orders.append((o_ts, ord_obj))

    filled_orders.sort(key=lambda item: item[0])

    # Identify entries vs exits
    entry_indices: List[int] = []
    exit_indices: List[int] = []
    for idx, (_, ord_obj) in enumerate(filled_orders):
        ft_is_entry = ord_obj.get("ft_is_entry")
        if ft_is_entry is None:
            o_side = str(ord_obj.get("ft_order_side") or ord_obj.get("side") or "").lower()
            ft_is_entry = (o_side == entry_side_token)
        if bool(ft_is_entry):
            entry_indices.append(idx)
        else:
            exit_indices.append(idx)

    # Pre-compute total exit cost for proportional partial-profit attribution if needed
    partial_exit_indices = exit_indices if is_open else exit_indices[:-1]
    total_partial_cost = sum(
        max(_sf(filled_orders[i][1].get("cost"), 0.0), 0.0)
        for i in partial_exit_indices
    )

    ladder_chrono: List[Dict[str, Any]] = []
    running_avg_entry = open_rate
    running_qty = 0.0
    for idx, (o_ts, ord_obj) in enumerate(filled_orders):
        px = _sf(ord_obj.get("safe_price") or ord_obj.get("average") or ord_obj.get("price"), open_rate)
        qty = _sf(ord_obj.get("filled"), _sf(ord_obj.get("amount"), 0.0))
        cost = _sf(ord_obj.get("cost"), px * qty)
        margin_delta = cost / leverage
        tag = str(ord_obj.get("ft_order_tag") or "")

        is_entry = idx in entry_indices
        if is_entry:
            kind = "ENTRY" if idx == entry_indices[0] else "SCALE_IN"
            signed_delta = round(margin_delta, 2)
            if qty > 0 and px > 0:
                new_qty = running_qty + qty
                running_avg_entry = ((running_avg_entry * running_qty) + (px * qty)) / new_qty if new_qty > 0 else px
                running_qty = new_qty
            locked = None
        else:
            is_final_exit = (not is_open) and (idx == exit_indices[-1])
            kind = "EXIT" if is_final_exit else "SCALE_OUT"
            signed_delta = round(-margin_delta, 2)
            # Estimate locked profit for this exit fill
            if is_final_exit:
                locked = round(profit_abs - realized_profit, 2) if realized_profit != 0.0 else round(profit_abs, 2)
            elif realized_profit != 0.0 and total_partial_cost > 0.0:
                locked = round(realized_profit * (cost / total_partial_cost), 2)
            elif running_avg_entry > 0.0 and px > 0.0 and qty > 0.0:
                raw_ret = ((running_avg_entry - px) / running_avg_entry) if is_short else ((px - running_avg_entry) / running_avg_entry)
                locked = round(margin_delta * raw_ret * leverage, 2)
            else:
                locked = 0.0
            running_qty = max(0.0, running_qty - qty)

        ladder_chrono.append({
            "kind": kind,
            "ts": o_ts,
            "ts_label": _fmt_short_ts(o_ts, str(ord_obj.get("order_date", ""))),
            "price": round(px, 6),
            "qty": round(qty, 6),
            "stake_delta": signed_delta,
            "tag": tag or (raw.get("enter_tag") if is_entry else raw.get("exit_reason") or ""),
            "locked_pnl": locked,
        })

    # Scale-in / scale-out counts: prefer explicit Freqtrade counters when orders[] is absent
    if filled_orders:
        scale_ins = max(0, len(entry_indices) - 1)
        scale_outs = len(partial_exit_indices)
        total_fills = len(filled_orders)
    else:
        nr_entries = _si(raw.get("nr_of_successful_entries"), 1)
        nr_exits = _si(raw.get("nr_of_successful_exits"), 0 if is_open else 1)
        scale_ins = max(0, nr_entries - 1)
        scale_outs = max(0, nr_exits if is_open else nr_exits - 1)
        total_fills = nr_entries + nr_exits

    # Locked partial profit: for open trades, realized_profit is strictly locked from partial scale-outs
    if is_open:
        locked_partial = realized_profit if realized_profit != 0.0 else sum(
            _sf(o.get("locked_pnl"), 0.0) for o in ladder_chrono if o["kind"] == "SCALE_OUT"
        )
    else:
        locked_partial = sum(
            _sf(o.get("locked_pnl"), 0.0) for o in ladder_chrono if o["kind"] == "SCALE_OUT"
        )

    return {
        "uid": f"{bot_id}-{trade_id}",
        "id": trade_id,
        "bot_id": bot_id,
        "bot_name": bot_name,
        "pair": pair,
        "side": side,
        "is_short": is_short,
        "leverage": round(leverage, 2),
        "is_open": is_open,
        "amount": round(amount, 6),
        "stake_amount": round(stake, 2),
        "peak_stake": round(max_stake, 2),
        "notional": round(stake * leverage, 2),
        "open_rate": open_rate,
        "current_rate": curr_rate,
        "liquidation_price": liq_rate,
        "stop_loss_abs": stop_loss_abs,
        "stop_loss_pct": stop_loss_pct,
        "stoploss_current_dist_pct": sl_dist_pct,
        "profit_pct": round(profit_ratio * 100.0, 2),
        "profit_abs": round(profit_abs, 2),
        "realized_profit": round(realized_profit, 2),
        "locked_partial_pnl": round(locked_partial, 2),
        "funding_fees": round(funding_fees, 2),
        "scale_ins": scale_ins,
        "scale_outs": scale_outs,
        "total_fills": total_fills,
        "open_timestamp": open_ts,
        "close_timestamp": close_ts,
        "open_date": _fmt_iso_date(open_ts, str(raw.get("open_date", ""))),
        "close_date": None if is_open else _fmt_iso_date(close_ts, str(raw.get("close_date", ""))),
        "duration": _fmt_duration(open_ts, now_s if is_open else close_ts),
        "enter_tag": str(raw.get("enter_tag") or ""),
        "exit_reason": None if is_open else str(raw.get("exit_reason") or ""),
        "has_open_orders": bool(raw.get("has_open_orders", False)),
        # Reverse-chronological for UI ladder (newest fill at top)
        "orders": list(reversed(ladder_chrono)),
        # Chronological for chart markers
        "orders_chrono": ladder_chrono,
    }


def _compute_return_stats(closed_trades: List[Dict[str, Any]], starting_balance: float) -> Tuple[float, float, float]:
    """Compute (sharpe, max_drawdown_pct, profit_factor) from closed trade history."""
    if not closed_trades:
        return 0.0, 0.0, 0.0

    ordered = sorted(closed_trades, key=lambda t: (t.get("close_timestamp") or 0, t.get("id") or 0))
    gross_win = sum(t["profit_abs"] for t in ordered if t["profit_abs"] > 0)
    gross_loss = abs(sum(t["profit_abs"] for t in ordered if t["profit_abs"] < 0))
    pf = (gross_win / gross_loss) if gross_loss > 1e-9 else (9.99 if gross_win > 0 else 0.0)

    # Reconstruct equity curve for max drawdown
    eq = max(starting_balance, 1.0)
    peak = eq
    max_dd = 0.0
    daily_returns: Dict[str, float] = defaultdict(float)
    for t in ordered:
        pnl = t["profit_abs"]
        eq += pnl
        if eq > peak:
            peak = eq
        dd = ((eq - peak) / peak) * 100.0 if peak > 0 else 0.0
        if dd < max_dd:
            max_dd = dd
        ts = t.get("close_timestamp") or 0
        day_key = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d") if ts > 0 else f"t{t['id']}"
        daily_returns[day_key] += pnl / max(peak, 1.0)

    rets = list(daily_returns.values())
    if len(rets) >= 2:
        mean_r = sum(rets) / len(rets)
        var = sum((r - mean_r) ** 2 for r in rets) / (len(rets) - 1)
        std = math.sqrt(var)
        sharpe = (mean_r / std) * math.sqrt(365.0) if std > 1e-9 else 0.0
    else:
        sharpe = 0.0

    return round(sharpe, 2), round(max_dd, 2), round(min(pf, 99.99), 2)


def _summarize_log_alerts(recent_logs: Optional[List[Dict[str, Any]]], now_ts: int) -> Dict[str, Any]:
    """Summarize WARNING/ERROR counts from recent bot logs (last 60m when timestamps exist)."""
    if not recent_logs:
        return {"warnings": 0, "errors": 0, "last_level": None, "last_message": None}
    cutoff_ms = (now_ts - 3600) * 1000.0
    warnings = 0
    errors = 0
    last_level: Optional[str] = None
    last_msg: Optional[str] = None
    last_ts = -1.0
    for entry in recent_logs:
        if not isinstance(entry, dict):
            continue
        lvl = str(entry.get("level") or "").upper()
        if lvl not in ("WARNING", "WARN", "ERROR", "CRITICAL"):
            continue
        log_name = str(entry.get("logger") or "")
        log_msg = str(entry.get("message") or "")
        if (
            (log_name == "freqtrade.exchange.exchange_ws" and "Exception in _unwatch_ohlcv" in log_msg)
            or "Already unsubscribed" in log_msg
        ):
            continue
        ts_ms = _sf(entry.get("ts_ms"), 0.0)
        # Keep entries within last 60m (or all if timestamps are absent)
        if ts_ms > 0.0 and ts_ms < cutoff_ms:
            continue
        if lvl in ("ERROR", "CRITICAL"):
            errors += 1
        else:
            warnings += 1
        if ts_ms >= last_ts:
            last_ts = ts_ms
            last_level = "ERROR" if lvl in ("ERROR", "CRITICAL") else "WARNING"
            last_msg = str(entry.get("message") or "")[:180]
    return {
        "warnings": warnings,
        "errors": errors,
        "last_level": last_level,
        "last_message": last_msg,
    }


def build_bot_snapshot(
    bot_cfg: Dict[str, Any],
    raw_data: Dict[str, Any],
    now_ts: Optional[int] = None,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Build normalized bot telemetry summary + all parsed trades for one Freqtrade bot."""
    now_s = now_ts if now_ts is not None else int(datetime.now(timezone.utc).timestamp())
    bot_id = str(bot_cfg["id"])
    bot_name = str(bot_cfg.get("name") or bot_id)
    color = str(bot_cfg.get("color") or "#35e6c0")

    online = bool(raw_data.get("online", False))
    error = raw_data.get("error")
    cfg = raw_data.get("show_config") or {}
    bal = raw_data.get("balance") or {}
    prof = raw_data.get("profit") or {}
    raw_open = raw_data.get("status") or []
    raw_closed = raw_data.get("trades") or []
    wl_payload = raw_data.get("whitelist") or {}
    whitelist = list(wl_payload.get("whitelist") or []) if isinstance(wl_payload, dict) else []
    locks_payload = raw_data.get("locks") or {}
    raw_locks = locks_payload.get("locks") if isinstance(locks_payload, dict) else []
    active_locks = [
        {
            "id": _si(lk.get("id"), 0),
            "pair": str(lk.get("pair") or ""),
            "until": str(lk.get("lock_end_time") or lk.get("until") or ""),
            "side": str(lk.get("side") or "*"),
            "reason": str(lk.get("reason") or ""),
        }
        for lk in (raw_locks or [])
        if isinstance(lk, dict) and lk.get("active", True) and lk.get("pair")
    ]
    bl_payload = raw_data.get("blacklist") or {}
    blacklist = list(bl_payload.get("blacklist") or []) if isinstance(bl_payload, dict) else []

    if not online:
        return {
            "id": bot_id,
            "name": bot_name,
            "url": bot_cfg.get("url", ""),
            "color": color,
            "online": False,
            "error": str(error or "Offline"),
            "retry_in_sec": raw_data.get("retry_in_sec"),
            "state": "OFFLINE",
            "mode": "—",
            "strategy": "—",
            "timeframe": "—",
            "stake_currency": "USDC",
            "balance": 0.0,
            "starting_balance": 0.0,
            "open_pnl": 0.0,
            "open_pct": 0.0,
            "closed_pnl": 0.0,
            "closed_pct": 0.0,
            "locked_partial_pnl": 0.0,
            "open_slots": 0,
            "max_slots": 0,
            "wins": 0,
            "losses": 0,
            "win_rate_pct": 0.0,
            "sharpe": 0.0,
            "max_dd_pct": 0.0,
            "profit_factor": 0.0,
            "margin_used": 0.0,
            "gross_notional": 0.0,
            "net_delta": 0.0,
            "gross_leverage": 0.0,
            "scale_ins": 0,
            "scale_outs": 0,
            "avg_adj_per_trade": 0.0,
            "whitelist": [],
            "blacklist": [],
            "locks": [],
            "force_entry_enable": False,
            "wallet_series": [],
            "alerts": {"warnings": 0, "errors": 1, "last_level": "ERROR", "last_message": str(error or "Offline")},
        }, []

    open_trades = [
        parse_trade_scaling(t, bot_id, bot_name, is_open=True, now_ts=now_s)
        for t in raw_open
        if isinstance(t, dict)
    ]
    closed_trades = [
        parse_trade_scaling(t, bot_id, bot_name, is_open=False, now_ts=now_s)
        for t in raw_closed
        if isinstance(t, dict) and not bool(t.get("is_open", False))
    ]
    all_trades = open_trades + closed_trades

    stake_currency = str(cfg.get("stake_currency") or bal.get("stake") or "USDC")
    dry_run = bool(cfg.get("dry_run", True))
    bot_state = str(cfg.get("state") or "running").upper()
    strategy = str(cfg.get("strategy") or "—")
    timeframe = str(cfg.get("timeframe") or "1h")
    max_open_trades = _si(cfg.get("max_open_trades"), 0)

    starting_bal = _sf(bal.get("starting_capital"), 0.0)
    if starting_bal <= 0.0:
        starting_bal = _sf(prof.get("starting_balance"), 0.0)
    if starting_bal <= 0.0:
        starting_bal = _sf(cfg.get("dry_run_wallet"), 0.0)
    total_bal = _sf(bal.get("total"), 0.0)
    if total_bal <= 0.0:
        total_bal = max(0.0, starting_bal + _sf(prof.get("profit_all_coin"), 0.0))

    open_pnl = sum(t["profit_abs"] for t in open_trades)
    open_stake = sum(t["stake_amount"] for t in open_trades)
    open_pct = (open_pnl / open_stake * 100.0) if open_stake > 0.0 else 0.0

    closed_pnl = _sf(prof.get("profit_closed_coin"), sum(t["profit_abs"] for t in closed_trades))
    if starting_bal <= 0.0 and total_bal > 0.0:
        starting_bal = max(total_bal - closed_pnl, 1.0)
    closed_pct = _sf(
        prof.get("profit_closed_percent"),
        (closed_pnl / starting_bal * 100.0) if starting_bal > 0.0 else 0.0,
    )
    locked_partial = sum(t["locked_partial_pnl"] for t in open_trades)

    wins = _si(prof.get("winning_trades"), sum(1 for t in closed_trades if t["profit_abs"] > 0))
    losses = _si(prof.get("losing_trades"), sum(1 for t in closed_trades if t["profit_abs"] <= 0))
    wr_pct = (wins / (wins + losses) * 100.0) if (wins + losses) > 0 else 0.0

    calc_sharpe, calc_dd, calc_pf = _compute_return_stats(closed_trades, starting_bal or total_bal or 1.0)
    pf_val = _sf(prof.get("profit_factor"), calc_pf) or calc_pf
    dd_val = -abs(_sf(prof.get("max_drawdown"), 0.0) * 100.0) if prof.get("max_drawdown") is not None else calc_dd

    margin_used = open_stake
    gross_notional = sum(t["notional"] for t in open_trades)
    net_delta = sum((-t["notional"] if t["is_short"] else t["notional"]) for t in open_trades)
    gross_lev = (gross_notional / total_bal) if total_bal > 0.0 else 0.0

    scale_ins = sum(t["scale_ins"] for t in all_trades)
    scale_outs = sum(t["scale_outs"] for t in all_trades)
    avg_adj = ((scale_ins + scale_outs) / len(all_trades)) if all_trades else 0.0

    # Reconstruct wallet equity curve from starting capital + closed trades + current live balance
    ordered_closed = sorted(closed_trades, key=lambda t: (t["close_timestamp"], t["id"]))
    wallet_series: List[Dict[str, Any]] = []
    eq = starting_bal if starting_bal > 0 else max(total_bal - closed_pnl - open_pnl, 0.0)
    if ordered_closed:
        first_ts = ordered_closed[0]["open_timestamp"] or ordered_closed[0]["close_timestamp"]
        wallet_series.append({"t": first_ts, "d": _fmt_short_ts(first_ts), "v": round(eq, 2)})
        for t in ordered_closed:
            eq += t["profit_abs"]
            wallet_series.append({"t": t["close_timestamp"], "d": _fmt_short_ts(t["close_timestamp"]), "v": round(eq, 2)})
    else:
        wallet_series.append({"t": now_s - 86400, "d": _fmt_short_ts(now_s - 86400), "v": round(eq, 2)})
    live_eq = round(total_bal + open_pnl if dry_run and abs(total_bal - (starting_bal + closed_pnl)) < 1.0 else total_bal, 2)
    wallet_series.append({"t": now_s, "d": "Now", "v": live_eq})

    snapshot = {
        "id": bot_id,
        "name": bot_name,
        "url": bot_cfg.get("url", ""),
        "color": color,
        "online": True,
        "error": None,
        "state": "IDLE" if (bot_state == "RUNNING" and len(open_trades) == 0) else bot_state,
        "raw_state": bot_state,
        "mode": "DRY" if dry_run else "LIVE",
        "strategy": strategy,
        "timeframe": timeframe,
        "stake_currency": stake_currency,
        "balance": round(total_bal, 2),
        "starting_balance": round(starting_bal, 2),
        "open_pnl": round(open_pnl, 2),
        "open_pct": round(open_pct, 2),
        "closed_pnl": round(closed_pnl, 2),
        "closed_pct": round(closed_pct, 2),
        "locked_partial_pnl": round(locked_partial, 2),
        "open_slots": len(open_trades),
        "max_slots": max_open_trades,
        "wins": wins,
        "losses": losses,
        "win_rate_pct": round(wr_pct, 1),
        "sharpe": calc_sharpe,
        "max_dd_pct": round(dd_val, 2),
        "profit_factor": round(pf_val, 2),
        "margin_used": round(margin_used, 2),
        "gross_notional": round(gross_notional, 2),
        "net_delta": round(net_delta, 2),
        "gross_leverage": round(gross_lev, 2),
        "scale_ins": scale_ins,
        "scale_outs": scale_outs,
        "avg_adj_per_trade": round(avg_adj, 2),
        "whitelist": whitelist,
        "blacklist": blacklist,
        "locks": active_locks,
        "force_entry_enable": bool(cfg.get("force_entry_enable", False)),
        "wallet_series": wallet_series,
        "alerts": _summarize_log_alerts(raw_data.get("recent_logs"), now_s),
    }
    return snapshot, all_trades


def _build_profit_over_time(
    closed_trades: List[Dict[str, Any]],
    starting_balance: float,
) -> Dict[str, List[Dict[str, Any]]]:
    """Bucket closed trade P&L into days, weeks, and months with abs $, rel %, and trade count."""
    base = max(starting_balance, 1.0)
    buckets: Dict[str, Dict[str, Dict[str, Any]]] = {
        "days": {},
        "weeks": {},
        "months": {},
    }
    for t in sorted(closed_trades, key=lambda x: x.get("close_timestamp") or 0):
        ts = t.get("close_timestamp") or 0
        if ts <= 0:
            continue
        dt = datetime.fromtimestamp(ts, tz=timezone.utc)
        iso_year, iso_week, _ = dt.isocalendar()
        keys = {
            "days": (dt.strftime("%Y-%m-%d"), dt.strftime("%b %d")),
            "weeks": (f"{iso_year}-W{iso_week:02d}", f"W{iso_week:02d}"),
            "months": (dt.strftime("%Y-%m"), dt.strftime("%b %y")),
        }
        for period, (sort_key, label) in keys.items():
            entry = buckets[period].setdefault(sort_key, {"sort": sort_key, "label": label, "abs_profit": 0.0, "trade_count": 0})
            entry["abs_profit"] += t["profit_abs"]
            entry["trade_count"] += 1

    limits = {"days": 14, "weeks": 12, "months": 12}
    result: Dict[str, List[Dict[str, Any]]] = {}
    for period, mapping in buckets.items():
        items = [mapping[k] for k in sorted(mapping.keys())][-limits[period]:]
        result[period] = [
            {
                "label": it["label"],
                "abs_profit": round(it["abs_profit"], 2),
                "rel_profit_pct": round((it["abs_profit"] / base) * 100.0, 2),
                "trade_count": it["trade_count"],
            }
            for it in items
        ]
    return result


def _build_profit_histogram(trades: List[Dict[str, Any]], bins: int = 20) -> List[Dict[str, Any]]:
    """Compute a clean profit-% distribution histogram."""
    vals = [t["profit_pct"] for t in trades if math.isfinite(t["profit_pct"])]
    if not vals:
        return []
    n_bins = max(5, min(int(bins), 40))
    lo, hi = min(vals), max(vals)
    if abs(hi - lo) < 1e-6:
        return [{"center": round(lo, 1), "count": len(vals), "positive": lo >= 0}]
    width = (hi - lo) / n_bins
    counts = [0] * n_bins
    for v in vals:
        idx = min(n_bins - 1, max(0, int((v - lo) / width)))
        counts[idx] += 1
    out = []
    for i, cnt in enumerate(counts):
        if cnt == 0:
            continue
        center = lo + (i + 0.5) * width
        out.append({"center": round(center, 1), "count": cnt, "positive": center >= 0.0})
    return out


def _build_trade_feed(
    trades: List[Dict[str, Any]],
    limit: int = 60,
) -> List[Dict[str, Any]]:
    """Build a unified reverse-chronological feed of trade events (ENTRY, SCALE_IN, SCALE_OUT, EXIT)."""
    events: List[Dict[str, Any]] = []
    for t in trades:
        pair = t["pair"]
        symbol = pair.split("/")[0] if "/" in pair else pair
        is_short = bool(t["is_short"])
        orders = t.get("orders_chrono") or []
        if orders:
            for idx, o in enumerate(orders):
                kind = str(o.get("kind") or "ENTRY")
                is_entry_leg = kind in ("ENTRY", "SCALE_IN")
                action = ("SELL" if is_short else "BUY") if is_entry_leg else ("BUY" if is_short else "SELL")
                o_ts = int(o.get("ts") or (t["open_timestamp"] if is_entry_leg else t["close_timestamp"]) or 0)
                if kind == "EXIT":
                    pnl_abs: Optional[float] = round(_sf(t.get("profit_abs"), 0.0), 2)
                    profit_pct: Optional[float] = round(_sf(t.get("profit_pct"), 0.0), 2)
                elif kind == "SCALE_OUT":
                    raw_lp = o.get("locked_pnl")
                    pnl_abs = round(_sf(raw_lp, 0.0), 2) if raw_lp is not None else None
                    profit_pct = None
                else:
                    pnl_abs = None
                    profit_pct = None
                events.append({
                    "event_id": f"{t['uid']}:{idx}:{kind}:{o_ts}",
                    "uid": t["uid"],
                    "trade_id": t["id"],
                    "bot_id": t["bot_id"],
                    "bot_name": t["bot_name"],
                    "pair": pair,
                    "symbol": symbol,
                    "side": t["side"],
                    "is_short": is_short,
                    "leverage": t["leverage"],
                    "kind": kind,
                    "action": action,
                    "ts": o_ts,
                    "ts_label": o.get("ts_label") or _fmt_short_ts(o_ts),
                    "price": round(_sf(o.get("price"), t["open_rate"]), 6),
                    "qty": round(_sf(o.get("qty"), t["amount"]), 6),
                    "stake_delta": round(_sf(o.get("stake_delta"), 0.0), 2),
                    "pnl_abs": pnl_abs,
                    "profit_pct": profit_pct,
                    "tag": str(o.get("tag") or (t.get("enter_tag") if is_entry_leg else t.get("exit_reason")) or ""),
                    "is_open": bool(t["is_open"]),
                })
        else:
            # Fallback for Freqtrade instances/strategies that omit orders[]
            open_ts = int(t.get("open_timestamp") or 0)
            events.append({
                "event_id": f"{t['uid']}:synth:ENTRY:{open_ts}",
                "uid": t["uid"],
                "trade_id": t["id"],
                "bot_id": t["bot_id"],
                "bot_name": t["bot_name"],
                "pair": pair,
                "symbol": symbol,
                "side": t["side"],
                "is_short": is_short,
                "leverage": t["leverage"],
                "kind": "ENTRY",
                "action": "SELL" if is_short else "BUY",
                "ts": open_ts,
                "ts_label": _fmt_short_ts(open_ts, str(t.get("open_date") or "")),
                "price": round(_sf(t.get("open_rate"), 0.0), 6),
                "qty": round(_sf(t.get("amount"), 0.0), 6),
                "stake_delta": round(_sf(t.get("stake_amount"), 0.0), 2),
                "pnl_abs": None,
                "profit_pct": None,
                "tag": str(t.get("enter_tag") or ""),
                "is_open": bool(t["is_open"]),
            })
            if not t["is_open"]:
                close_ts = int(t.get("close_timestamp") or open_ts)
                events.append({
                    "event_id": f"{t['uid']}:synth:EXIT:{close_ts}",
                    "uid": t["uid"],
                    "trade_id": t["id"],
                    "bot_id": t["bot_id"],
                    "bot_name": t["bot_name"],
                    "pair": pair,
                    "symbol": symbol,
                    "side": t["side"],
                    "is_short": is_short,
                    "leverage": t["leverage"],
                    "kind": "EXIT",
                    "action": "BUY" if is_short else "SELL",
                    "ts": close_ts,
                    "ts_label": _fmt_short_ts(close_ts, str(t.get("close_date") or "")),
                    "price": round(_sf(t.get("current_rate"), 0.0), 6),
                    "qty": round(_sf(t.get("amount"), 0.0), 6),
                    "stake_delta": round(-_sf(t.get("stake_amount"), 0.0), 2),
                    "pnl_abs": round(_sf(t.get("profit_abs"), 0.0), 2),
                    "profit_pct": round(_sf(t.get("profit_pct"), 0.0), 2),
                    "tag": str(t.get("exit_reason") or ""),
                    "is_open": False,
                })

    events.sort(key=lambda e: (e["ts"], e["trade_id"], e["event_id"]), reverse=True)
    return events[:limit]


def _side_breakdown(trades: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute win-rate, P&L, avg %, and profit factor for a subset (LONG or SHORT)."""
    n = len(trades)
    if n == 0:
        return {
            "count": 0,
            "wins": 0,
            "losses": 0,
            "win_rate_pct": 0.0,
            "pnl_abs": 0.0,
            "avg_pct": 0.0,
            "pf": 0.0,
            "pf_infinite": False,
        }
    wins = sum(1 for t in trades if t["profit_abs"] > 0)
    losses = sum(1 for t in trades if t["profit_abs"] < 0)
    pnl_abs = sum(t["profit_abs"] for t in trades)
    avg_pct = sum(t["profit_pct"] for t in trades) / n
    g_win = sum(t["profit_abs"] for t in trades if t["profit_abs"] > 0)
    g_loss = abs(sum(t["profit_abs"] for t in trades if t["profit_abs"] < 0))
    pf_inf = g_win > 0 and g_loss <= 1e-9
    pf = 99.99 if pf_inf else ((g_win / g_loss) if g_loss > 1e-9 else 0.0)
    return {
        "count": n,
        "wins": wins,
        "losses": losses,
        "win_rate_pct": round((wins / n) * 100.0, 1),
        "pnl_abs": round(pnl_abs, 2),
        "avg_pct": round(avg_pct, 2),
        "pf": round(min(pf, 99.99), 2),
        "pf_infinite": pf_inf,
    }


def compute_detailed_trade_stats(
    trades: List[Dict[str, Any]],
    starting_balance: float,
    now_ts: Optional[int] = None,
    online: bool = True,
    bot_snapshot: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Compute comprehensive quant trade statistics for a single bot or combined fleet."""
    now_s = now_ts if now_ts is not None else int(datetime.now(timezone.utc).timestamp())
    open_trades = [t for t in trades if t.get("is_open")]
    closed_trades = sorted(
        (t for t in trades if not t.get("is_open")),
        key=lambda t: (t.get("close_timestamp") or 0, t.get("id") or 0),
    )

    n_closed = len(closed_trades)
    n_open = len(open_trades)
    all_n = len(trades)
    base_eq = max(float(starting_balance or 0.0), 1.0)

    open_pnl = sum(t["profit_abs"] for t in open_trades)
    closed_pnl = (
        float(bot_snapshot["closed_pnl"])
        if bot_snapshot is not None and n_closed == 0 and abs(float(bot_snapshot.get("closed_pnl") or 0.0)) > 0
        else sum(t["profit_abs"] for t in closed_trades)
    )
    total_pnl = closed_pnl + open_pnl
    roi_pct = (total_pnl / base_eq * 100.0) if starting_balance and starting_balance > 0 else 0.0
    locked_partial = sum(t["locked_partial_pnl"] for t in open_trades)
    funding_fees = sum(t.get("funding_fees", 0.0) for t in trades)

    win_trades = [t for t in closed_trades if t["profit_abs"] > 0]
    loss_trades = [t for t in closed_trades if t["profit_abs"] < 0]
    be_count = n_closed - len(win_trades) - len(loss_trades)
    wins = len(win_trades)
    losses = len(loss_trades)
    wr_pct = (wins / n_closed * 100.0) if n_closed > 0 else 0.0

    gross_win = sum(t["profit_abs"] for t in win_trades)
    gross_loss = abs(sum(t["profit_abs"] for t in loss_trades))
    pf_infinite = gross_win > 0.0 and gross_loss <= 1e-9
    pf = 99.99 if pf_infinite else ((gross_win / gross_loss) if gross_loss > 1e-9 else 0.0)

    avg_win_abs = (gross_win / wins) if wins > 0 else 0.0
    avg_loss_abs = (-gross_loss / losses) if losses > 0 else 0.0
    avg_win_pct = (sum(t["profit_pct"] for t in win_trades) / wins) if wins > 0 else 0.0
    avg_loss_pct = (sum(t["profit_pct"] for t in loss_trades) / losses) if losses > 0 else 0.0

    avg_trade_abs = (sum(t["profit_abs"] for t in closed_trades) / n_closed) if n_closed > 0 else 0.0
    avg_trade_pct = (sum(t["profit_pct"] for t in closed_trades) / n_closed) if n_closed > 0 else 0.0
    pcts_sorted = sorted(t["profit_pct"] for t in closed_trades)
    if pcts_sorted:
        mid = len(pcts_sorted) // 2
        median_pct = pcts_sorted[mid] if len(pcts_sorted) % 2 == 1 else (pcts_sorted[mid - 1] + pcts_sorted[mid]) / 2.0
    else:
        median_pct = 0.0

    payoff_ratio = (avg_win_pct / abs(avg_loss_pct)) if abs(avg_loss_pct) > 1e-9 else (0.0 if wins == 0 else 9.99)
    payoff_abs_ratio = (avg_win_abs / abs(avg_loss_abs)) if abs(avg_loss_abs) > 1e-9 else (0.0 if wins == 0 else 9.99)
    expectancy_r = (
        ((wins / n_closed) * avg_win_abs - (losses / n_closed) * abs(avg_loss_abs)) / abs(avg_loss_abs)
        if (n_closed > 0 and abs(avg_loss_abs) > 1e-9)
        else 0.0
    )

    # Equity curve -> Max DD (abs & %), Sharpe, Sortino, Calmar, Recovery Factor
    eq = base_eq
    peak = eq
    max_dd_pct = 0.0
    max_dd_abs = 0.0
    daily_returns: Dict[str, float] = defaultdict(float)
    for t in closed_trades:
        pnl = t["profit_abs"]
        eq += pnl
        if eq > peak:
            peak = eq
        dd_abs = eq - peak
        dd_pct = (dd_abs / peak) * 100.0 if peak > 0 else 0.0
        if dd_pct < max_dd_pct:
            max_dd_pct = dd_pct
        if dd_abs < max_dd_abs:
            max_dd_abs = dd_abs
        ts = t.get("close_timestamp") or 0
        day_key = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d") if ts > 0 else f"t{t['id']}"
        daily_returns[day_key] += pnl / max(peak, 1.0)

    rets = list(daily_returns.values())
    if len(rets) >= 2:
        mean_r = sum(rets) / len(rets)
        var = sum((r - mean_r) ** 2 for r in rets) / (len(rets) - 1)
        std = math.sqrt(var)
        sharpe = (mean_r / std) * math.sqrt(365.0) if std > 1e-9 else 0.0
        downside_sq = [min(0.0, r) ** 2 for r in rets]
        down_std = math.sqrt(sum(downside_sq) / len(rets))
        sortino = (mean_r / down_std) * math.sqrt(365.0) if down_std > 1e-9 else (9.99 if mean_r > 0 else 0.0)
    else:
        sharpe = 0.0
        sortino = 0.0

    calmar = (roi_pct / abs(max_dd_pct)) if abs(max_dd_pct) > 1e-6 else 0.0
    recovery_factor = (closed_pnl / abs(max_dd_abs)) if abs(max_dd_abs) > 1e-6 else 0.0

    # Streaks
    max_win_streak = 0
    max_loss_streak = 0
    cur_win = 0
    cur_loss = 0
    current_streak = 0
    for t in closed_trades:
        if t["profit_abs"] > 0:
            cur_win += 1
            cur_loss = 0
            if cur_win > max_win_streak:
                max_win_streak = cur_win
            current_streak = cur_win
        elif t["profit_abs"] < 0:
            cur_loss += 1
            cur_win = 0
            if cur_loss > max_loss_streak:
                max_loss_streak = cur_loss
            current_streak = -cur_loss

    # Best & Worst trades
    pool = closed_trades if closed_trades else open_trades
    best_t = max(pool, key=lambda t: (t["profit_pct"], t["profit_abs"])) if pool else None
    worst_t = min(pool, key=lambda t: (t["profit_pct"], t["profit_abs"])) if pool else None

    def _pack_extreme(tr: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not tr:
            return None
        pair = tr["pair"]
        return {
            "pair": pair,
            "symbol": pair.split("/")[0] if "/" in pair else pair,
            "pct": tr["profit_pct"],
            "abs": tr["profit_abs"],
            "side": tr["side"],
            "id": tr["id"],
            "uid": tr["uid"],
        }

    # Durations & cadence
    win_durs = [t["close_timestamp"] - t["open_timestamp"] for t in win_trades if t["close_timestamp"] > t["open_timestamp"] > 0]
    loss_durs = [t["close_timestamp"] - t["open_timestamp"] for t in loss_trades if t["close_timestamp"] > t["open_timestamp"] > 0]
    all_durs = sorted(t["close_timestamp"] - t["open_timestamp"] for t in closed_trades if t["close_timestamp"] > t["open_timestamp"] > 0)
    avg_dur = (sum(all_durs) / len(all_durs)) if all_durs else 0.0
    med_dur = (all_durs[len(all_durs) // 2] if len(all_durs) % 2 == 1 else (all_durs[len(all_durs) // 2 - 1] + all_durs[len(all_durs) // 2]) / 2.0) if all_durs else 0.0
    avg_win_dur = (sum(win_durs) / len(win_durs)) if win_durs else 0.0
    avg_loss_dur = (sum(loss_durs) / len(loss_durs)) if loss_durs else 0.0

    closed_ts_list = [t["close_timestamp"] for t in closed_trades if t.get("close_timestamp")]
    if closed_ts_list:
        first_open = min((t["open_timestamp"] for t in closed_trades if t.get("open_timestamp")), default=closed_ts_list[0])
        span_days = max(1.0, (max(closed_ts_list[-1], now_s) - first_open) / 86400.0)
        trades_per_day = n_closed / span_days
    else:
        trades_per_day = 0.0

    # 7D & 30D rolling realized P&L
    c7 = now_s - 7 * 86400
    c30 = now_s - 30 * 86400
    t7 = [t for t in closed_trades if (t.get("close_timestamp") or 0) >= c7]
    t30 = [t for t in closed_trades if (t.get("close_timestamp") or 0) >= c30]

    # Capital sizing
    avg_stake = (sum(t["stake_amount"] for t in trades) / all_n) if all_n > 0 else 0.0
    avg_lev = (sum(t["leverage"] for t in trades) / all_n) if all_n > 0 else 0.0
    avg_notional = (sum(t["notional"] for t in trades) / all_n) if all_n > 0 else 0.0

    # Scaling stats
    scaled_all = [t for t in trades if (t["scale_ins"] + t["scale_outs"]) > 0]
    unscaled_all = [t for t in trades if (t["scale_ins"] + t["scale_outs"]) == 0]
    scale_ins = sum(t["scale_ins"] for t in trades)
    scale_outs = sum(t["scale_outs"] for t in trades)
    avg_fills = (sum(t["total_fills"] for t in trades) / all_n) if all_n > 0 else 0.0
    scaled_wr = (sum(1 for t in scaled_all if (t["profit_abs"] + (t["locked_partial_pnl"] if t["is_open"] else 0.0)) > 0) / len(scaled_all) * 100.0) if scaled_all else 0.0
    unscaled_wr = (sum(1 for t in unscaled_all if t["profit_abs"] > 0) / len(unscaled_all) * 100.0) if unscaled_all else 0.0
    scaled_pnl = sum(t["profit_abs"] + (t["locked_partial_pnl"] if t["is_open"] else 0.0) for t in scaled_all)
    unscaled_pnl = sum(t["profit_abs"] for t in unscaled_all)

    # Long vs Short (closed trades)
    long_closed = [t for t in closed_trades if not t["is_short"]]
    short_closed = [t for t in closed_trades if t["is_short"]]

    # Recent form (last 12 closed trades)
    recent_form = [
        {
            "win": t["profit_abs"] > 0,
            "pct": t["profit_pct"],
            "abs": t["profit_abs"],
            "symbol": t["pair"].split("/")[0] if "/" in t["pair"] else t["pair"],
            "side": t["side"],
            "id": t["id"],
            "uid": t["uid"],
        }
        for t in closed_trades[-12:]
    ]

    # Pair attribution (closed trades)
    pair_acc: Dict[str, Dict[str, Any]] = {}
    for t in closed_trades:
        p = t["pair"]
        sym = p.split("/")[0] if "/" in p else p
        row = pair_acc.setdefault(p, {"pair": p, "symbol": sym, "count": 0, "wins": 0, "pnl_abs": 0.0, "sum_pct": 0.0})
        row["count"] += 1
        if t["profit_abs"] > 0:
            row["wins"] += 1
        row["pnl_abs"] += t["profit_abs"]
        row["sum_pct"] += t["profit_pct"]
    pair_rows = [
        {
            "pair": r["pair"],
            "symbol": r["symbol"],
            "count": r["count"],
            "wins": r["wins"],
            "wr_pct": round((r["wins"] / r["count"]) * 100.0, 1),
            "pnl_abs": round(r["pnl_abs"], 2),
            "avg_pct": round(r["sum_pct"] / r["count"], 2),
        }
        for r in pair_acc.values()
    ]
    pair_rows.sort(key=lambda r: r["pnl_abs"], reverse=True)
    top_pairs = pair_rows[:5]
    worst_pairs = sorted([r for r in pair_rows if r["pnl_abs"] < 0], key=lambda r: r["pnl_abs"])[:3]

    # Exit reason attribution
    exit_acc: Dict[str, Dict[str, Any]] = {}
    for t in closed_trades:
        key = str(t.get("exit_reason") or "unknown").strip() or "unknown"
        row = exit_acc.setdefault(key, {"reason": key, "count": 0, "wins": 0, "pnl_abs": 0.0, "sum_pct": 0.0})
        row["count"] += 1
        if t["profit_abs"] > 0:
            row["wins"] += 1
        row["pnl_abs"] += t["profit_abs"]
        row["sum_pct"] += t["profit_pct"]
    exit_reasons = sorted(
        [
            {
                "reason": r["reason"],
                "count": r["count"],
                "share_pct": round((r["count"] / n_closed) * 100.0, 1) if n_closed else 0.0,
                "wr_pct": round((r["wins"] / r["count"]) * 100.0, 1),
                "pnl_abs": round(r["pnl_abs"], 2),
                "avg_pct": round(r["sum_pct"] / r["count"], 2),
            }
            for r in exit_acc.values()
        ],
        key=lambda r: (r["count"], abs(r["pnl_abs"])),
        reverse=True,
    )[:6]

    # Entry tag attribution (closed trades)
    tag_acc: Dict[str, Dict[str, Any]] = {}
    for t in closed_trades:
        key = str(t.get("enter_tag") or "default").strip() or "default"
        row = tag_acc.setdefault(key, {"tag": key, "count": 0, "wins": 0, "pnl_abs": 0.0, "sum_pct": 0.0})
        row["count"] += 1
        if t["profit_abs"] > 0:
            row["wins"] += 1
        row["pnl_abs"] += t["profit_abs"]
        row["sum_pct"] += t["profit_pct"]
    enter_tags = sorted(
        [
            {
                "tag": r["tag"],
                "count": r["count"],
                "share_pct": round((r["count"] / n_closed) * 100.0, 1) if n_closed else 0.0,
                "wr_pct": round((r["wins"] / r["count"]) * 100.0, 1),
                "pnl_abs": round(r["pnl_abs"], 2),
                "avg_pct": round(r["sum_pct"] / r["count"], 2),
            }
            for r in tag_acc.values()
        ],
        key=lambda r: (r["count"], abs(r["pnl_abs"])),
        reverse=True,
    )[:6]

    return {
        "online": online,
        "has_data": all_n > 0,
        "closed_count": n_closed,
        "open_count": n_open,
        "wins": wins,
        "losses": losses,
        "breakeven": be_count,
        "win_rate_pct": round(wr_pct, 1),
        "closed_pnl": round(closed_pnl, 2),
        "open_pnl": round(open_pnl, 2),
        "total_pnl": round(total_pnl, 2),
        "roi_pct": round(roi_pct, 2),
        "gross_win": round(gross_win, 2),
        "gross_loss": round(gross_loss, 2),
        "locked_partial_pnl": round(locked_partial, 2),
        "funding_fees": round(funding_fees, 2),
        "profit_factor": round(min(pf, 99.99), 2),
        "pf_infinite": pf_infinite,
        "sharpe": round(sharpe, 2),
        "sortino": round(min(max(sortino, -99.99), 99.99), 2),
        "calmar": round(min(max(calmar, -99.99), 99.99), 2),
        "recovery_factor": round(min(max(recovery_factor, -99.99), 99.99), 2),
        "max_dd_pct": round(max_dd_pct, 2),
        "max_dd_abs": round(max_dd_abs, 2),
        "expectancy_abs": round(avg_trade_abs, 2),
        "expectancy_pct": round(avg_trade_pct, 2),
        "expectancy_r": round(expectancy_r, 2),
        "median_pct": round(median_pct, 2),
        "avg_win_abs": round(avg_win_abs, 2),
        "avg_win_pct": round(avg_win_pct, 2),
        "avg_loss_abs": round(avg_loss_abs, 2),
        "avg_loss_pct": round(avg_loss_pct, 2),
        "payoff_ratio": round(min(payoff_ratio, 99.99), 2),
        "payoff_abs_ratio": round(min(payoff_abs_ratio, 99.99), 2),
        "best_trade": _pack_extreme(best_t),
        "worst_trade": _pack_extreme(worst_t),
        "long": _side_breakdown(long_closed),
        "short": _side_breakdown(short_closed),
        "max_win_streak": max_win_streak,
        "max_loss_streak": max_loss_streak,
        "current_streak": current_streak,
        "avg_duration": _fmt_duration_secs(avg_dur),
        "median_duration": _fmt_duration_secs(med_dur),
        "avg_win_duration": _fmt_duration_secs(avg_win_dur),
        "avg_loss_duration": _fmt_duration_secs(avg_loss_dur),
        "trades_per_day": round(trades_per_day, 2),
        "pnl_7d_closed": round(sum(t["profit_abs"] for t in t7), 2),
        "trades_7d": len(t7),
        "pnl_30d_closed": round(sum(t["profit_abs"] for t in t30), 2),
        "trades_30d": len(t30),
        "avg_stake": round(avg_stake, 2),
        "avg_leverage": round(avg_lev, 2),
        "avg_notional": round(avg_notional, 2),
        "scaled_count": len(scaled_all),
        "unscaled_count": len(unscaled_all),
        "scale_ins": scale_ins,
        "scale_outs": scale_outs,
        "avg_fills": round(avg_fills, 2),
        "scaled_wr_pct": round(scaled_wr, 1),
        "scaled_pnl_abs": round(scaled_pnl, 2),
        "unscaled_wr_pct": round(unscaled_wr, 1),
        "unscaled_pnl_abs": round(unscaled_pnl, 2),
        "recent_form": recent_form,
        "top_pairs": top_pairs,
        "worst_pairs": worst_pairs,
        "exit_reasons": exit_reasons,
        "enter_tags": enter_tags,
    }


def aggregate_fleet(
    bot_snapshots: List[Dict[str, Any]],
    all_trades: List[Dict[str, Any]],
    scope: str = "ALL",
    hist_bins: int = 20,
    now_ts: Optional[int] = None,
) -> Dict[str, Any]:
    """Aggregate fleet-wide or single-bot telemetry, exposure, scaling stats, and FreqUI charts."""
    now_s = now_ts if now_ts is not None else int(datetime.now(timezone.utc).timestamp())
    scoped_bots = bot_snapshots if scope == "ALL" else [b for b in bot_snapshots if b["id"] == scope]
    if not scoped_bots and bot_snapshots:
        scoped_bots = bot_snapshots
        scope = "ALL"

    scoped_ids = {b["id"] for b in scoped_bots}
    scoped_trades = [t for t in all_trades if t["bot_id"] in scoped_ids]
    open_trades = [t for t in scoped_trades if t["is_open"]]
    closed_trades = [t for t in scoped_trades if not t["is_open"]]

    online_scoped = [b for b in scoped_bots if b["online"]]
    total_bal = sum(b["balance"] for b in online_scoped)
    starting_bal = sum(b["starting_balance"] for b in online_scoped)
    open_pnl = sum(b["open_pnl"] for b in online_scoped)
    closed_pnl = sum(b["closed_pnl"] for b in online_scoped)
    locked_partial = sum(b["locked_partial_pnl"] for b in online_scoped)
    total_pnl = open_pnl + closed_pnl
    roi_pct = (total_pnl / starting_bal * 100.0) if starting_bal > 0.0 else 0.0

    margin_used = sum(b["margin_used"] for b in online_scoped)
    gross_notional = sum(b["gross_notional"] for b in online_scoped)
    net_delta = sum(b["net_delta"] for b in online_scoped)
    open_slots = sum(b["open_slots"] for b in online_scoped)
    max_slots = sum(b["max_slots"] for b in online_scoped)
    wins = sum(b["wins"] for b in online_scoped)
    losses = sum(b["losses"] for b in online_scoped)
    scale_ins = sum(b["scale_ins"] for b in online_scoped)
    scale_outs = sum(b["scale_outs"] for b in online_scoped)

    # Scaled vs unscaled win-rate comparison across all scoped closed + open trades
    scaled_trades = [t for t in scoped_trades if (t["scale_ins"] + t["scale_outs"]) > 0]
    unscaled_trades = [t for t in scoped_trades if (t["scale_ins"] + t["scale_outs"]) == 0]
    scaled_wr = (
        sum(1 for t in scaled_trades if (t["profit_abs"] + t["locked_partial_pnl"]) > 0) / len(scaled_trades) * 100.0
        if scaled_trades
        else 0.0
    )
    unscaled_wr = (
        sum(1 for t in unscaled_trades if t["profit_abs"] > 0) / len(unscaled_trades) * 100.0
        if unscaled_trades
        else 0.0
    )

    sharpe, max_dd, pf = _compute_return_stats(closed_trades, starting_bal or total_bal or 1.0)
    if len(online_scoped) == 1 and online_scoped[0]["sharpe"] != 0.0:
        sharpe = online_scoped[0]["sharpe"]
        max_dd = online_scoped[0]["max_dd_pct"]
        pf = online_scoped[0]["profit_factor"]

    # Cross-bot aggregated net exposure by asset
    exp_map: Dict[str, Dict[str, Any]] = {}
    for t in open_trades:
        sym = t["pair"].split("/")[0] if "/" in t["pair"] else t["pair"]
        row = exp_map.setdefault(sym, {
            "symbol": sym,
            "net_notional": 0.0,
            "gross_notional": 0.0,
            "long_notional": 0.0,
            "short_notional": 0.0,
            "bots": [],
        })
        n = t["notional"]
        row["gross_notional"] += n
        if t["is_short"]:
            row["net_notional"] -= n
            row["short_notional"] += n
        else:
            row["net_notional"] += n
            row["long_notional"] += n
        if t["bot_name"] not in row["bots"]:
            row["bots"].append(t["bot_name"])

    exposure = sorted(
        [
            {
                **r,
                "net_notional": round(r["net_notional"], 2),
                "gross_notional": round(r["gross_notional"], 2),
                "long_notional": round(r["long_notional"], 2),
                "short_notional": round(r["short_notional"], 2),
                "overlap": len(r["bots"]) > 1,
            }
            for r in exp_map.values()
        ],
        key=lambda x: abs(x["net_notional"]),
        reverse=True,
    )

    # Combined cumulative profit curve
    ordered_closed = sorted(closed_trades, key=lambda t: (t["close_timestamp"], t["id"]))
    cum_points: List[Dict[str, Any]] = []
    running = 0.0
    if ordered_closed:
        start_ts = ordered_closed[0]["open_timestamp"] or ordered_closed[0]["close_timestamp"]
        cum_points.append({"t": start_ts, "d": _fmt_short_ts(start_ts), "pnl": 0.0})
        for t in ordered_closed:
            running += t["profit_abs"]
            cum_points.append({"t": t["close_timestamp"], "d": _fmt_short_ts(t["close_timestamp"]), "pnl": round(running, 2)})
    else:
        cum_points.append({"t": now_s - 86400, "d": _fmt_short_ts(now_s - 86400), "pnl": 0.0})
    cum_points.append({"t": now_s, "d": "Now", "pnl": round(running + open_pnl, 2)})

    # Trades Log chronological strip (last 40 closed + open)
    trades_log = [
        {
            "uid": t["uid"],
            "bot_name": t["bot_name"],
            "pair": t["pair"],
            "profit_pct": t["profit_pct"],
            "profit_abs": t["profit_abs"],
            "is_open": t["is_open"],
            "date": t["close_date"] or t["open_date"],
        }
        for t in sorted(scoped_trades, key=lambda x: (x["close_timestamp"] or x["open_timestamp"] or 0))[-40:]
    ]

    # Sort open trades by profit_pct desc, closed by close_timestamp desc
    open_trades_sorted = sorted(open_trades, key=lambda t: t["profit_pct"], reverse=True)
    closed_trades_sorted = sorted(closed_trades, key=lambda t: (t["close_timestamp"], t["id"]), reverse=True)

    # Additional Cumulative Profit widget telemetry: 7d closed P&L, expectancy, best/worst trade %
    cutoff_7d = now_s - 7 * 86400
    pnl_7d_closed = sum(t["profit_abs"] for t in closed_trades if (t.get("close_timestamp") or 0) >= cutoff_7d)
    avg_trade_abs = (sum(t["profit_abs"] for t in closed_trades) / len(closed_trades)) if closed_trades else 0.0
    avg_trade_pct = (sum(t["profit_pct"] for t in closed_trades) / len(closed_trades)) if closed_trades else 0.0
    all_pcts = [t["profit_pct"] for t in scoped_trades if math.isfinite(t["profit_pct"])]
    best_trade_pct = max(all_pcts) if all_pcts else 0.0
    worst_trade_pct = min(all_pcts) if all_pcts else 0.0

    # Detailed per-bot and combined trade statistics for Chart & Trade page analytics panel
    trades_by_bot: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for t in scoped_trades:
        trades_by_bot[t["bot_id"]].append(t)
    trade_stats_by_bot: Dict[str, Dict[str, Any]] = {
        b["id"]: compute_detailed_trade_stats(
            trades_by_bot.get(b["id"], []),
            b["starting_balance"] or b["balance"] or 1.0,
            now_ts=now_s,
            online=bool(b["online"]),
            bot_snapshot=b,
        )
        for b in scoped_bots
    }
    trade_stats_combined = compute_detailed_trade_stats(
        scoped_trades,
        starting_bal or total_bal or 1.0,
        now_ts=now_s,
        online=len(online_scoped) > 0,
    )

    return {
        "generated_at": now_s,
        "scope": scope,
        "summary": {
            "total_balance": round(total_bal, 2),
            "starting_balance": round(starting_bal, 2),
            "open_pnl": round(open_pnl, 2),
            "closed_pnl": round(closed_pnl, 2),
            "total_pnl": round(total_pnl, 2),
            "roi_pct": round(roi_pct, 2),
            "locked_partial_pnl": round(locked_partial, 2),
            "pnl_7d": round(pnl_7d_closed + open_pnl, 2),
            "pnl_7d_closed": round(pnl_7d_closed, 2),
            "avg_trade_abs": round(avg_trade_abs, 2),
            "avg_trade_pct": round(avg_trade_pct, 2),
            "best_trade_pct": round(best_trade_pct, 2),
            "worst_trade_pct": round(worst_trade_pct, 2),
            "closed_count": len(closed_trades),
            "margin_used": round(margin_used, 2),
            "free_margin": round(max(0.0, total_bal - margin_used), 2),
            "margin_util_pct": round((margin_used / total_bal * 100.0) if total_bal > 0 else 0.0, 1),
            "gross_notional": round(gross_notional, 2),
            "net_delta": round(net_delta, 2),
            "gross_leverage": round((gross_notional / total_bal) if total_bal > 0.0 else 0.0, 2),
            "open_slots": open_slots,
            "max_slots": max_slots,
            "wins": wins,
            "losses": losses,
            "win_rate_pct": round((wins / (wins + losses) * 100.0) if (wins + losses) > 0 else 0.0, 1),
            "sharpe": sharpe,
            "max_dd_pct": max_dd,
            "profit_factor": pf,
            "scale_ins": scale_ins,
            "scale_outs": scale_outs,
            "avg_adj_per_trade": round(((scale_ins + scale_outs) / len(scoped_trades)) if scoped_trades else 0.0, 2),
            "scaled_wr_pct": round(scaled_wr, 1),
            "unscaled_wr_pct": round(unscaled_wr, 1),
            "online_bots": sum(1 for b in bot_snapshots if b["online"]),
            "total_bots": len(bot_snapshots),
        },
        "bots": bot_snapshots,
        "open_trades": open_trades_sorted,
        "closed_trades": closed_trades_sorted,
        "exposure": exposure,
        "cumulative_profit": cum_points,
        "profit_over_time": _build_profit_over_time(closed_trades, starting_bal or total_bal),
        "wallet_history": [
            {"id": b["id"], "name": b["name"], "color": b["color"], "series": b["wallet_series"]}
            for b in scoped_bots
            if b["online"] and b["wallet_series"]
        ],
        "trades_log": trades_log,
        "trade_feed": _build_trade_feed(scoped_trades, limit=60),
        "profit_distribution": _build_profit_histogram(closed_trades or scoped_trades, bins=hist_bins),
        "trade_stats": {
            "combined": trade_stats_combined,
            "by_bot": trade_stats_by_bot,
        },
    }


def parse_pair_candles(
    raw_payload: Dict[str, Any],
    pair_trades: Optional[List[Dict[str, Any]]] = None,
    plot_config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Parse Freqtrade `/api/v1/pair_candles` cleanly for Lightweight Charts v5.

    - Preserves whitespace `{time}` gap entries for NaN values so sparse columns
      NEVER draw diagonal chords across candles.
    - Respects Freqtrade's standard `plot_config` (`main_plot` / `subplots`) when
      available while still auto-pruning empty/constant subplots.
    - Separates incompatible-magnitude indicators into distinct `panes` so a
      0..40 series never crushes a [-1..+1] oscillator flat on the same Y-axis.
    - Emits `price_lines` (Avg Entry & Liquidation) for active open trades.
    """
    columns = list(raw_payload.get("columns") or [])
    rows = list(raw_payload.get("data") or [])
    empty_resp: Dict[str, Any] = {
        "candles": [],
        "volume": [],
        "overlay_indicators": [],
        "pane_indicators": [],
        "panes": [],
        "hidden_empty_columns": [],
        "markers": [],
        "price_lines": [],
    }
    if not columns or not rows:
        return empty_resp

    col_idx = {str(c): i for i, c in enumerate(columns)}
    date_i = col_idx.get("date", col_idx.get("__date_ts", 0))
    open_i = col_idx.get("open", 1)
    high_i = col_idx.get("high", 2)
    low_i = col_idx.get("low", 3)
    close_i = col_idx.get("close", 4)
    vol_i = col_idx.get("volume", 5)

    candles: List[Dict[str, Any]] = []
    volume: List[Dict[str, Any]] = []
    valid_row_indices: List[int] = []
    times: List[int] = []
    last_t = -1

    for r_idx, row in enumerate(rows):
        if not isinstance(row, (list, tuple)) or len(row) <= max(date_i, close_i):
            continue
        raw_dt = row[date_i]
        t_sec = _parse_ts_sec(raw_dt, raw_dt if isinstance(raw_dt, str) else None)
        o = _sf(row[open_i], 0.0)
        h = _sf(row[high_i], 0.0)
        l = _sf(row[low_i], 0.0)
        c = _sf(row[close_i], 0.0)
        v = _sf(row[vol_i], 0.0) if vol_i < len(row) else 0.0
        if t_sec <= 0 or c <= 0.0 or t_sec <= last_t:
            continue
        last_t = t_sec
        candles.append({"time": t_sec, "open": o, "high": h, "low": l, "close": c})
        volume.append({"time": t_sec, "value": v, "up": c >= o})
        valid_row_indices.append(r_idx)
        times.append(t_sec)

    if not candles:
        return empty_resp

    n_bars = len(candles)
    sorted_closes = sorted(c["close"] for c in candles)
    med_close = sorted_closes[n_bars // 2]

    # Parse optional standard Freqtrade plot_config
    pc = plot_config if isinstance(plot_config, dict) else {}
    pc_main = pc.get("main_plot") if isinstance(pc.get("main_plot"), dict) else {}
    pc_subplots = pc.get("subplots") if isinstance(pc.get("subplots"), dict) else {}
    subplot_lookup: Dict[str, Tuple[str, Optional[str]]] = {}
    for sp_name, sp_cols in pc_subplots.items():
        if isinstance(sp_cols, dict):
            for col_name, col_cfg in sp_cols.items():
                col_color = col_cfg.get("color") if isinstance(col_cfg, dict) else None
                subplot_lookup[str(col_name)] = (str(sp_name), col_color)

    overlay_indicators: List[Dict[str, Any]] = []
    pane_candidates: List[Dict[str, Any]] = []
    hidden_empty: List[str] = []

    SIGNAL_OVERLAY_META: Dict[str, Tuple[str, str]] = {
        "_enter_long_signal_close": ("Long Signal", "#35e6c0"),
        "_enter_short_signal_close": ("Short Signal", "#e86f7c"),
        "_exit_long_signal_close": ("Exit Long Sig", "#edc178"),
        "_exit_short_signal_close": ("Exit Short Sig", "#66c7e8"),
    }

    def _pretty_label(col: str) -> str:
        if col in SIGNAL_OVERLAY_META:
            return SIGNAL_OVERLAY_META[col][0]
        cleaned = col.lstrip("_").replace("_", " ").strip()
        return cleaned.title() if cleaned else col

    for col_name, idx in col_idx.items():
        if col_name in RESERVED_CANDLE_COLS or col_name.startswith("__"):
            continue
        # Preserve {time} whitespace entries for missing/NaN bars so lines break cleanly!
        pts_with_gaps: List[Dict[str, Any]] = []
        pts_dense: List[Dict[str, Any]] = []
        vals: List[float] = []
        for pos, r_idx in enumerate(valid_row_indices):
            row = rows[r_idx]
            raw_v = row[idx] if idx < len(row) else None
            fv: Optional[float] = None
            if raw_v is not None and not isinstance(raw_v, (bool, str)):
                try:
                    cand = float(raw_v)
                    if math.isfinite(cand):
                        fv = cand
                except (TypeError, ValueError):
                    fv = None
            if fv is not None:
                pt = {"time": times[pos], "value": fv}
                pts_with_gaps.append(pt)
                pts_dense.append(pt)
                vals.append(fv)
            else:
                pts_with_gaps.append({"time": times[pos]})

        is_in_main = col_name in pc_main
        is_in_sub = col_name in subplot_lookup
        col_cfg = pc_main.get(col_name) if isinstance(pc_main.get(col_name), dict) else {}
        is_signal_col = col_name in SIGNAL_OVERLAY_META or col_name.endswith("_signal_close")
        cfg_type = str(col_cfg.get("type") or "").lower()

        # Auto-prune empty/all-zero columns; allow single-bar scatter signals and flat main_plot anchors
        if not vals or (max(vals) == 0.0 and min(vals) == 0.0):
            hidden_empty.append(col_name)
            continue
        is_constant = (max(vals) - min(vals) < 1e-12)
        if not is_signal_col and cfg_type != "scatter":
            if len(vals) < 2 or (is_constant and not is_in_main):
                hidden_empty.append(col_name)
                continue

        coverage = len(vals) / max(n_bars, 1)
        s_vals = sorted(vals)
        med_v = s_vals[len(s_vals) // 2]
        v_min, v_max = min(vals), max(vals)
        max_abs = max(abs(v_min), abs(v_max), 1e-9)

        is_price_scale = med_close > 0.0 and (0.55 * med_close <= med_v <= 1.85 * med_close)

        if is_in_main or is_signal_col or (not is_in_sub and is_price_scale):
            is_scatter = is_signal_col or cfg_type == "scatter" or coverage < 0.20
            sig_meta = SIGNAL_OVERLAY_META.get(col_name)
            color = col_cfg.get("color") or (sig_meta[1] if sig_meta else None)
            overlay_indicators.append({
                "name": col_name,
                "label": _pretty_label(col_name),
                "plot_type": "scatter" if is_scatter else "line",
                "points": pts_dense if is_scatter else pts_with_gaps,
                "count": len(vals),
                "latest": round(vals[-1], 6),
                "coverage": round(coverage, 2),
                "default_on": True,
                "color": color,
            })
        else:
            sp_group, sp_color = subplot_lookup.get(col_name, (None, None))
            # Assign scale bucket so 0..40 series NEVER crush [-1..+1] oscillators
            if max_abs <= 2.5:
                scale_bucket = "osc_unit"       # [-2.5 .. +2.5] (scores, weights, vol, ratios)
            elif max_abs <= 120.0:
                scale_bucket = "osc_medium"     # [2.5 .. 120] (RSI, drift %, ADX)
            else:
                scale_bucket = "osc_large"      # [>120] (large unbounded values)
            pane_candidates.append({
                "name": col_name,
                "points": pts_with_gaps,
                "latest": round(vals[-1], 6),
                "coverage": round(coverage, 2),
                "max_abs": round(max_abs, 4),
                "subplot_group": sp_group,
                "scale_bucket": scale_bucket,
                "color": sp_color,
            })

    # Group pane indicators into clean, scale-compatible panes (max 2 stacked panes)
    panes: List[Dict[str, Any]] = []
    if pc_subplots and any(c["subplot_group"] for c in pane_candidates):
        grouped: Dict[str, List[Dict[str, Any]]] = {}
        for c in pane_candidates:
            grp = c["subplot_group"] or c["scale_bucket"]
            grouped.setdefault(grp, []).append(c)
        # Prioritize strategy-declared plot_config subplots first
        ordered_groups = [g for g in pc_subplots.keys() if g in grouped]
        for g in grouped:
            if g not in ordered_groups:
                ordered_groups.append(g)
        for g in ordered_groups[:2]:
            series = grouped[g]
            # Within a pane, still avoid mixing wildly mismatched scales (default-off outliers)
            if len(series) > 1:
                med_scale = sorted(s["max_abs"] for s in series)[len(series) // 2]
                for s in series:
                    s["default_on"] = (s["max_abs"] <= max(med_scale * 5.0, 2.5))
            else:
                series[0]["default_on"] = True
            panes.append({"id": g, "title": g.replace("_", " "), "series": series[:5]})
    elif pane_candidates:
        bucket_titles = {
            "osc_unit": "Signals & Oscillators",
            "osc_medium": "Drift & Momentum",
            "osc_large": "Magnitude Metrics",
        }
        by_bucket: Dict[str, List[Dict[str, Any]]] = {}
        for c in pane_candidates:
            by_bucket.setdefault(c["scale_bucket"], []).append(c)
        # Prefer unit-scale oscillators first, then medium, then large
        for bk in ("osc_unit", "osc_medium", "osc_large"):
            if bk in by_bucket and len(panes) < 2:
                series = by_bucket[bk][:5]
                for idx_s, s in enumerate(series):
                    s["default_on"] = idx_s < 3
                panes.append({"id": bk, "title": bucket_titles[bk], "series": series})

    # Keep flat `pane_indicators` for backward compatibility
    pane_indicators = [s for p in panes for s in p["series"]]
    # Put continuous line overlays before scatter signal overlays
    overlay_indicators.sort(key=lambda o: (1 if o.get("plot_type") == "scatter" else 0, o["name"]))
    overlay_indicators = overlay_indicators[:8]

    # Build ENTRY / SCALE_IN / SCALE_OUT / EXIT markers + active trade horizontal price lines
    markers: List[Dict[str, Any]] = []
    price_lines: List[Dict[str, Any]] = []
    if pair_trades and times:
        t_min, t_max = times[0], times[-1]
        for tr in pair_trades:
            if tr.get("is_open"):
                if _sf(tr.get("open_rate"), 0.0) > 0.0:
                    price_lines.append({
                        "price": tr["open_rate"],
                        "color": "#edc178",
                        "title": f"Avg Entry #{tr['id']} ({tr['side'][0]})",
                        "kind": "entry",
                    })
                if tr.get("stop_loss_abs") and _sf(tr["stop_loss_abs"], 0.0) > 0.0:
                    dist_pct = tr.get("stoploss_current_dist_pct")
                    dist_suffix = f" ({dist_pct:+.1f}%)" if isinstance(dist_pct, (int, float)) else ""
                    price_lines.append({
                        "price": tr["stop_loss_abs"],
                        "color": "#ff6b7a",
                        "title": f"Stoploss #{tr['id']} ({tr['side'][0]}){dist_suffix}",
                        "kind": "stoploss",
                    })
                if tr.get("liquidation_price") and _sf(tr["liquidation_price"], 0.0) > 0.0:
                    price_lines.append({
                        "price": tr["liquidation_price"],
                        "color": "#c95b6b",
                        "title": f"Liq #{tr['id']}",
                        "kind": "liq",
                    })

            orders = tr.get("orders_chrono") or []
            if not orders and tr.get("open_timestamp"):
                orders = [{"kind": "ENTRY", "ts": tr["open_timestamp"], "price": tr["open_rate"]}]
            for o in orders:
                ots = _si(o.get("ts"), 0)
                if ots < t_min - 86400 or ots > t_max + 86400:
                    continue
                snap_t = min(times, key=lambda ct: abs(ct - ots))
                kind = str(o.get("kind") or "ENTRY")
                is_short = bool(tr.get("is_short", False))
                # Intuitive execution-side coloring: Green = BUY, Red = SELL
                # LONG:  ENTRY / SCALE_IN = BUY (green),  SCALE_OUT / EXIT = SELL (red)
                # SHORT: ENTRY / SCALE_IN = SELL (red),   SCALE_OUT / EXIT = BUY cover (green)
                is_entry_like = kind in ("ENTRY", "SCALE_IN")
                is_buy_fill = (not is_short) if is_entry_like else is_short
                fill_color = "#35e6c0" if is_buy_fill else "#e86f7c"
                fill_pos = "belowBar" if is_buy_fill else "aboveBar"

                if kind == "ENTRY":
                    markers.append({
                        "time": snap_t,
                        "position": fill_pos,
                        "shape": "arrowUp" if is_buy_fill else "arrowDown",
                        "color": fill_color,
                        "text": f"{'B' if is_buy_fill else 'S'} #{tr['id']}",
                        "kind": kind,
                    })
                elif kind == "SCALE_IN":
                    markers.append({
                        "time": snap_t,
                        "position": fill_pos,
                        "shape": "circle",
                        "color": fill_color,
                        "text": f"+IN #{tr['id']}",
                        "kind": kind,
                    })
                elif kind == "SCALE_OUT":
                    markers.append({
                        "time": snap_t,
                        "position": fill_pos,
                        "shape": "circle",
                        "color": fill_color,
                        "text": f"-OUT #{tr['id']}",
                        "kind": kind,
                    })
                elif kind == "EXIT":
                    markers.append({
                        "time": snap_t,
                        "position": fill_pos,
                        "shape": "arrowUp" if is_buy_fill else "arrowDown",
                        "color": fill_color,
                        "text": f"EXIT #{tr['id']}",
                        "kind": kind,
                    })
        markers.sort(key=lambda m: m["time"])

    return {
        "candles": candles,
        "volume": volume,
        "overlay_indicators": overlay_indicators,
        "pane_indicators": pane_indicators,
        "panes": panes,
        "hidden_empty_columns": hidden_empty,
        "markers": markers,
        "price_lines": price_lines,
    }
