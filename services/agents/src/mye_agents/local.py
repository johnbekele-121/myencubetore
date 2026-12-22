"""`python -m mye_agents.local`: run the agents server on 127.0.0.1 (the bind host is not configurable)."""

from __future__ import annotations

import sys

HOST = "127.0.0.1"
DEFAULT_PORT = 4600


def main() -> int:
    import uvicorn

    from .server import ServerSettings, create_app

    try:
        settings = ServerSettings.from_env()
    except ValueError as e:
        print(f"mye-agents: {e}", file=sys.stderr)
        return 2
    port = settings.port
    uvicorn.run(create_app(settings=settings), host=HOST, port=port, log_level="warning",
                reload=False, lifespan="on")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
