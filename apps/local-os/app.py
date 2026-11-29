"""CLI entrypoint for ANIKET PERSONAL AI OS Local Python + SQLite server."""

from __future__ import annotations

import sys

from local_os.config import Config
from local_os.server import create_runtime


def main() -> int:
    """Start the local server bound to localhost only."""
    config = Config.from_env()
    if not config.app_password:
        print(
            "WARNING: LOCAL_APP_PASSWORD is not set. Login will return 503 until configured.",
            file=sys.stderr,
        )
    runtime = create_runtime(config)
    host, port = runtime.address
    print(f"ANIKET PERSONAL AI OS (Local Python) listening at http://{host}:{port}")
    print("Press Ctrl+C to stop.")
    try:
        runtime.http_server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        runtime.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
