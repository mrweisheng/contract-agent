# -*- coding: utf-8 -*-
"""API 路由。"""
import base64
import datetime
import json
import os
import re
import tempfile
import traceback

from fastapi import APIRouter, BackgroundTasks, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field
from typing import Optional, List

from engine.types_config import TYPES, CURRENCY_OPTIONS, PORTS, get_type, template_path
from engine import fx
from engine import fx_lock
from engine.builder import build_contract, derive_payment
from engine.blank import build_blank_docx
from engine.checker import check_rules, check_fingerprint, extract_contract_text
from engine import writer as W
from llm import client as llm
from llm.prompts import (extract_messages, parse_payment_messages, review_messages,
                         build_summary, settlement_struct_messages)
from api import store
from api import materials_api
from api import forward_api
from settlement import service as settlement_svc
from settlement import compute as settlement_compute

router = APIRouter(prefix="/api")

FILE_BIZ = {  # 生成文件名「日期+客户名+业务」里的业务段
    "car": "卖车", "transfer_gx": "高新过户", "transfer_ns": "纳税过户", "immigration": "高才移民",
}


def _gen_filename(req_type: str, form: dict) -> str:
    """生成文件名：日期+客户名+业务（如 20261010张三新办莲塘），比纯编号可读。
    编号仍单独分配并贯穿历史库/下载接口，文件名只影响落盘与展示。
    同客户同日重生成会撞名：已存在时加序号后缀（-2/-3），避免防覆盖归档
    把旧文件改名导致旧编号记录的下载 404。"""
    import datetime
    ymd = datetime.date.today().strftime("%Y%m%d")
    client = re.sub(r'[\\/:*?"<>|\s]+', "", str(form.get("client_name") or "")) or "客户"
    biz = FILE_BIZ.get(req_type, req_type)
    if req_type == "new_port":
        biz = "新办" + str(form.get("port") or "").replace("口岸", "").replace("大桥", "")
    base = f"{ymd}{client}{biz}"
    path = os.path.join(store.OUT_DIR, f"{base}.docx")
    n = 2
    while os.path.exists(path):
        path = os.path.join(store.OUT_DIR, f"{base}-{n}.docx")
        n += 1
    return os.path.basename(path)

# LLM 复核确认项过滤：结论为「检查通过」的条目不作为警告展示（提示词已禁，此处兜底）
NO_ISSUE_RE = re.compile(r"未发现.{0,8}(问题|异常|重复|缺失)")
NEG_MARK_RE = re.compile(r"不一致|未|缺|存在|但|错误|异常|应|建议|需|问题")


def _is_confirmation(iss: str) -> bool:
    if NO_ISSUE_RE.search(iss):
        return True
    return bool(re.search(r"一致|正确|无误", iss)) and not NEG_MARK_RE.search(iss)


# 解析 notes 噪音过滤：系统已自动处理的过程说明不算问题，不进提示/弹窗。
# 噪音＝「与预设不符/不一致/不同」（自定义分期是设计内路径）＋「…一致」类正常确认（"不一致"除外）
# ＋质保参数不全类提醒（客户没给时长/公里数时系统自动按默认「半年或3万公里」写入，无需确认）
# ＋「值已给却追问类型/类别」类废话（给了证件号还问是不是身份证——有值即可填表，无需客户确认）。
NOTE_NOISE_RE = re.compile(
    r"与.{0,4}预设.{0,12}(不符|不一致|不同)|(?<!不)一致"
    r"|质保.{0,30}(未说明|未提供|未明确|未写明|未给出|没说明|没有说明)"
    r"|未说明.{0,10}(类型|类别)|(类型|类别)未(说明|明确|写明|告知|提供)"
)


def _filter_notes(notes: list) -> list:
    return [n for n in (notes or []) if not NOTE_NOISE_RE.search(str(n))]


@router.get("/fx")
def get_fx():
    """前端费用输入行的实时约合提示：与合同落盘同一汇率源、同一加成口径。"""
    try:
        info = fx.get_hkd_cny()
    except fx.FXError as ex:
        raise HTTPException(502, str(ex))
    return {"rate": info["rate"], "source": info["source"]}


def _resolve_anchors(cfg) -> dict:
    """field_anchors 下发前把 @party/@kv/@fee 占位表锚替换为该业务真实锚文本。"""
    kv_anchor = (cfg.get("kv_tables") or [{}])[0].get("anchor")
    table_map = {"@party": cfg["party_table_anchor"], "@fee": cfg["fee_table_anchor"]}
    if kv_anchor:
        table_map["@kv"] = kv_anchor
    out = {}
    for key, a in (cfg.get("field_anchors") or {}).items():
        if isinstance(a, dict) and isinstance(a.get("table"), str) and a["table"] in table_map:
            a = {**a, "table": table_map[a["table"]]}
        out[key] = a
    return out


@router.get("/types")
def get_types():
    out = []
    for key, cfg in TYPES.items():
        out.append({
            "key": key,
            "label": cfg["label"],
            "short": cfg["short"],
            "currency_default": cfg["currency_default"],
            "currency_locked": bool(cfg.get("currency_locked")),
            "port_required": bool(cfg.get("port_required")),
            "ports": PORTS if cfg.get("port_required") else None,
            "groups": cfg["groups"],
            "fee_fields": cfg["fee_fields"],
            "pay_preset": cfg.get("pay_preset", []),
            # 前端「聚焦字段→预览联动定位」锚点：@party/@kv/@fee 是占位符，此处替换为
            # 各业务真实表锚文本（前端不认识占位符，直接下发会导致联动静默失效）
            "field_anchors": _resolve_anchors(cfg),
            "ui_mode": cfg.get("ui_mode", ""),          # ledger＝事实台账布局（试点：高新现牌）
            "ledger_rows": cfg.get("ledger_rows"),      # 台账行组织（ui_mode=ledger 时用）
            "client_side": cfg["client_side"],
            "car_default": bool(cfg.get("car_default")),
            "prose_money": bool(cfg.get("prose_money")),        # 收车式散文金额条款（无费用表/分期卡免日期事件）
            "pay_markup_free": bool(cfg.get("pay_markup_free")),  # 付款对外：约合提示不加 1.01
            "imm_fee": bool(cfg.get("installment_table")),  # 移民式分期散文表：行号=期号（无总费用行）
        })
    # no-cache：配置（表单结构/锚点）改动必须即时生效，不吃浏览器启发式缓存
    return JSONResponse({"types": out, "currencies": CURRENCY_OPTIONS},
                        headers={"cache-control": "no-cache"})


class ExtractReq(BaseModel):
    type: str
    text: str = Field(min_length=5)


@router.post("/extract")
def extract(req: ExtractReq):
    try:
        data = llm.chat_json(extract_messages(req.type, req.text.strip()))
    except llm.LLMError as ex:
        raise HTTPException(502, f"LLM 抽取失败：{ex}")
    fields = data.get("fields") or {}
    # 口岸纠正到合法值
    for k in ("port",):
        v = fields.get(k)
        if v and v not in PORTS:
            for p in PORTS:
                if v in p or p in v:
                    fields[k] = p
                    break
    return {
        "fields": fields,
        "currency": data.get("currency"),
        "total": data.get("total"),
        "payment_text": data.get("payment_text"),
        "notes": _filter_notes(data.get("notes")),
    }


class ParsePayReq(BaseModel):
    type: str
    currency: str
    total: int
    text: str = Field(min_length=3)
    sign_date: Optional[str] = None  # 签署日期,用于推算相对日期为绝对日期


@router.post("/parse-payment")
def parse_payment(req: ParsePayReq):
    try:
        data = llm.chat_json(parse_payment_messages(
            req.type, req.currency, req.total, req.text.strip(), req.sign_date or ""
        ))
    except llm.LLMError as ex:
        raise HTTPException(502, f"LLM 解析失败：{ex}")
    matches = bool(data.get("matches_preset"))
    result = {"matches_preset": matches, "notes": _filter_notes(data.get("notes"))}

    inst, extra_notes = [], []
    for x in (data.get("installments") or []):
        try:
            amt = int(str(x.get("amount", 0)).replace(",", ""))
        except ValueError:
            continue
        if amt <= 0:
            continue
        td = str(x.get("trigger_date") or "").strip() or None
        if td and not W.is_valid_iso_date(td):
            extra_notes.append(f"第{len(inst) + 1}期推算日期「{td}」不是有效日期，已忽略，请核对付款条件")
            td = None
        if td and req.sign_date and td < req.sign_date:
            extra_notes.append(f"第{len(inst) + 1}期付款日期 {td} 早于签署日期 {req.sign_date}，请核对")
        trigger = str(x.get("trigger") or "").strip()
        if not td and not trigger:
            extra_notes.append(f"第{len(inst) + 1}期未写明付款时间／节点／条件，请补充后再生成")
        inst.append({
            "seq": len(inst) + 1,
            "amount": amt,
            "label": str(x.get("label") or "").strip()[:6],
            "trigger": trigger,
            "trigger_date": td,
        })
    if extra_notes:
        result["notes"] = (result.get("notes") or []) + extra_notes
    preset_n = len(get_type(req.type).get("pay_preset") or [])
    if matches and len(inst) != preset_n:
        matches = False
        result["matches_preset"] = False  # 期数不符自动转自定义，属正常路径无需提示
    if not inst:
        raise HTTPException(422, "未解析出任何分期，请在付款计划表中手动填写")
    result["installments"] = inst
    result["sum"] = sum(x["amount"] for x in inst)
    return result


class PayRow(BaseModel):
    label: str = ""
    amount: int
    date: Optional[str] = None  # 绝对付款日期（YYYY-MM-DD）
    event: str = ""              # 付款事件条件


class Payment(BaseModel):
    installments: List[PayRow]
    source_text: Optional[str] = None


class GenerateReq(BaseModel):
    type: str
    form: dict
    payment: Payment
    seal: bool = True   # 电子签章（工作台勾选，默认勾）：False=生成的合同不带公司签字/公章


def _review_context(doc, cfg) -> str:
    """复核输入节选：双方信息表 + 费用表（含移民分期散文表）+ 付款条款区，
    舍去模板固定段落（指纹已逐一比对，无需占用复核注意力）。"""
    parts = []
    t = W.find_table(doc, cfg["party_table_anchor"])
    if t is not None:
        parts.append("【合约双方】\n" + "\n".join(
            " | ".join(c.text.strip() for c in row.cells) for row in t.rows))
    t = W.find_table(doc, cfg["fee_table_anchor"])
    if t is not None:
        parts.append("【服务费用】\n" + "\n".join(
            " | ".join(c.text.strip() for c in row.cells) for row in t.rows))
    if isinstance(cfg.get("installment_table"), str):
        # 落盘件用落盘态锚点（分期行改写后模板态锚点会失配）
        t = W.find_table(doc, cfg.get("installment_table_out") or cfg["installment_table"])
        if t is not None:
            parts.append("【付款计划】\n" + "\n".join(
                " | ".join(c.text.strip() for c in row.cells) for row in t.rows))
    try:
        s, e = W.section_range(doc, *cfg["payment_section"])
        body = "\n".join(p.text.strip() for p in doc.paragraphs[s:e] if p.text.strip())
        if body:
            parts.append("【付款条款】\n" + body)
    except ValueError:
        pass
    return "\n\n".join(parts)


def _run_review(no: str, type_key: str, form: dict, payment: dict, out_path: str):
    """后台 LLM 语义复核（软校验）：不阻塞生成主流程，结论写库供历史/轮询查询。
    thinking=False + 节选输入：MiniMax-M3 思考与答案共享 max_tokens，思考长度
    随机且耗尽即空输出重试，是原先耗时不可控的主因；复核属对照清单任务，
    无思考模式的结论质量足够（原末次重试兜底即为无思考）。"""
    try:
        from docx import Document
        cfg = get_type(type_key)
        doc = Document(out_path)
        text = _review_context(doc, cfg)
        rv = llm.chat_json(review_messages(text, build_summary(type_key, form, payment)),
                           max_tokens=1200, timeout=45, thinking=False)
        issues = [f"LLM复核：{i}" for i in (rv.get("issues") or []) if not _is_confirmation(i)]
        store.set_review(no, "pass" if not issues else "warn",
                         json.dumps(issues, ensure_ascii=False))
    except llm.LLMError as ex:
        store.set_review(no, "skip", json.dumps([f"LLM复核未完成（不影响合同使用）：{ex}"],
                                                ensure_ascii=False))
    except Exception as ex:
        traceback.print_exc()
        store.set_review(no, "skip", json.dumps([f"复核异常（不影响合同使用）：{ex}"],
                                                ensure_ascii=False))


@router.get("/review/{no}")
def get_review(no: str):
    """前端轮询后台复核结论。review_status：''=排队中 pass/warn=有结论 skip=未复核。"""
    rec = store.get_gen(no)
    if not rec:
        raise HTTPException(404, "记录不存在")
    try:
        issues = json.loads(rec.get("review_issues") or "[]")
    except Exception:
        issues = []
    return {"no": no, "review_status": rec.get("review_status") or "", "issues": issues}


@router.post("/generate")
def generate(req: GenerateReq, background_tasks: BackgroundTasks):
    cfg = get_type(req.type)
    form = req.form
    # 统一分期表 → 生成器付款 dict（服务端判定 模板预设/一次性/自定义，并校验分期合计=总费用）
    total = int(form.get("total_price") or form.get("total_fee") or 0)
    try:
        payment = derive_payment(req.type, req.payment.model_dump(), total)
    except ValueError as ex:
        raise HTTPException(422, str(ex))

    # 编号一律服务端自动分配（预约制：分配即落库占位，失败自动释放，无并发重复窗口）
    no = store.reserve_no()
    filename = _gen_filename(req.type, form)
    out_path = os.path.join(store.OUT_DIR, filename)

    try:
        report = build_contract(req.type, form, payment, no, out_path, seal=req.seal)
        report["agreement_no"] = no

        from docx import Document
        doc = Document(out_path)
        errors = check_rules(req.type, form, payment, report, doc)
        fp_issues = check_fingerprint(report["template"], out_path, req.type, report, form)
        errors.extend(fp_issues)

        warnings = []
        text = extract_contract_text(doc)
    except fx.FXError as ex:
        store.release_no(no)
        raise HTTPException(502, str(ex))
    except ValueError as ex:
        store.release_no(no)
        raise HTTPException(422, str(ex))
    except Exception as ex:
        traceback.print_exc()
        store.release_no(no)
        raise HTTPException(500, f"生成失败：{ex}")

    status = "ok" if not errors else "failed"
    store.confirm_no(no, req.type, form.get("client_name") or "", payment.get("mode", ""),
                     form.get("currency", ""), filename, status)
    # 用印日志：生成即合成公司印信（engine.seal），留痕到 gens.sealed_at
    if report.get("company_sealed"):
        store.mark_sealed(no)
    if not req.seal:
        # 未盖章标记（工作台取消勾选「电子签章」）：PDF 不盖骑缝章、小程序 stamped=false
        store.mark_unsealed(no)
    # 对外查询接口（2026-11-18）：表单结构化数据随生成存档，供 /api/open 查询吐内容
    try:
        form_path = os.path.join(store.OUT_DIR, filename.rsplit(".docx", 1)[0] + ".form.json")
        with open(form_path, "w", encoding="utf-8") as fh:
            json.dump({"no": no, "type": req.type, "form": form, "payment": payment,
                       "filename": filename, "status": status, "created_at": store._now()},
                      fh, ensure_ascii=False)
    except OSError:
        pass
    # LLM 语义复核改后台异步：不阻塞生成主流程（原先同步等待 20~60 秒、最坏数分钟），
    # 结论写 gens 表供历史与 /api/review/{no} 轮询查询；failed 单已被拦截下载，无需复核
    if status == "ok":
        background_tasks.add_task(_run_review, no, req.type, form, payment, out_path)

    return {
        "ok": not errors,
        "no": no,
        "filename": filename,
        "errors": errors,
        "warnings": warnings,
        "text": text,
        "download_url": f"/api/download/{no}" if not errors else None,
    }


class PreviewReq(BaseModel):
    type: str
    form: dict = {}
    payment: dict = {}  # {installments: [{label, amount, date, event}], source_text}，录入中的宽松数据
    seal: bool = True   # 同 GenerateReq.seal：预览与下载同源，取消勾选时预览也不带签章


@router.post("/preview")
def preview(req: PreviewReq):
    """实时 1:1 预览：与正式生成走同一个 builder（draft=True），返回真实 docx 字节。
    所见即所得是架构性保证——预览与下载产物是同一渲染管线的输出。
    隔离：不分配合同编号、不写 OUT_DIR、不落后端历史库、不跑 checker 与 LLM 复核。
    录入不完整不报错：占位渲染并在 draft_issues 里列出；仅模板结构损坏才 422。"""
    if req.type not in TYPES:
        raise HTTPException(422, f"未知合同类型 {req.type}")
    issues = []
    try:
        payment = derive_payment(req.type, req.payment or {}, None, draft=True, issues=issues)
        with tempfile.TemporaryDirectory(prefix="contract-preview-") as tmp:
            path = os.path.join(tmp, "preview.docx")
            report = build_contract(req.type, req.form or {}, payment, "（预览稿）", path,
                                    draft=True, issues=issues, seal=req.seal)
            with open(path, "rb") as f:
                data = f.read()
    except fx.FXError as ex:
        raise HTTPException(502, str(ex))
    except ValueError as ex:
        raise HTTPException(422, f"模板结构异常，无法预览：{ex}")
    except HTTPException:
        raise
    except Exception as ex:
        traceback.print_exc()
        raise HTTPException(500, f"预览渲染失败：{ex}")
    return {
        "docx_b64": base64.b64encode(data).decode(),
        "mode": report.get("mode"),
        "draft_issues": report.get("draft_issues") or [],
    }


@router.get("/blank-template")
def blank_template(type: str, port: str = ""):
    """下载空白模板：只取只读模板原件，清掉模板里写死的默认值（卖车附赠/质保、移民金额），
    保留完整条款框架。与 /preview、/generate 无关：不接收任何表单字段、不分配编号、
    不写 out/、不落历史、不跑核对——下载内容与用户当前填写内容完全无关。"""
    if type not in TYPES:
        raise HTTPException(422, f"未知合同类型 {type}")
    cfg = get_type(type)
    if type == "new_port" and not port:
        raise HTTPException(422, "请先选择口岸")
    try:
        data = build_blank_docx(type, port)
    except ValueError as ex:
        raise HTTPException(422, str(ex))
    except Exception as ex:
        traceback.print_exc()
        raise HTTPException(500, f"空模板生成失败：{ex}")

    short = cfg.get("short") or type
    if type == "new_port":
        short += port.replace("口岸", "").replace("大桥", "")
    filename = f"空白模板-{short}.docx"
    from urllib.parse import quote
    disposition = (f'attachment; filename="blank-{type}.docx"; '
                   f"filename*=utf-8''{quote(filename)}")
    return Response(content=data,
                    media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"content-disposition": disposition,
                             "cache-control": "no-store"})


@router.get("/download/{no}")
def download(no: str, format: str = "docx"):
    rec = store.get_gen(no)
    if not rec:
        raise HTTPException(404, "记录不存在")
    if rec["status"] != "ok":
        raise HTTPException(403, "该合同未通过核对，不提供下载；请按问题清单修正后重新生成")
    path = os.path.join(store.OUT_DIR, rec["filename"])
    if not os.path.exists(path):
        raise HTTPException(404, "文件不存在")

    # 中文文件名双格式：filename* (RFC 5987) 供现代浏览器，ASCII 回退 filename 供
    # 部分 macOS/iOS Safari 与下载工具（Starlette 只发 filename*，回退缺失时名称乱码或下载失败）
    from urllib.parse import quote
    want_pdf = (format or "").lower() == "pdf"
    if want_pdf:
        # PDF 按需转换+缓存；soffice 未装/转换失败 → 503，前端提示改下 Word 版。
        # 未盖章合同（生成时取消勾选「电子签章」）不盖骑缝章；历史单无标记＝原行为
        from engine import pdf as pdf_mod
        try:
            path = pdf_mod.ensure_pdf(path, cross_seal=not bool(rec.get("unsealed")))
        except pdf_mod.PdfError as ex:
            raise HTTPException(503, f"PDF 生成失败：{ex}（Word 版下载不受影响）")
        filename = os.path.splitext(rec["filename"])[0] + ".pdf"
        media_type = "application/pdf"
    else:
        filename = rec["filename"]
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    fallback = f"{no}{os.path.splitext(filename)[1]}"
    disposition = (f'attachment; filename="{fallback}"; '
                   f"filename*=utf-8''{quote(filename)}")
    return FileResponse(path, filename=None,
                        headers={"content-disposition": disposition},
                        media_type=media_type)


@router.get("/seals/{name}")
def seal_asset(name: str):
    """公司印信图（仅允许 seal.png/sign.png 两个固定名，供工作台预览签署块显示）。"""
    if name not in ("seal.png", "sign.png"):
        raise HTTPException(404, "文件不存在")
    path = os.path.join(store.DATA_DIR, "seals", name)
    if not os.path.exists(path):
        raise HTTPException(404, "印信文件未配置")
    return FileResponse(path, media_type="image/png")


@router.get("/history")
def get_history():
    return {"items": store.history()}


def _contract_amount(rec: dict):
    """合同总额：统一走 store.contract_brief（form.json 存档，列表共用）。"""
    return store.contract_brief(rec)["amount"]


def _contract_key_facts(type_key: str, brief: dict) -> list:
    """业务关键标识（2026-12-03）：卡片 chips 用——认单靠车牌/口岸，不靠业务名。
    卖车/收车=车牌+车型；过户=现牌号码；新办=口岸+牌号；高才=主申请人。"""
    facts = []
    if type_key == "new_port":
        if brief.get("port"):
            facts.append(brief["port"])
        if brief.get("plate"):
            facts.append(brief["plate"])
    elif type_key in ("car", "car_buy"):
        if brief.get("plate"):
            facts.append(brief["plate"])
        if brief.get("model"):
            facts.append(brief["model"])
    elif type_key in ("transfer_gx", "transfer_ns"):
        if brief.get("plate"):
            facts.append(brief["plate"])
    elif type_key == "immigration" and brief.get("lead"):
        facts.append("主申請人 " + brief["lead"])
    return facts


@router.get("/contracts")
def list_contracts(date_from: str = "", date_to: str = "", client: str = "",
                   type: str = "", limit: int = 200):
    """合同管理：已生成成功的合同列表。

    date_from/date_to＝YYYY-MM-DD（按生成日期，含边界，空=不限）；client＝模糊搜索
    （客户 / 合同编号 / 签署人微信昵称 / 签署人手机号）；type＝业务类型精确筛选。
    按生成时间倒序，limit 上限 500，total 为命中总条数。
    """
    limit = max(1, min(int(limit), 500))
    for name, val in (("date_from", date_from), ("date_to", date_to)):
        if val.strip() and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", val.strip()):
            raise HTTPException(422, f"{name} 须为 YYYY-MM-DD")
    total, rows = store.contracts_query(date_from.strip(), date_to.strip(),
                                        client.strip(), type.strip(), limit)
    # 办理资料状态批量推导（2026-11-28），避免每行一次查询
    doc_stats = materials_api.doc_status_bulk([r["no"] for r in rows])
    items = []
    for r in rows:
        try:
            label = get_type(r["type"]).get("label") or r["type"]
        except Exception:
            label = r["type"]
        brief = store.contract_brief(r)   # 一次讀 form.json：金額+關鍵標識共用
        items.append({
            "no": r["no"],
            "type": r["type"], "type_label": label,
            "client": r["client"] or "",
            "currency": r["currency"] or "",
            "amount": brief["amount"],
            "key_facts": _contract_key_facts(r["type"], brief),
            "created_at": r["created_at"] or "",
            "review_status": r.get("review_status") or "",
            # 在线/线下（2026-11-28）：unsynced=线下合同，synced=已进小程序管理员端
            "admin_sync_status": r.get("admin_sync_status") or "unsynced",
            "admin_synced_at": r.get("admin_synced_at") or "",
            "doc_status": doc_stats.get(r["no"], "none"),
            "signed": bool(r.get("signed_path")), "signed_at": r.get("signed_at") or "",
            "signer_nickname": r.get("signer_nickname") or "",
            "signer_phone": r.get("signer_phone") or "",
            "signer_bound": bool(r.get("signed_user_id")),
            "signer_avatar_url": (f"/api/users/{r['signed_user_id']}/avatar?v={r.get('signer_avatar_ver') or 0}"
                                  if r.get("signer_avatar_path") and r.get("signed_user_id") else ""),
            "filename": r["filename"] or "",
        })
    return {"total": total, "items": items}


@router.get("/contracts/{no}/signature")
def contract_signature_image(no: str):
    """合同管理：已签合同的手写签名图（透明 PNG）。

    工作台内部只读接口，不复用 /api/open（那套要 OPEN_API_KEY、限制可见起始日）。
    签名图由小程序签署时与「-已签.docx」一起落盘，文件名＝成品名去 .docx + "-签名.png"。
    """
    rec = store.get_gen(no)
    if not rec or rec.get("status") != "ok" or rec.get("is_sample"):
        raise HTTPException(404, "合同不存在")
    if not rec.get("signed_path"):
        raise HTTPException(404, "该合同尚未签署")
    base = os.path.splitext(os.path.basename(rec.get("filename") or ""))[0]
    path = os.path.join(store.OUT_DIR, base + "-签名.png")
    if not base or not os.path.exists(path):
        raise HTTPException(404, "签名图不存在")
    return FileResponse(path, media_type="image/png",
                        headers={"Cache-Control": "private, no-store"})


@router.post("/contracts/{no}/reset-signature")
def reset_contract_signature(no: str):
    """撤销签署（签错了 / 要重签用）：合同回到「刚生成待签」的状态。

    做四件事，不分步、不勾选（2026-12-04 她定稿）：
    1. 办理资料全部清掉：清单条目、已传照片、提交时间。照片直接删、不备份——
       资料属于原签署人，合同换人再签后不能被看到；
    2. 关掉转发窗口、清打开记录：撤销后必须在小程序重新转发，客户才看得到；
    3. 「-已签.docx」「-签名.png」移到 OUT_DIR/_signed_reset/<no>/ 留档（这是合同不是资料）；
    4. 清签署状态并解绑微信用户。
    原合同与编号不动。
    """
    rec = store.get_gen(no)
    if not rec or rec.get("status") != "ok" or rec.get("is_sample"):
        raise HTTPException(404, "合同不存在")
    if not rec.get("signed_path"):
        raise HTTPException(409, "该合同尚未签署")

    doc_files = materials_api.clear_uploads_dir(no)
    doc_cleared = store.clear_doc_traces(no)
    forward_api.clear_on_revoke(no)

    base = os.path.splitext(os.path.basename(rec.get("filename") or ""))[0]
    stamp = datetime.datetime.now().strftime("%Y%m%d%H%M%S")
    backup_dir = os.path.join(store.OUT_DIR, "_signed_reset", no)
    moved = []

    def _restore_files():
        """清库失败时把刚移走的文件放回，保证库与磁盘状态一致。"""
        for src, dst in moved:
            try:
                os.replace(dst, src)
            except OSError:
                pass

    try:
        if base:
            os.makedirs(backup_dir, exist_ok=True)
            for suffix in ("-已签.docx", "-签名.png"):
                src = os.path.join(store.OUT_DIR, base + suffix)
                if not os.path.exists(src):
                    continue
                dst = os.path.join(backup_dir, f"{stamp}-{base}{suffix}")
                os.replace(src, dst)
                moved.append((src, dst))
        ok = store.reset_signed(no)
    except Exception:
        _restore_files()
        raise
    if not ok:
        # 并发下已被另一端重置：文件放回，交给前端刷新后重试
        _restore_files()
        raise HTTPException(409, "该合同签署状态已变化，请刷新后重试")

    return {"ok": True, "no": no, "backup": [os.path.basename(dst) for _, dst in moved],
            "doc_items_cleared": doc_cleared, "doc_files_removed": doc_files}


# ==================== 运行参数（工作台可改） ====================

@router.get("/settings")
def get_settings():
    """工作台运行参数。目前只有转发有效期（小时）：管理员转发合同后，客户在小程序
    可读可签的时长，从第一次转发起算（规则见 forward_api）。"""
    return forward_api.settings()


class SettingsReq(BaseModel):
    forward_ttl_hours: float = Field(gt=0)


@router.put("/settings")
def put_settings(req: SettingsReq):
    """改运行参数，立即生效（已开的窗口按新时长实时计算，不用重新转发）。"""
    return {"ok": True, "forward_ttl_hours": forward_api.set_ttl_hours(req.forward_ttl_hours)}


# ==================== 收款结算单（独立轻流程，不接合同/编号） ====================

class SettlementParseReq(BaseModel):
    text: str = Field(min_length=5)


def _section_diff_notes(rule_data: dict, llm_data: dict) -> list:
    """规则解析 vs AI 整理的交叉校验：段落行数/金额对不上就点名段落请人工核对。
    规则在这里不当事实来源，只当抓 AI 漏行/幻行的网。
    规则一行都没读出的段落（全口语格式，规则读不了）不对比——AI 是唯一读者，没有 second opinion。"""
    labels = {"contract_total": "合同内总费用", "contract_paid": "合同内已收",
              "contract_unpaid": "合同内未收", "extra_fees": "合同外杂费",
              "extra_paid": "合同外杂费实收"}
    notes = []
    for key, label in labels.items():
        rl = rule_data.get(key) or []
        al = llm_data.get(key) or []
        if not rl:   # 规则没读出该段：无对比基准，不打扰
            continue
        if len(rl) == len(al) and abs(
                sum(float(r.get("amount") or 0) for r in rl)
                - sum(float(r.get("amount") or 0) for r in al)) <= 0.01:
            continue
        detail = f"（规则识别 {len(rl)} 行 / AI 识别 {len(al)} 行）" if len(rl) != len(al) else \
                 (f"（规则合计 {sum(float(r.get('amount') or 0) for r in rl):,.2f} / "
                  f"AI 合计 {sum(float(r.get('amount') or 0) for r in al):,.2f}）")
        notes.append(f"「{label}」段落规则解析与 AI 结果有差异{detail}，请重点核对该段")
    return notes


@router.post("/settlement/parse")
def settlement_parse(req: SettlementParseReq):
    """自由文本 → 业务结构化 JSON。
    主路：LLM 整理（对任意措辞/口语/标记稳定，禁止算术，只搬运数字与币种）；
    交叉校验：规则解析并行跑，段落行数/金额与 AI 不一致时点名请人工核对；
    抬头字段以规则解析逐字为准（防模型改写简繁用字）；
    兜底：LLM 不可用时回落规则解析并明示。算术全部留给确定性引擎。"""
    text = req.text.strip()
    rule_data = settlement_svc.parse_text(text)

    llm_data, llm_err = None, None
    try:
        raw = llm.chat_json(settlement_struct_messages(text), timeout=45)
        llm_data = settlement_svc.sanitize(raw)
        if not any(llm_data.get(k) for k in settlement_svc.SECTIONS):
            llm_data = None
            llm_err = "AI 没能从文本里整理出费用明细"
    except llm.LLMError as ex:
        llm_err = str(ex)

    if llm_data:
        data, source = llm_data, "llm"
        # 结构纠偏：规则解析当结构基准（段落归属、gift 标记），AI 当语义基准
        moved = settlement_svc.reconcile_structure(rule_data, data)
        # 抬头以规则解析为准：它逐字照抄原文，AI 会偶发把群名/客户改成繁体或改写。
        # 引擎不做任何繁简转换（输入什么就印什么），原文用字必须原样保留，不接受
        # 模型代转；规则没读出的字段（口语串联无「群名：」标签）才用 AI 的。
        for k in ("group", "customer", "date", "port", "settle_type", "date_iso"):
            if rule_data.get(k):
                data[k] = rule_data[k]
        notes = settlement_svc.parse_notes(data) + _section_diff_notes(rule_data, data)
        if moved:
            notes.insert(0, "「" + "、".join(moved) +
                         "」是抵扣/实收款项，已自动归入「合同外杂费实收」段，请核对")
    elif any(rule_data.get(k) for k in settlement_svc.SECTIONS):
        data, source = rule_data, "rules"
        notes = settlement_svc.parse_notes(data) + \
            [f"AI 整理暂不可用（{llm_err}），已按固定格式规则解析，请逐行核对"]
    else:
        raise HTTPException(
            422, f"没能识别结算单段落（{llm_err or '规则解析为空'}）。"
                 "请按「群名：…／合同内总费用。总价：…」的标准格式粘贴")
    return {"data": data, "notes": notes, "source": source}


@router.get("/settlement/rate")
def settlement_rate(date: Optional[str] = None):
    """CNY→HKD（5 位小数）。缺省当天取价：优先 9:30 锁定价（fx_lock 调度器），
    当天没锁到沿用最近锁定价，一条都没有退实时；带 date 取 ≤该日最近一条
    （锁定价/备份快照按生效日合并），休市/停机日沿用上一交易日。"""
    if date:
        try:
            return settlement_svc.rate_for_date(date)
        except fx.FXError as ex:
            raise HTTPException(404, str(ex))
    try:
        return settlement_svc.today_rate()
    except fx.FXError as ex:
        raise HTTPException(502, str(ex))


@router.get("/settlement/rate/dates")
def settlement_rate_dates():
    """全部已有汇率的日期与汇值 + 可选范围起点——前端日历据此标注每天的汇率，
    first_day 之前的日期没有任何汇率记录、不可选。锁定价与备份快照按日合并。"""
    return {"days": settlement_svc.rate_dates(),
            "first_day": settlement_svc.first_rate_day(),
            "today": datetime.date.today().isoformat()}


@router.get("/settlement/rate/status")
def settlement_rate_status():
    """9:30 锁价状态，供结算页进页弹窗判断。warn=true＝过了缓冲时刻（9:40）
    当天仍未锁定——此时取价在用最近锁定价，弹一次提示、附手动重试按钮。"""
    return fx_lock.status()


@router.post("/settlement/rate/refresh")
def settlement_rate_refresh():
    """弹窗「重试」：当场拉一次并尝试锁定。当天已有锁定价则不动任何值（当天价不变）。"""
    return fx_lock.refresh_once()


class SettlementGenerateReq(BaseModel):
    data: dict
    rate: Optional[float] = None        # 用户手填 CNY→HKD，优先于系统汇率
    rate_date: Optional[str] = None     # 手填汇率的生效日（历史汇率），随单留痕供纸面括号注


@router.post("/settlement/preview")
def settlement_preview(req: SettlementGenerateReq):
    """模板稿预览：金额留空的行照列项目、金额留白；固定文件名覆盖，不存底。
    与正式出单同一渲染管线（与合同侧「预览=下载 1:1 同源」同一哲学）。"""
    try:
        return settlement_svc.preview(req.data, req.rate, req.rate_date)
    except fx.FXError as ex:
        raise HTTPException(502, str(ex))
    except ValueError as ex:
        raise HTTPException(422, str(ex))
    except Exception as ex:
        traceback.print_exc()
        raise HTTPException(500, f"预览渲染失败：{ex}")


@router.post("/settlement/generate")
def settlement_generate(req: SettlementGenerateReq):
    data = req.data
    for field, label in (("group", "群名"), ("customer", "客户")):
        if not str(data.get(field) or "").strip():
            raise HTTPException(422, f"「{label}」未填，无法出单")
    if not any(data.get(k) for k in settlement_svc.SECTIONS):
        raise HTTPException(422, "没有任何费用明细，无法出单")
    try:
        return settlement_svc.generate(data, req.rate, req.rate_date)
    except fx.FXError as ex:
        raise HTTPException(502, str(ex))
    except ValueError as ex:
        raise HTTPException(422, str(ex))
    except Exception as ex:
        traceback.print_exc()
        raise HTTPException(500, f"结算单生成失败：{ex}")


@router.get("/settlement/file/{kind}/{name}")
def settlement_file(kind: str, name: str):
    """成品文件：pdf/png。inline 输出（页面 <img>/<iframe> 直接用，下载靠 <a download>）。"""
    base = {"pdf": settlement_svc.PDF_DIR, "png": settlement_svc.PNG_DIR}.get(kind)
    if not base:
        raise HTTPException(404, "未知文件类型")
    safe = os.path.basename(name)
    if safe != name or not safe:
        raise HTTPException(404, "文件不存在")
    path = os.path.join(base, safe)
    if not os.path.isfile(path):
        raise HTTPException(404, "文件不存在")
    from urllib.parse import quote
    media = "application/pdf" if kind == "pdf" else "image/png"
    disposition = (f'inline; filename="{safe.encode("ascii", "ignore").decode() or "file"}"; '
                   f"filename*=utf-8''{quote(safe)}")
    return FileResponse(path, headers={"content-disposition": disposition}, media_type=media)


@router.get("/health")
def health():
    return {"status": "ok", "model": llm.MODEL, "key_set": bool(llm.API_KEY)}
