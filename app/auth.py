"""Session-cookie & optional Basic authentication with brute-force rate limiting."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from collections import defaultdict, deque
from typing import Deque, Dict, Optional, Tuple

from fastapi import HTTPException, Request, status

SESSION_COOKIE_NAME = "fleet_ui_session"
MAX_LOGIN_ATTEMPTS = 8
LOGIN_WINDOW_SEC = 300.0


class SessionAuthManager:
    """Stateless HMAC-SHA256 signed session cookies with per-IP sliding-window rate limiting."""

    def __init__(
        self,
        username: Optional[str] = None,
        password: Optional[str] = None,
        *,
        session_secret: Optional[str] = None,
        ttl_hours: Optional[int] = None,
    ) -> None:
        self._username_override = username
        self._password_override = password
        self._secret_override = session_secret
        self._ttl_hours_override = ttl_hours
        self._ephemeral_secret = secrets.token_bytes(32)
        self._failed_attempts: Dict[str, Deque[float]] = defaultdict(deque)

    def credentials(self) -> Tuple[str, str]:
        user = self._username_override if self._username_override is not None else os.environ.get("UI_AUTH_USER", "")
        pwd = self._password_override if self._password_override is not None else os.environ.get("UI_AUTH_PASS", "")
        return (user.strip(), pwd.strip())

    def is_enabled(self) -> bool:
        user, pwd = self.credentials()
        return bool(user and pwd)

    def _signing_key(self) -> bytes:
        user, pwd = self.credentials()
        raw_secret = (
            self._secret_override
            if self._secret_override is not None
            else os.environ.get("UI_SESSION_SECRET", "")
        )
        env_secret = raw_secret.strip().encode("utf-8")
        base = env_secret if env_secret else self._ephemeral_secret
        # Bind key to current credential digest so changing UI_AUTH_PASS invalidates old cookies
        cred_tag = hashlib.sha256(f"{user}:{pwd}".encode("utf-8")).digest()
        return hashlib.sha256(base + cred_tag).digest()

    def session_ttl_seconds(self) -> int:
        if self._ttl_hours_override is not None:
            hours = max(1, min(720, int(self._ttl_hours_override)))
            return hours * 3600
        raw = os.environ.get("UI_SESSION_TTL_HOURS", "24").strip()
        try:
            hours = max(1, min(720, int(raw)))
        except ValueError:
            hours = 24
        return hours * 3600

    @staticmethod
    def is_https_request(request: Request) -> bool:
        xfp = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        if xfp == "https":
            return True
        return request.url.scheme == "https"

    def should_set_secure_cookie(self, request: Request) -> bool:
        mode = os.environ.get("UI_COOKIE_SECURE", "auto").strip().lower()
        if mode in ("1", "true", "yes"):
            return True
        if mode in ("0", "false", "no"):
            return False
        return self.is_https_request(request)

    @staticmethod
    def client_ip(request: Request) -> str:
        xff = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if xff:
            return xff
        return request.client.host if request.client else "unknown"

    def _prune_attempts(self, ip: str, now: float) -> Deque[float]:
        dq = self._failed_attempts[ip]
        cutoff = now - LOGIN_WINDOW_SEC
        while dq and dq[0] < cutoff:
            dq.popleft()
        return dq

    def check_rate_limit(self, ip: str) -> Optional[int]:
        now = time.monotonic()
        dq = self._prune_attempts(ip, now)
        if len(dq) >= MAX_LOGIN_ATTEMPTS:
            retry_after = max(1, int(LOGIN_WINDOW_SEC - (now - dq[0])))
            return retry_after
        return None

    def record_failure(self, ip: str) -> None:
        now = time.monotonic()
        dq = self._prune_attempts(ip, now)
        dq.append(now)
        if len(self._failed_attempts) > 1024:
            self._failed_attempts.clear()

    def clear_failures(self, ip: str) -> None:
        self._failed_attempts.pop(ip, None)

    def verify_password(self, username: str, password: str) -> bool:
        exp_u, exp_p = self.credentials()
        if not exp_u or not exp_p:
            return False
        ok_u = hmac.compare_digest(username.encode("utf-8"), exp_u.encode("utf-8"))
        ok_p = hmac.compare_digest(password.encode("utf-8"), exp_p.encode("utf-8"))
        return ok_u and ok_p

    def create_token(self, username: str) -> str:
        payload = {
            "sub": username,
            "iat": int(time.time()),
            "exp": int(time.time()) + self.session_ttl_seconds(),
        }
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
        sig = hmac.new(self._signing_key(), b64.encode("ascii"), hashlib.sha256).hexdigest()
        return f"{b64}.{sig}"

    def verify_token(self, token: str) -> Optional[str]:
        if not token or "." not in token:
            return None
        b64, sig = token.rsplit(".", 1)
        expected = hmac.new(self._signing_key(), b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        try:
            pad = "=" * (-len(b64) % 4)
            data = json.loads(base64.urlsafe_b64decode(b64 + pad).decode("utf-8"))
            if int(data.get("exp", 0)) < int(time.time()):
                return None
            sub = str(data.get("sub") or "")
            exp_u, _ = self.credentials()
            if not sub or not hmac.compare_digest(sub, exp_u):
                return None
            return sub
        except Exception:
            return None

    def _verify_basic_header(self, request: Request) -> Optional[str]:
        auth = request.headers.get("authorization", "")
        if not auth.lower().startswith("basic "):
            return None
        try:
            decoded = base64.b64decode(auth[6:].strip()).decode("utf-8")
            u, p = decoded.split(":", 1)
            return u if self.verify_password(u, p) else None
        except Exception:
            return None

    def get_authenticated_user(self, request: Request) -> Optional[str]:
        if not self.is_enabled():
            return None
        cookie_tok = request.cookies.get(SESSION_COOKIE_NAME, "")
        user = self.verify_token(cookie_tok)
        if user:
            return user
        return self._verify_basic_header(request)

    def require_api_auth(self, request: Request) -> None:
        if not self.is_enabled():
            return
        if self.get_authenticated_user(request) is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required",
            )
