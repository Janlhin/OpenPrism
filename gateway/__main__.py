"""启动入口：python -m gateway（或 python gateway）。"""

from __future__ import annotations

import errno
import sys

from .app import GatewayApp
from .config import GatewayConfig


def main() -> int:
    try:
        config = GatewayConfig.from_env()
        app = GatewayApp(config)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[gateway] startup failed: {exc!r}\n")
        return 1
    try:
        server = app.make_server()
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            sys.stderr.write(
                f"[gateway] startup failed: {config.host}:{config.port} already in use; "
                "stop the other gateway instance or set OP_PORT\n"
            )
        else:
            sys.stderr.write(f"[gateway] startup failed: {exc!r}\n")
        return 1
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
