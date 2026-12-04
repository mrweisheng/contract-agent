# -*- coding: utf-8 -*-
"""小程序「我的合同」：按登录用户隔离的查询与签署（签字即绑定）。

与对外接口的分工：
- `/api/open/*`（X-API-Key，仅第三方系统）＝按合同编号只读查询；2026-12-04 起小程序不再使用；
- `/api/users/me/contracts*`（Bearer token）＝登录用户视角：普通用户只认本人合同
  + 一份独立示例合同 + 转发有效期内读过的待签合同；管理员可读全部在线合同。

绑定规则（2026-11-23 定稿）：
1. 合同生成时无主（signed_user_id 为空）；
2. 客户回传手写签名成功的那一刻自动绑定该登录用户，并落 bound_at——没有二次确认步骤；
3. 绑定之后：本人可见、管理员可见，其他登录用户一律 404；
4. 未授权手机号（users.phone 为空）不允许签署；
5. 一个用户可以绑定多份合同；同一份只能绑一次（条件更新，并发不会互相覆盖）；
6. 示例合同（2026-11-23 追加）：每个普通用户一份，生成时即归属本人、可签，
   编号 9 开头且 is_sample=1，不进工作台/对外接口，也不与其他人共享签署状态。

未签合同（2026-12-04，规则见 forward_api）：只有管理员转发过且在有效期内，登录用户才能读；
读过的进其「待簽署」列表；签署同样要求窗口开着。
"""
from fastapi import APIRouter, Depends, HTTPException

from . import materials_api, sample_api, store, open_api, forward_api
from .users_api import _current_user

router = APIRouter()


def _mine(no: str, user: dict, allow_admin: bool = False, record: bool = False) -> dict:
    """取一份可见合同：示例单只归本人；正式单归本人；管理员可读全量（只读）；
    未签的正式单在转发有效期内任何登录用户可读（record=True 时记下是谁读的）。

    读不到分两种：已签但不是本人 → 404（不暴露存在）；未签但窗口没开 → 410（提示重新转发）。
    """
    rec = open_api._gen(no, allow_sample=True)
    if rec.get("is_sample"):
        if rec.get("signed_user_id") != user["id"]:
            raise HTTPException(404, "合同不存在")
        return rec
    if allow_admin and sample_api.is_admin(user):
        return rec
    if rec.get("signed_user_id") == user["id"]:
        return rec
    if rec.get("signed_path"):
        raise HTTPException(404, "合同不存在")
    if forward_api.window_open(rec):
        if record:
            forward_api.record_open(no, user["id"])
        return rec
    raise HTTPException(410, forward_api.EXPIRED_MSG)


def _label(type_key: str) -> str:
    from engine.types_config import get_type
    try:
        return get_type(type_key).get("label") or type_key
    except Exception:
        return type_key


@router.get("/api/users/me/contracts")
def my_contracts(user: dict = Depends(_current_user), limit: int = 100,
                 client: str = "", type: str = ""):
    """我的合同：普通用户＝本人已签合同 + 示例合同 + 待签（转发有效期内读过的）；
    管理员＝可见范围内全部在线合同（client / type 为可选的服务端筛选，命中数超过
    单次返回上限时小程序管理台改走这两个参数）。

    示例合同（2026-11-23）：每个普通用户首次查询时自动生成一份卖车示例（客户名
    「测试用户」、编号 9 开头），归属本人、可查看可签署；与他人互不影响，也不进
    工作台/对外列表（is_sample=1 过滤）。管理员看可见起始日之后的全部正式合同。
    """
    limit = max(1, min(int(limit), 200))
    is_admin = sample_api.is_admin(user)
    if is_admin:
        # 管理员只看「已同步给管理员」的在线合同（2026-11-28）；未同步＝线下合同不进小程序
        total, rows = store.contracts_query(date_from=open_api.VISIBLE_FROM, limit=limit,
                                            client=(client or "").strip(),
                                            type_key=(type or "").strip(), only_synced=True)
    else:
        try:
            sample_api.ensure_sample(user["id"])
        except Exception as ex:   # 示例生成失败不拖垮列表；模板/磁盘问题留日志
            print("[sample] 示例合同生成失败:", ex)
        total, rows = store.contracts_by_user(user["id"], limit)
        pending = forward_api.pending_of(user["id"])
        total += len(pending)
        rows = list(rows) + pending
    doc_stats = materials_api.doc_status_bulk([r["no"] for r in rows])
    doc_progress = materials_api.doc_progress_bulk([r["no"] for r in rows])
    doc_rejected = materials_api.doc_rejected_bulk([r["no"] for r in rows])
    from .routes import _contract_key_facts
    items = []
    for r in rows:
        signed = bool(r.get("signed_path"))
        it = {
            "no": r["no"],
            "type": r["type"], "type_label": _label(r["type"]),
            "client": r["client"] or "",
            "currency": r["currency"] or "",
            "filename": r["filename"] or "",
            "created_at": r["created_at"] or "",
            # 合同总额（form.json 存档取值，工作台同款）：列表卡金额展示用
            "amount": store.contract_amount(r),
            # 业务关键标识（车牌/车型/口岸）：列表卡 chips 展示
            "key_facts": _contract_key_facts(r["type"], store.contract_brief(r)),
            # 必填资料齐备进度（列表卡进度点）：done=已满足必填数，total=必填总数
            "doc_total": (doc_progress.get(r["no"]) or {}).get("total", 0),
            "doc_done": (doc_progress.get(r["no"]) or {}).get("done", 0),
            # 被退回的资料项数（口径同 doc_status=correction）：列表卡「N 項需補正」用
            "doc_rejected": doc_rejected.get(r["no"], 0),
            # 前端判「签没签」直接看 signed（signed_at 仅供展示时间）
            "signed": signed,
            "signed_at": r.get("signed_at") or "",
            "bound_at": r.get("bound_at") or "",
            # 待签＝转发有效期内读过、还没签的正式合同（只出现在普通用户的列表里）
            "pending": (not signed) and bool(r.get("_opened_at")),
            # 办理资料状态（none/draft/reviewing/correction/done），小程序列表/详情的状态条用
            "doc_status": doc_stats.get(r["no"], "none"),
        }
        if is_admin:
            # 转发信息（管理台卡片：转发次数 / 最近转发 / 有效期）
            it.update(forward_api.forward_info(r))
        items.append(it)
    return {"total": total, "items": items, "forward_ttl_hours": forward_api.ttl_hours()}


@router.get("/api/users/me/contracts/{no}")
def my_contract_detail(no: str, user: dict = Depends(_current_user)):
    """本人合同详情：blocks 渲染数据 + 结构化表单，字段同对外接口的详情。
    未签合同在转发有效期内可读，读过的人记入其「待簽署」列表。"""
    _mine(no, user, allow_admin=True, record=True)
    return open_api._contract_detail(no, allow_sample=True)


@router.get("/api/users/me/contracts/{no}/file")
def my_contract_file(no: str, user: dict = Depends(_current_user)):
    """下载本人合同的已签版 docx（未签的在转发有效期内可下原版）。"""
    _mine(no, user, allow_admin=True, record=True)
    return open_api._contract_file(no, allow_sample=True)


@router.get("/api/users/me/contracts/{no}/signature")
def my_signature_image(no: str, user: dict = Depends(_current_user)):
    """本人合同的客户手写签名图（透明 PNG），用于已签页叠加显示。"""
    _mine(no, user, allow_admin=True)
    return open_api._contract_signature_image(no, allow_sample=True)


@router.post("/api/users/me/contracts/{no}/signature")
def my_sign(no: str, body: dict, user: dict = Depends(_current_user)):
    """提交手写签名：合成进合同 → 存已签版 → 自动绑定到当前登录用户。

    校验顺序：先绑手机号（未授权不允许签）→ 合同可见且未签 → 正式单在转发有效期内
    → 合成签名 → 条件绑定。示例合同已预先归属本人（不再改绑）；正式单仍遵循「签字即认领」。
    """
    if not str(user.get("phone") or "").strip():
        raise HTTPException(403, "请先授权手机号再签署")
    rec = open_api._gen(no, allow_sample=True)      # 存在/已生成/在可见范围内
    if rec.get("is_sample"):
        if rec.get("signed_user_id") != user["id"]:
            raise HTTPException(404, "合同不存在")
    elif rec.get("signed_user_id") not in (None, "", user["id"]):
        raise HTTPException(409, "该合同已被签署")
    if rec.get("signed_path"):
        raise HTTPException(409, "该合同已签署")
    # 正式单必须在转发有效期内才能签；示例合同不受限
    if not rec.get("is_sample") and not forward_api.window_open(rec):
        raise HTTPException(410, forward_api.EXPIRED_MSG)
    res = open_api._contract_signature(no, body, allow_sample=True)   # 合成签名 + 落 -签名.png + set_signed
    if not store.bind_signed_user(no, user["id"]):
        # 正式单并发抢签：另一位用户抢先绑定。签名已落盘，但归属不写，交管理员处理；
        # 示例单事先已归属本人，bind 返回 False 属正常（跳过即可）
        if open_api._gen(no, allow_sample=True).get("signed_user_id") != user["id"]:
            raise HTTPException(409, "该合同已被签署")
    forward_api.clear_on_sign(no)   # 已签：读过的记录清掉，不再进任何人的待签列表
    return {**res, "bound": True, "signed_user_id": user["id"]}
