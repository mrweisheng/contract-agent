# -*- coding: utf-8 -*-
"""办理资料（2026-11-28）：签署后按业务类型清单上传照片 / 填写信息，公司逐项核验。

分工：
- 用户端 `/api/users/me/contracts/{no}/materials*`（Bearer）：只能操作「签署即绑定」
  归属本人的合同；照片/信息先存草稿，确认提交后进入公司核验。
- 工作台 `/api/contracts/{no}/materials*`（内部接口，沿用部署层访问控制）：
  逐项通过/退回（退回必填原因），并为现场纸质客户代录上传（uploaded_by=staff 留痕）。
- 在线合同同步 `/api/contracts/{no}/sync-to-admin`：unsynced → synced，幂等。

数据模型（store.doc_items）：每合同 × 每资料项一行，首次查询时按 DOC_TEMPLATES
固化快照，后续模板调整不影响已生成合同；files 是 JSON 数组（一项可多张）；
conditional=1 的按需条目（两地牌司机信息可后补）不计入「资料齐全」判定。

状态机：
- 资料项：missing → uploaded（草稿）→ pending（已提交，待核验）→ approved / rejected
  （rejected 重传后回 pending；approved 终态锁定）；
- 合同级 doc_status（派生，不落库）：none / draft / reviewing / correction / done。
"""
import io
import json
import os
import time

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from PIL import Image

from . import open_api, sample_api, store
from .users_api import _current_user

router = APIRouter()

DOC_MAX_BYTES = 10 * 1024 * 1024   # 原图上限（重编码 JPEG 后远小于此）
DOC_MAX_EDGE = 2000                # 重编码长边上限
DOC_JPEG_QUALITY = 85


def _doc_dir(no: str) -> str:
    return os.path.join(store.DATA_DIR, "uploads", "docs", no)


def clear_uploads_dir(no: str) -> int:
    """刪除該合同全部資料照片（清理測試痕跡用），返回刪除的文件數。"""
    d = _doc_dir(no)
    if not os.path.isdir(d):
        return 0
    n = 0
    for f in os.listdir(d):
        try:
            os.remove(os.path.join(d, f))
            n += 1
        except OSError:
            pass
    try:
        os.rmdir(d)
    except OSError:
        pass
    return n


# ---------- 资料清单模板（按业务类型；文案面向香港客户，直接以繁体下发） ----------
# 依据公司对外物料核实（2026-11-28）：
# - 卖车（购买车辆）：4 必填 + 公司 BR/CR 按需；代买保险走单独协议，不在资料清单内；
# - 两地牌系（粤Z新办 / 高新过户 / 纳税过户）：只有「车辆牌簿照片」必填（合同级），
#   司机/副司机条目全部按需——办牌时可能暂不提供司机信息，确定后随时补传；
# - 高才移民（办理身份初期）：5 项；「大陆驾照或地址证明」合并为一项（二选一）；
# - 收车（car_buy）：清单待公司提供，暂不下发（configured=False）。

def _driver_items(role: str) -> list:
    """两地牌单个司机位的资料项（主/副司机同清单，条目按需、可后补）。"""
    cond = "司機信息確定後補"
    items = [
        {"item_key": "phones", "name": "香港號碼＋內地手機號", "kind": "info",
         "requirement": "用於電子認證及通行聯絡", "conditional": True, "condition_note": cond},
        {"item_key": "hk_id", "name": "香港身份證（正反面）", "min_photos": 2,
         "requirement": "正反面各一張，四角完整可見", "conditional": True, "condition_note": cond},
        {"item_key": "permit", "name": "通行證／回鄉證（正反面）", "min_photos": 2,
         "requirement": "正反面各一張", "conditional": True, "condition_note": cond},
        {"item_key": "cn_license", "name": "內地駕駛證（正頁＋副頁）", "min_photos": 2,
         "requirement": "正頁＋副頁各一張，共 2 張", "conditional": True, "condition_note": cond},
        {"item_key": "hk_license", "name": "香港駕駛證（正反面）", "min_photos": 2,
         "requirement": "正反面各一張，證件在有效期內", "conditional": True, "condition_note": cond},
        {"item_key": "addr_proof", "name": "住址證明（3 個月內）", "min_photos": 1,
         "requirement": "水電費／銀行／電話費賬單，須帶姓名與住址", "conditional": True, "condition_note": cond},
        {"item_key": "held_id", "name": "手持身份證照片", "min_photos": 1,
         "requirement": "手臂完整露出，證件信息清晰可見", "guide": "可參考公司示範樣例拍攝",
         "conditional": True, "condition_note": cond},
    ]
    for it in items:
        it["person_role"] = role
    return items


_NEW_PORT_NOTES = [
    "主司機與副司機資料按需提供：辦牌時暫未確定司機的，可稍後補充，不影響其他資料提交。",
    "非永久性居民另附五證：內地身份證、香港身份證、通行證、內地駕駛證、香港駕駛證（均正反面）。",
]

CAR_ITEMS = [
    {"item_key": "hk_id", "name": "香港身份證（正反面）", "min_photos": 2,
     "requirement": "正反面各一張，四角完整可見"},
    {"item_key": "hk_license", "name": "香港駕駛證（正反面）", "min_photos": 2,
     "requirement": "正反面各一張，證件在有效期內"},
    {"item_key": "addr_proof", "name": "住址證明（3 個月內）", "min_photos": 1,
     "requirement": "水電費／銀行／電話費賬單，須帶姓名與住址"},
    {"item_key": "hk_contact", "name": "香港電話號碼及郵箱", "kind": "info",
     "requirement": "用於電子認證及開合同，如：+852 6123 4567 ／ abc@mail.com"},
    {"item_key": "company_br", "name": "公司 BR／CR", "min_photos": 1,
     "requirement": "商業登記證／公司註冊證明書", "conditional": True, "condition_note": "車輛掛公司名時提供"},
]

NEW_PORT_ITEMS = (
    [{"item_key": "veh_reg", "name": "車輛牌簿照片", "min_photos": 1,
      "requirement": "牌簿全頁清晰可見", "person_role": "contract"}]
    + _driver_items("main_driver") + _driver_items("sub_driver")
)

IMMIGRATION_ITEMS = [
    {"item_key": "cn_id", "name": "內地身份證（正反面）", "min_photos": 2,
     "requirement": "正反面各一張，四角完整"},
    {"item_key": "held_id", "name": "手持身份證正面照片", "min_photos": 1,
     "requirement": "手臂完整露出，證件信息清晰可見"},
    {"item_key": "no_criminal", "name": "無犯罪證明", "min_photos": 1,
     "requirement": "在「粵省事」小程式搜「無犯罪記錄證明」申請後上傳"},
    {"item_key": "cn_phone", "name": "大陸手機號", "kind": "info",
     "requirement": "本人實名的三大運營商主卡號碼"},
    {"item_key": "lic_or_addr", "name": "大陸駕駛證 或 地址證明", "min_photos": 1,
     "requirement": "駕駛證正反面；或帶本人姓名住址的近 3 個月賬單，二選一"},
]

DOC_TEMPLATES = {
    "car": {"notes": ["內地身份證客戶需用公司上牌：另請準備公司 BR／CR、電子聯繫方法、"
                      "駕駛人的香港駕駛證（正反面）。"],
            "items": CAR_ITEMS},
    "new_port": {"notes": _NEW_PORT_NOTES, "items": NEW_PORT_ITEMS},
    "transfer_gx": {"notes": _NEW_PORT_NOTES, "items": NEW_PORT_ITEMS},
    "transfer_ns": {"notes": _NEW_PORT_NOTES, "items": NEW_PORT_ITEMS},
    "immigration": {"notes": [], "items": IMMIGRATION_ITEMS},
    # car_buy：清单待公司提供后配置；未配置的业务前端显示「暂无需要上传的资料」
}


# ---------- 状态推导 ----------

def _derive_doc_status(items: list, submitted: bool) -> str:
    """合同级资料状态：由资料项推导，不落库。"""
    if not items:
        return "none"
    req = [i for i in items if i.get("required") and not i.get("conditional")]
    if not submitted:
        touched = any(i.get("status") != "missing" or (i.get("value") or "").strip()
                      for i in items)
        return "draft" if touched else "none"
    sts = [i.get("status") for i in req]
    if any(s == "rejected" for s in sts):
        return "correction"
    if req and all(s == "approved" for s in sts):
        return "done"
    return "reviewing"


def doc_progress_bulk(nos: list) -> dict:
    """必填（非按需）资料项的齐备进度：{no: {"done": x, "total": y}}。
    供小程序列表卡的资料进度点（done=已满足的必填数，口径与提交校验一致）。"""
    nos = [n for n in dict.fromkeys(nos or []) if n]
    if not nos:
        return {}
    marks = ",".join("?" * len(nos))
    with store._conn() as c:
        rows = c.execute(
            f"SELECT gen_no,kind,required,conditional,min_photos,files,value "
            f"FROM doc_items WHERE gen_no IN ({marks})", nos).fetchall()
    grouped: dict = {}
    for r in rows:
        grouped.setdefault(r["gen_no"], []).append(dict(r))
    out = {}
    for no in nos:
        req = [i for i in grouped.get(no, [])
               if i.get("required") and not i.get("conditional")]
        done = 0
        for i in req:
            if i.get("kind") == "info":
                if (i.get("value") or "").strip():
                    done += 1
            elif len(json.loads(i.get("files") or "[]")) >= int(i.get("min_photos") or 1):
                done += 1
        out[no] = {"done": done, "total": len(req)}
    return out


def doc_status_bulk(nos: list) -> dict:
    """批量推导合同资料状态：供合同列表/详情接口附带 doc_status，避免 N+1 查询。"""
    nos = [n for n in dict.fromkeys(nos or []) if n]
    if not nos:
        return {}
    marks = ",".join("?" * len(nos))
    with store._conn() as c:
        submitted = {r["no"]: bool(r["doc_submitted_at"]) for r in c.execute(
            f"SELECT no,doc_submitted_at FROM gens WHERE no IN ({marks})", nos)}
        rows = c.execute(
            f"SELECT gen_no,status,required,conditional,value FROM doc_items "
            f"WHERE gen_no IN ({marks})", nos).fetchall()
    grouped: dict = {}
    for r in rows:
        grouped.setdefault(r["gen_no"], []).append(dict(r))
    out = {}
    for no in nos:
        items = grouped.get(no, [])
        if not items:
            out[no] = "none"
            continue
        out[no] = _derive_doc_status(items, submitted.get(no, False))
    return out


def doc_rejected_bulk(nos: list) -> dict:
    """被退回的资料项数：{no: n}。

    口径与 _derive_doc_status 判定 correction 完全一致——只数「必填且非按需」项里
    status='rejected' 的条数，因此 doc_status='correction' 时必有 n>=1，两处不会打架。
    供小程序列表卡显示「N 項需補正」（2026-12-04）；不返回退回原因，手机屏放不下且
    用户看到原因也无法在列表上处理，原因留给资料页。
    """
    nos = [n for n in dict.fromkeys(nos or []) if n]
    if not nos:
        return {}
    marks = ",".join("?" * len(nos))
    with store._conn() as c:
        rows = c.execute(
            f"SELECT gen_no,status,required,conditional FROM doc_items "
            f"WHERE gen_no IN ({marks})", nos).fetchall()
    out = {no: 0 for no in nos}
    for r in rows:
        if r["status"] == "rejected" and r["required"] and not r["conditional"]:
            out[r["gen_no"]] = out.get(r["gen_no"], 0) + 1
    return out


def _required_unsatisfied(items: list) -> list:
    """未满足的必填（非按需）条目名——提交前的校验口径。"""
    out = []
    for it in items:
        if not it.get("required") or it.get("conditional"):
            continue
        if it.get("kind") == "info":
            if not (it.get("value") or "").strip():
                out.append(it["name"])
        elif len(json.loads(it.get("files") or "[]")) < int(it.get("min_photos") or 1):
            out.append(it["name"])
    return out


# ---------- 读写辅助 ----------

def _items_of(no: str) -> list:
    with store._conn() as c:
        rows = c.execute(
            "SELECT * FROM doc_items WHERE gen_no=? ORDER BY sort, id", (no,)).fetchall()
        return [dict(r) for r in rows]


def _ensure_items(no: str, rec: dict):
    """首次查询按模板固化快照；返回 (items, configured)。模板未配置 → ([], False)。"""
    rows = _items_of(no)
    if rows:
        return rows, True
    tpl = DOC_TEMPLATES.get(rec.get("type") or "")
    if not tpl:
        return [], False
    with store._lock, store._conn() as c:
        rows = c.execute("SELECT id FROM doc_items WHERE gen_no=?", (no,)).fetchall()
        if not rows:   # 并发下只有第一方写入
            for i, t in enumerate(tpl["items"]):
                c.execute(
                    "INSERT INTO doc_items(gen_no,item_key,name,kind,requirement,guide,min_photos,"
                    "required,conditional,condition_note,person_role,sort) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (no, t["item_key"], t["name"], t.get("kind", "photo"),
                     t.get("requirement", ""), t.get("guide", ""), int(t.get("min_photos", 1)),
                     1 if t.get("required", True) else 0, 1 if t.get("conditional") else 0,
                     t.get("condition_note", ""), t.get("person_role", "customer"), i))
    return _items_of(no), True


def _item_public(it: dict) -> dict:
    return {
        "id": it["id"], "item_key": it["item_key"], "name": it["name"],
        "kind": it["kind"] or "photo",
        "requirement": it.get("requirement") or "",
        "guide": it.get("guide") or "",
        "min_photos": int(it.get("min_photos") or 1),
        "required": bool(it.get("required")),
        "conditional": bool(it.get("conditional")),
        "condition_note": it.get("condition_note") or "",
        "person_role": it.get("person_role") or "customer",
        "status": it.get("status") or "missing",
        "files": json.loads(it.get("files") or "[]"),
        "file_marks": _marks_load(it),   # 圖級退回標記（2026-12-03）：與 files 逐位對齊
        "value": it.get("value") or "",
        "reject_reason": it.get("reject_reason") or "",
        "uploaded_by": it.get("uploaded_by") or "",
        "uploaded_at": it.get("uploaded_at") or "",
    }


def _payload(no: str, rec: dict, items: list, configured: bool) -> dict:
    return {
        "ok": True,
        "no": no,
        "configured": configured,
        "doc_status": _derive_doc_status(items, bool(rec.get("doc_submitted_at"))) if configured else "none",
        "doc_submitted_at": rec.get("doc_submitted_at") or "",
        "notes": (DOC_TEMPLATES.get(rec.get("type") or "") or {}).get("notes", []) if configured else [],
        "items": [_item_public(i) for i in items] if configured else [],
    }


def _get_item_or_404(no: str, item_id: int) -> dict:
    with store._conn() as c:
        row = c.execute("SELECT * FROM doc_items WHERE id=? AND gen_no=?",
                        (item_id, no)).fetchone()
    if not row:
        raise HTTPException(404, "资料项不存在")
    return dict(row)


def _save_item(it: dict) -> dict:
    with store._lock, store._conn() as c:
        c.execute(
            "UPDATE doc_items SET status=?,files=?,value=?,reject_reason=?,uploaded_by=?,"
            "uploaded_at=?,reviewed_at=?,file_marks=? WHERE id=?",
            (it["status"], it["files"], it["value"], it["reject_reason"],
             it["uploaded_by"], it["uploaded_at"], it["reviewed_at"],
             it.get("file_marks") or "[]", it["id"]))
    return _get_item_or_404(it["gen_no"], it["id"])


# ---------- 圖級退回標記（2026-12-03，與 files 逐位對齊） ----------

def _marks_load(it: dict) -> list:
    """file_marks → 與 files 等長的數組（缺位補 null）；舊數據/髒數據安全歸零。"""
    try:
        marks = json.loads(it.get("file_marks") or "[]")
    except Exception:
        marks = []
    if not isinstance(marks, list):
        marks = []
    files = json.loads(it.get("files") or "[]")
    if len(marks) < len(files):
        marks += [None] * (len(files) - len(marks))
    return marks[:len(files)]


def _marks_save(it: dict, marks: list):
    """全部無標記時歸一為空數組，避免數組無限增長。"""
    it["file_marks"] = json.dumps(marks if any(marks) else [], ensure_ascii=False)


def _marked_reasons(marks: list) -> list:
    return [m.get("reason", "") for m in marks if isinstance(m, dict) and m.get("status") == "rejected"]


def _apply_marks_state(it: dict) -> dict:
    """按剩餘標記回寫項狀態：仍有需重拍標記 → rejected（原因=各標記原文拼接）；
    全清 → 走原有草稿/核驗口徑（已提交合同回 pending，草稿期 uploaded）。"""
    marks = _marks_load(it)
    reasons = _marked_reasons(marks)
    if reasons:
        it["status"] = "rejected"
        it["reject_reason"] = "；".join(dict.fromkeys(reasons))[:200]
    else:
        _marks_save(it, marks)
        submitted = bool((store.get_gen(it["gen_no"]) or {}).get("doc_submitted_at"))
        if it["status"] == "rejected":
            it["status"] = "pending" if submitted else "uploaded"
        it["reject_reason"] = ""
    return it


def _process_image(raw: bytes) -> bytes:
    """校验并重编码为 JPEG（长边 ≤2000）：洗掉 EXIF 与非法内容，统一存储格式。"""
    if len(raw) > DOC_MAX_BYTES:
        raise HTTPException(413, "照片不能超过 10MB")
    try:
        img = Image.open(io.BytesIO(raw))
        img.load()
    except Exception:
        raise HTTPException(422, "不支持的图片格式")
    if img.mode != "RGB":
        img = img.convert("RGB")
    w, h = img.size
    scale = DOC_MAX_EDGE / float(max(w, h, 1))
    if scale < 1:
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=DOC_JPEG_QUALITY)
    return out.getvalue()


def _store_upload(it: dict, raw: bytes, by: str, replace_idx: int = -1) -> dict:
    """处理并落盘一张照片；replace_idx>=0 时原位替换被标记的那张（圖級退回的
    「一键替换」语义：新图顶掉旧图槽位、清除该张标记，其余标记与文件不动）。"""
    marks = _marks_load(it)
    files = json.loads(it.get("files") or "[]")
    if replace_idx >= 0:
        if replace_idx >= len(files):
            raise HTTPException(404, "照片不存在")
        if not (isinstance(marks[replace_idx], dict) and marks[replace_idx].get("status") == "rejected"):
            raise HTTPException(422, "此張未被標記需重拍，請直接上傳新照片")
    jpg = _process_image(raw)
    d = _doc_dir(it["gen_no"])
    os.makedirs(d, exist_ok=True)
    fname = f"{it['id']}_{int(time.time() * 1000)}.jpg"
    with open(os.path.join(d, fname), "wb") as fh:
        fh.write(jpg)
    rel = f"uploads/docs/{it['gen_no']}/{fname}"
    if replace_idx >= 0:
        old = files[replace_idx]
        files[replace_idx] = rel
        it["files"] = json.dumps(files, ensure_ascii=False)
        marks[replace_idx] = None
        _marks_save(it, marks)
        try:
            os.remove(os.path.join(store.DATA_DIR, old))
        except OSError:
            pass  # 旧图盘上已缺失不阻塞替换
        it["uploaded_by"] = by
        it["uploaded_at"] = store._now()
        return _save_item(_apply_marks_state(it))
    files.append(rel)
    it["files"] = json.dumps(files, ensure_ascii=False)
    # 提交前的新上传是草稿（uploaded）；已提交合同的新上传/退回重传直接进核验（pending）
    submitted = bool((store.get_gen(it["gen_no"]) or {}).get("doc_submitted_at"))
    it["status"] = "pending" if submitted else "uploaded"
    it["reject_reason"] = ""   # 重传即重新核验，旧退回原因清掉
    it["uploaded_by"] = by
    it["uploaded_at"] = store._now()
    # 帶圖級標記的項：追加上傳不清退回——仍有標記就保持 rejected，等全部替換完才回核驗
    return _save_item(_apply_marks_state(it) if any(marks) else it)


def _delete_file(it: dict, idx: int) -> dict:
    marks = _marks_load(it)
    files = json.loads(it.get("files") or "[]")
    if idx < 0 or idx >= len(files):
        raise HTTPException(404, "照片不存在")
    rel = files.pop(idx)
    if idx < len(marks):
        marks.pop(idx)
    _marks_save(it, marks)
    try:
        os.remove(os.path.join(store.DATA_DIR, rel))
    except OSError:
        pass  # 盘上已缺失不阻塞删除记录
    it["files"] = json.dumps(files, ensure_ascii=False)
    if it["status"] == "uploaded" and not files:
        it["status"] = "missing"
    if any(marks):
        return _save_item(_apply_marks_state(it))
    return _save_item(it)


# ---------- 用户端（Bearer：仅「签署即绑定」归属本人的合同） ----------

def _mine_rec(no: str, user: dict) -> dict:
    """本人可见的合同：示例单只归本人；正式单必须已绑定到当前用户。"""
    rec = open_api._gen(no, allow_sample=True)
    if rec.get("signed_user_id") != user["id"]:
        raise HTTPException(404, "合同不存在")
    return rec


@router.get("/api/users/me/contracts/{no}/materials")
def my_materials(no: str, user: dict = Depends(_current_user)):
    rec = _mine_rec(no, user)
    if rec.get("is_sample"):
        # 示例合同不下发资料清单（它是教学样例，不是真实办理）
        return _payload(no, rec, [], configured=False)
    items, configured = _ensure_items(no, rec)
    return _payload(no, rec, items, configured)


@router.post("/api/users/me/contracts/{no}/materials/{item_id}/upload")
def my_upload(no: str, item_id: int, file: UploadFile = File(...),
              user: dict = Depends(_current_user), replace_idx: int = -1):
    """上传一张照片（multipart 字段 file）。仅已签署合同；待核验/已核验的项锁定。
    replace_idx>=0：原位替換該張（僅限被圖級退回標記的圖，2026-12-03）。
    user 在前 replace_idx 在後：保持既有位置調用（腳本/測試直呼）兼容。"""
    rec = _mine_rec(no, user)
    if not rec.get("signed_path"):
        raise HTTPException(403, "合同尚未签署，暂不能提交资料")
    it = _get_item_or_404(no, item_id)
    if it["status"] == "pending" and replace_idx < 0:
        raise HTTPException(422, "该资料正在审核中，如需修改请先联系公司")
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    raw = file.file.read() if hasattr(file, "file") else b""
    it = _store_upload(it, raw, f"user:{user['id']}", replace_idx)
    store.user_mark_doc_consent(user["id"])
    submitted = bool((store.get_gen(no) or {}).get("doc_submitted_at"))
    return {"ok": True, "item": _item_public(it),
            "doc_status": _derive_doc_status(_items_of(no), submitted)}


@router.put("/api/users/me/contracts/{no}/materials/{item_id}")
def my_save_info(no: str, item_id: int, body: dict, user: dict = Depends(_current_user)):
    """保存信息类资料（电话号码 / 邮箱等）。"""
    rec = _mine_rec(no, user)
    if not rec.get("signed_path"):
        raise HTTPException(403, "合同尚未签署，暂不能提交资料")
    it = _get_item_or_404(no, item_id)
    if it["kind"] != "info":
        raise HTTPException(422, "该资料项不支持文字填写")
    if it["status"] == "pending":
        raise HTTPException(422, "该资料正在审核中，如需修改请先联系公司")
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    value = str(body.get("value") or "").strip()
    if not value:
        raise HTTPException(422, "请先填写内容")
    it["value"] = value[:200]
    submitted = bool(rec.get("doc_submitted_at"))
    if it["status"] in ("missing", "uploaded"):
        it["status"] = "pending" if submitted else "uploaded"
    it["uploaded_by"] = f"user:{user['id']}"
    it["uploaded_at"] = store._now()
    it = _save_item(it)
    return {"ok": True, "item": _item_public(it)}


@router.delete("/api/users/me/contracts/{no}/materials/{item_id}")
def my_delete_file(no: str, item_id: int, file: int = 0, user: dict = Depends(_current_user)):
    """删除一项资料里的一张照片（草稿阶段 / 已退回项删旧照）。"""
    _mine_rec(no, user)
    it = _get_item_or_404(no, item_id)
    if it["status"] == "pending":
        raise HTTPException(422, "该资料正在审核中，如需修改请先联系公司")
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    it = _delete_file(it, int(file))
    return {"ok": True, "item": _item_public(it)}


@router.post("/api/users/me/contracts/{no}/materials/submit")
def my_submit(no: str, user: dict = Depends(_current_user)):
    """确认提交：草稿 → 公司逐项核验。必填（非按需）资料不齐会拒绝。"""
    rec = _mine_rec(no, user)
    if not rec.get("signed_path"):
        raise HTTPException(403, "合同尚未签署，暂不能提交资料")
    if rec.get("doc_submitted_at"):
        raise HTTPException(409, "资料已提交，无需重复提交")
    items, configured = _ensure_items(no, rec)
    if not configured:
        raise HTTPException(422, "该合同类型没有资料配置")
    missing = _required_unsatisfied(items)
    if missing:
        raise HTTPException(422, "请先完成必填资料再提交：" + "、".join(missing))
    with store._lock, store._conn() as c:
        c.execute("UPDATE doc_items SET status='pending' WHERE gen_no=? AND status='uploaded'", (no,))
    store.set_doc_submitted(no)
    rec = store.get_gen(no)
    items, _ = _ensure_items(no, rec)
    return _payload(no, rec, items, True)


@router.get("/api/users/me/contracts/{no}/materials/{item_id}/file")
def my_material_file(no: str, item_id: int, i: int = 0, user: dict = Depends(_current_user)):
    """资料原图（Bearer）：<image> 带不了请求头，小程序用 wx.downloadFile 取。"""
    _mine_rec(no, user)
    it = _get_item_or_404(no, item_id)
    files = json.loads(it.get("files") or "[]")
    if i < 0 or i >= len(files):
        raise HTTPException(404, "照片不存在")
    path = os.path.join(store.DATA_DIR, files[i])
    if not os.path.exists(path):
        raise HTTPException(404, "照片不存在")
    return FileResponse(path, media_type="image/jpeg")


# ---------- 工作台（内部接口：逐项核验 + 员工代录 + 在线合同同步） ----------

@router.get("/api/contracts/{no}/materials")
def staff_materials(no: str):
    """审核视图：与用户端同构；未配置类型返回 configured=False。"""
    rec = open_api._gen(no, allow_sample=True, require_synced=False)
    if rec.get("is_sample"):
        return _payload(no, rec, [], configured=False)
    items, configured = _ensure_items(no, rec)
    return _payload(no, rec, items, configured)


@router.post("/api/contracts/{no}/materials/{item_id}/review")
def staff_review(no: str, item_id: int, body: dict):
    """核验：action=approve / reject。
    - reject 带 file_idx → 圖級退回（2026-12-03）：只標記那張，客戶端生成替換待辦；
    - reject 不帶 file_idx → 舊的整項退回，不寫標記（歷史語義零變化）；
    - approve → 整項通過並清全部標記。
    rejected 項上允許繼續逐張標記（正反面先後發現問題是常態）。"""
    it = _get_item_or_404(no, item_id)
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    if it["status"] not in ("pending", "rejected"):
        raise HTTPException(422, "该资料不在待核验状态")
    action = str(body.get("action") or "").strip()
    if action == "approve":
        it["status"] = "approved"
        it["reject_reason"] = ""
        it["file_marks"] = "[]"
    elif action == "reject":
        reason = str(body.get("reason") or "").strip()
        if not reason:
            raise HTTPException(422, "请填写退回原因")
        reason = reason[:200]
        files = json.loads(it.get("files") or "[]")
        marks = _marks_load(it)
        file_idx = body.get("file_idx")
        if file_idx is None:
            # 舊的整項退回：語義與歷史版本完全一致（不寫圖級標記，老版小程序的
            # 「刪舊照重傳→回待核驗」流程零影響）；僅 pending 上允許，
            # rejected 項請逐張標記或整項通過。
            if it["status"] != "pending":
                raise HTTPException(422, "该资料已在退回中，请逐张标记或整项通过")
            it["status"] = "rejected"
            it["reject_reason"] = reason
        else:
            try:
                file_idx = int(file_idx)
            except (TypeError, ValueError):
                raise HTTPException(422, "file_idx 不合法")
            if file_idx < 0 or file_idx >= len(files):
                raise HTTPException(404, "照片不存在")
            if isinstance(marks[file_idx], dict) and marks[file_idx].get("status") == "rejected":
                raise HTTPException(422, "此張已標記需重拍")
            marks[file_idx] = {"status": "rejected", "reason": reason,
                               "by": str(body.get("by") or "staff"), "at": store._now()}
            _marks_save(it, marks)
            it["status"] = "rejected"
            it["reject_reason"] = "；".join(dict.fromkeys(_marked_reasons(marks)))[:200]
    else:
        raise HTTPException(422, "action 须为 approve 或 reject")
    it["reviewed_at"] = store._now()
    it = _save_item(it)
    return {"ok": True, "item": _item_public(it),
            "doc_status": _derive_doc_status(_items_of(no), True)}


@router.post("/api/contracts/{no}/materials/{item_id}/upload")
def staff_upload(no: str, item_id: int, file: UploadFile = File(...), by: str = "",
                 replace_idx: int = -1):
    """员工代录：现场纸质客户由经办同事拍照登记；线下（未同步）未签合同也允许。
    replace_idx>=0：原位替換被標記的那張（圖級退回的代錄替換）。"""
    open_api._gen(no, allow_sample=True, require_synced=False)
    it = _get_item_or_404(no, item_id)
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    raw = file.file.read() if hasattr(file, "file") else b""
    it = _store_upload(it, raw, "staff:" + (by or "workbench"), replace_idx)
    submitted = bool((store.get_gen(no) or {}).get("doc_submitted_at"))
    return {"ok": True, "item": _item_public(it),
            "doc_status": _derive_doc_status(_items_of(no), submitted)}


@router.put("/api/contracts/{no}/materials/{item_id}")
def staff_save_info(no: str, item_id: int, body: dict):
    """代录信息类资料。"""
    open_api._gen(no, allow_sample=True, require_synced=False)
    it = _get_item_or_404(no, item_id)
    if it["kind"] != "info":
        raise HTTPException(422, "该资料项不支持文字填写")
    if it["status"] == "approved":
        raise HTTPException(422, "该资料已核验通过，不能修改")
    value = str(body.get("value") or "").strip()
    if not value:
        raise HTTPException(422, "请先填写内容")
    it["value"] = value[:200]
    submitted = bool((store.get_gen(no) or {}).get("doc_submitted_at"))
    if it["status"] in ("missing", "uploaded"):
        it["status"] = "pending" if submitted else "uploaded"
    it["uploaded_by"] = "staff:workbench"
    it["uploaded_at"] = store._now()
    it = _save_item(it)
    return {"ok": True, "item": _item_public(it)}


@router.get("/api/contracts/{no}/materials/{item_id}/file")
def staff_material_file(no: str, item_id: int, i: int = 0):
    """资料原图（工作台 <img> 直连，走部署层访问控制）。"""
    it = _get_item_or_404(no, item_id)
    files = json.loads(it.get("files") or "[]")
    if i < 0 or i >= len(files):
        raise HTTPException(404, "照片不存在")
    path = os.path.join(store.DATA_DIR, files[i])
    if not os.path.exists(path):
        raise HTTPException(404, "照片不存在")
    return FileResponse(path, media_type="image/jpeg")


@router.post("/api/contracts/{no}/sync-to-admin")
def sync_to_admin(no: str, body: dict = None):
    """同步给管理员：合同进入小程序管理员端（幂等，重复调用返回首次同步时间）。"""
    rec = store.sync_to_admin(no)
    if rec is None:
        raise HTTPException(422, "合同不存在或不可同步（失败单／示例单不能同步）")
    return {"ok": True, "no": no,
            "admin_sync_status": rec.get("admin_sync_status") or "",
            "admin_synced_at": rec.get("admin_synced_at") or ""}
