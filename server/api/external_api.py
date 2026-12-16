# -*- coding: utf-8 -*-
"""外部合同盖章 API：上传→识别+定位预览（/analyze）、确认→落章下载（/apply）。

核心逻辑抽成普通函数（analyze_bytes/apply_bytes），测试直调（仓库无 httpx，
不起 HTTP 层）；端点只做 UploadFile 包装。落章前必经前端预览确认（她拍板）。
"""
import base64
import io
import os
import tempfile

from fastapi import APIRouter, File, Form, UploadFile
from fastapi.responses import Response

from engine import external_seal as ES

router = APIRouter(prefix="/api/ext-seal")

_STAMPED_SUFFIX = "-已盖章"


def _save_temp(data: bytes, filename: str) -> str:
    ext = os.path.splitext(filename)[1].lower()
    fd, path = tempfile.mkstemp(suffix=ext, prefix="ext_seal_")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return path


def analyze_bytes(data: bytes, filename: str) -> dict:
    """上传 → 识别 + 角色 + 签署区定位 + 预览数据（pdf 附签署页 PNG）。"""
    path = _save_temp(data, filename)
    try:
        res = ES.analyze(path)
    except ES.ScanLikePDF as ex:
        return {"kind": "pdf", "filename": filename, "verdict": "scan", "error": str(ex)}
    except Exception:
        return {"kind": os.path.splitext(filename)[1].lower().lstrip("."), "filename": filename,
                "verdict": "corrupt", "error": "文件损坏或无法解析，请检查文件后重试"}
    if res["verdict"] in ("reject-format", "scan"):
        return {"filename": filename, **res}
    if res["verdict"] == "reject":
        return {"filename": filename, "kind": res["kind"], "verdict": "reject",
                "signals": res["signals"],
                "error": "未命中我方任何信号，判定非我方合同，不会盖章"}

    from docx import Document as _Doc
    role = ES.detect_role(res["text"], _Doc(path) if res["kind"] == "docx" else None)
    out = {"filename": filename, "kind": res["kind"], "verdict": res["verdict"],
           "signals": res["signals"], "role": role}

    if res["kind"] == "docx":
        doc = _Doc(path)
        cell = ES.find_sign_cell(doc)
        if cell is not None:
            out["anchor"] = {"mode": "auto", "how": "签署表格公司格", "layout": "table"}
        elif ES.find_sign_para(doc) is not None:
            out["anchor"] = {"mode": "auto", "how": "签署行标签", "layout": "para"}
        else:
            out["anchor"] = {"mode": "manual", "how": "自动定位失败 · 手动点选", "layout": None}
    else:
        anchor = ES.find_sign_label_pdf(path, role["role"])
        if anchor is None:
            out["anchor"] = {"mode": "manual", "how": "自动定位失败 · 手动点选", "layout": None}
        else:
            out["anchor"] = {"mode": "auto", "layout": "pdf", "anchor": anchor}
            import pypdfium2 as pdfium
            pdf = pdfium.PdfDocument(path)
            img = pdf[anchor["page_idx"]].render(scale=1.6).to_pil()
            buf = io.BytesIO()
            img.save(buf, "PNG")
            out["preview_png_b64"] = base64.b64encode(buf.getvalue()).decode()
            out["preview_pt"] = list(pdf[anchor["page_idx"]].get_size())
    return out


def apply_bytes(data: bytes, filename: str, adjust: dict = None):
    """确认落章 → (文件字节, 下载文件名)；失败返回 dict{error}。"""
    path = _save_temp(data, filename)
    base = os.path.splitext(filename)[0]
    ext = os.path.splitext(filename)[1].lower()
    out_path = path + ".out" + ext
    if ext == ES.DOCX_EXT:
        res = ES.stamp_docx(path, out_path, adjust)
    else:
        res = ES.stamp_pdf(path, out_path, adjust)
    if not res.get("ok"):
        return res
    with open(out_path, "rb") as f:
        return f.read(), f"{base}{_STAMPED_SUFFIX}{ext}", res


@router.post("/analyze")
async def analyze_endpoint(file: UploadFile = File(...)):
    data = await file.read()
    return analyze_bytes(data, file.filename or "upload")


@router.post("/apply")
async def apply_endpoint(file: UploadFile = File(...), adjust: str = Form("")):
    from fastapi import HTTPException
    import json
    from urllib.parse import quote
    data = await file.read()
    try:
        adj = json.loads(adjust) if adjust else {}
    except json.JSONDecodeError:
        adj = {}
    res = apply_bytes(data, file.filename or "upload", adj)
    if isinstance(res, dict):                      # 失败：{error}
        from fastapi import HTTPException as HE
        status = 424 if res.get("manual") else 422
        raise HE(status, res.get("error", "落章失败"))
    blob, dl_name, meta = res
    return Response(
        content=blob,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        if dl_name.endswith(".docx") else "application/pdf",
        headers={"content-disposition":
                 f"attachment; filename=\"stamped{os.path.splitext(dl_name)[1]}\"; "
                 f"filename*=utf-8''{quote(dl_name)}",
                 "cache-control": "no-store"})
