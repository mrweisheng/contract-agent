# -*- coding: utf-8 -*-
"""转发有效期（2026-12-04）：在线合同只有管理员在小程序里转发过，才对客户可见，而且限时。

规则（她定稿，取代此前「持有合同编号即可读全文」）：
1. 管理员点「转发」→ 这里记一笔，从**第一次**转发起算 N 小时（工作台可配，默认 2）；
   窗口内再转发不延长，过期后再转发重新计时；
2. 窗口内：任何已登录用户都能读全文，谁读过记谁，进其「待簽署」列表；
3. 谁签了就绑谁（my_api.my_sign），签后其他人一律看不到；
4. 窗口内没人签 → 过期，谁都看不到（410，提示联系业务员重新转发）；
5. 撤销签署（routes.reset_contract_signature）会关窗并清打开记录，必须重新转发；
6. 管理员不受窗口限制（始终可读全部在线合同）。

微信转发没有回调、也不告知接收人：这里只知道「哪位管理员在何时转发了哪份合同」。
"""
import datetime

from fastapi import APIRouter, Depends, HTTPException

from . import store, sample_api, open_api
from .users_api import _current_user

router = APIRouter()

TTL_KEY = "forward_ttl_hours"
TTL_DEFAULT = 2.0
TTL_MIN, TTL_MAX = 0.01, 24 * 365      # 小时；下限留给测试，上限一年
EXPIRED_MSG = "合同链接已失效，请联系业务员重新转发"
FMT = "%Y-%m-%d %H:%M:%S"


def _now() -> datetime.datetime:
    return datetime.datetime.now()


def _dt(ts) -> datetime.datetime | None:
    try:
        return datetime.datetime.strptime(str(ts or "").strip()[:19], FMT)
    except ValueError:
        return None


def ttl_hours() -> float:
    """当前生效的转发有效期（小时）。没配过、配坏了或超出范围一律回默认值。"""
    try:
        v = float(store.setting_get(TTL_KEY, ""))
    except (TypeError, ValueError):
        return TTL_DEFAULT
    return v if TTL_MIN <= v <= TTL_MAX else TTL_DEFAULT


def set_ttl_hours(value) -> float:
    """工作台改有效期：必须是 TTL_MIN~TTL_MAX 之间的数字。"""
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise HTTPException(422, f"有效期须为 {TTL_MIN}~{TTL_MAX} 之间的数字（小时）")
    if not TTL_MIN <= v <= TTL_MAX:
        raise HTTPException(422, f"有效期须为 {TTL_MIN}~{TTL_MAX} 之间的数字（小时）")
    store.setting_set(TTL_KEY, f"{v:.4g}")
    return ttl_hours()


def settings() -> dict:
    return {"forward_ttl_hours": ttl_hours()}


def window_end(rec: dict) -> str:
    """窗口结束时间（本地时间字符串）；从未转发过为空串。有效期按当前设置实时算。"""
    start = _dt(rec.get("forwarded_at"))
    if not start:
        return ""
    return (start + datetime.timedelta(hours=ttl_hours())).strftime(FMT)


def window_open(rec: dict) -> bool:
    """窗口是否开着：已签的合同不走窗口；未签的只看「转发时间 + 有效期」。"""
    if rec.get("signed_path"):
        return False
    end = _dt(window_end(rec))
    return bool(end) and _now() < end


def forward_info(rec: dict) -> dict:
    return {
        "forwarded_at": rec.get("forwarded_at") or "",
        "forward_last_at": rec.get("forward_last_at") or "",
        "forward_last_by": rec.get("forward_last_by") or "",
        "forward_count": rec.get("forward_count") or 0,
        "window_end_at": window_end(rec),
        "window_open": window_open(rec),
    }


def record_forward(no: str, user: dict) -> dict:
    """管理员转发：开窗/计时。只能转发未签的在线合同；窗口内再转发不延长。"""
    if not sample_api.is_admin(user):
        raise HTTPException(403, "无管理员权限")
    rec = open_api._gen(no)                 # 不存在 / 未同步 / 可见范围外 → 404
    if rec.get("signed_path"):
        raise HTTPException(409, "合同已签署，无需转发")
    name = (user.get("nickname") or "").strip() or "管理员"
    return forward_info(store.forward_mark(no, name, restart=not window_open(rec)))


def record_open(no: str, uid: int) -> None:
    store.pending_open_mark(no, uid)


def pending_of(uid: int) -> list:
    """用户的「待簽署」：窗口内读过、仍未签、窗口还开着的在线合同。"""
    rows = store.pending_opens_of(uid)
    return [r for r in rows if window_open(r)]


def clear_on_sign(no: str) -> None:
    store.pending_opens_clear(no)


def clear_on_revoke(no: str) -> None:
    store.forward_window_clear(no)
    store.pending_opens_clear(no)


@router.post("/api/users/me/contracts/{no}/forward")
def forward_contract(no: str, user: dict = Depends(_current_user)):
    """管理员转发合同给客户（小程序点「转发」时调用）：开窗并计时，返回窗口信息。"""
    info = record_forward(no, user)
    return {"ok": True, "no": no, "ttl_hours": ttl_hours(), **info}
