"""启动入口：python -m gateway（或 python gateway）。"""

from __future__ import annotations

import sys

from .app import GatewayApp
from .config import GatewayConfig


def main() -> int:
    try:
        config = GatewayConfig.from_env()
        app = GatewayApp(config)
        server = app.make_server()
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[gateway] startup failed: {exc!r}\n")
        return 1
    sys.stdout.write(
        f"[gateway] listening http://{config.host}:{config.port} "
        f"data={config.data_dir} rtc={config.rtc_http_url}\n"
    )
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
