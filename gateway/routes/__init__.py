"""缝 A 扩展路由包（与 app.py 基础路由无重叠，dispatch 未命中返回 None）。"""

from .handlers import Deps, Download, RouteError
from .registry import ROUTES, dispatch, match_route, route_names

__all__ = ["Deps", "Download", "ROUTES", "RouteError", "dispatch", "match_route", "route_names"]
