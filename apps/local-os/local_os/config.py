"""Runtime configuration loaded from environment variables."""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
APP_ROOT = PACKAGE_DIR.parent
DEFAULT_DB_PATH = APP_ROOT / "data" / "personal_os.sqlite3"
DEFAULT_WEB_DIR = APP_ROOT / "web"


@dataclass(frozen=True)
class Config:
    """Immutable configuration for the local Personal AI OS server."""

    host: str
    port: int
    db_path: Path
    web_dir: Path
    app_password: str
    session_ttl_seconds: int = 86_400
    login_window_seconds: int = 300
    login_max_attempts: int = 5
    max_body_bytes: int = 32_768
    task_lease_seconds: int = 60
    max_task_attempts: int = 3
    approval_ttl_seconds: int = 3_600

    @classmethod
    def from_env(cls, environ: dict[str, str] | None = None) -> "Config":
        """Build configuration from environment variables without mutating global state."""
        env = os.environ if environ is None else environ
        raw_db = env.get("LOCAL_OS_DB_PATH", "").strip()
        db_path = Path(raw_db) if raw_db else DEFAULT_DB_PATH
        if not db_path.is_absolute():
            db_path = APP_ROOT / db_path

        port_raw = env.get("LOCAL_OS_PORT", "8765").strip()
        port = int(port_raw) if port_raw else 8765
        host = env.get("LOCAL_OS_HOST", "127.0.0.1").strip() or "127.0.0.1"
        app_password = env.get("LOCAL_APP_PASSWORD", "")

        return cls(
            host=host,
            port=port,
            db_path=db_path,
            web_dir=DEFAULT_WEB_DIR,
            app_password=app_password,
        )
