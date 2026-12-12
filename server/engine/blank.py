# -*- coding: utf-8 -*-
"""空白模板下载：返回只读模板原件，只清掉模板里写死的默认值（金额/年限），
保留完整条款结构，供打印后手写或下载后自行修改。高才移民空模板另带公司签字+
公章（2026-12-12 她令），签署区与线上生成件同源同版式。

与 build_contract 完全无关：不接收表单字段、不分配合同编号、不写 out/、不落历史、
不跑核对。new_port 仍需口岸定位 4 份模板之一（菜单已选定的口岸，不是合同字段值）。
"""
import io
import re

from docx import Document

from engine.types_config import get_type, template_path
from engine import seal as S
from engine import writer as W

# 高才移民模板：金额以「人民币：400000元整 / (大写：人民币肆拾万元整）」写死
_MONEY_RE = re.compile(r"(人民币\s*[：:]?\s*)(\d[\d,，]*)(\s*元整)")
_UPPER_RE = re.compile(r"(大写\s*[：:]\s*人民币)[^）)]*(?=[）)])")
_YEAR_RE = re.compile(r"(20\d{2})年(_{2,})月(_{2,})日")

CAR_GIFT_OLD = "附赠：本车辆过户登记手续的全部费用。"
CAR_GIFT_BLANK = "附赠：________________________________。"
CAR_WARRANTY_MONTHS_OLD = "六个月"
CAR_WARRANTY_MONTHS_BLANK = "______个月"
CAR_WARRANTY_KM_OLD = "三万公里"
CAR_WARRANTY_KM_BLANK = "______公里"


def _iter_paragraphs(doc):
    yield from doc.paragraphs
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                yield from cell.paragraphs


def _blank_car_defaults(doc):
    """卖车：附赠内容与质保参数是模板默认值，空模板只留空位，保留章节结构。"""
    p_gift = next((p for p in doc.paragraphs if "附赠：" in p.text), None)
    if p_gift is None or not W.replace_in_paragraph(p_gift, CAR_GIFT_OLD, CAR_GIFT_BLANK):
        raise ValueError("卖车模板附赠句与预设不符，无法生成空模板")
    p_warranty = next((p for p in doc.paragraphs if "保修范围" in p.text), None)
    if p_warranty is None:
        raise ValueError("卖车模板缺少保修范围句，无法生成空模板")
    if not W.replace_in_paragraph(p_warranty, CAR_WARRANTY_MONTHS_OLD, CAR_WARRANTY_MONTHS_BLANK):
        raise ValueError("卖车模板质保期限与预设不符，无法生成空模板")
    if not W.replace_in_paragraph(p_warranty, CAR_WARRANTY_KM_OLD, CAR_WARRANTY_KM_BLANK):
        raise ValueError("卖车模板质保公里数与预设不符，无法生成空模板")


def _blank_immigration_amounts(doc):
    """高才移民：模板三节服务费/三期金额是写死的数字，空模板全部改成空位。"""
    n = 0
    for p in _iter_paragraphs(doc):
        n += W.sub_in_paragraph(p, _MONEY_RE, r"\1__________\3")
        n += W.sub_in_paragraph(p, _UPPER_RE, r"\1__________")
        W.sub_in_paragraph(p, _YEAR_RE, "____年____月____日")
    if n == 0:
        raise ValueError("高才移民模板未找到可清空的金额，无法生成空模板")


def _locate_sign_table(doc):
    """空模板定位签署表：含公司名＋「日期」＋签署特征的表。不能用 seal.locate——
    空模板当事人信息表的客户栏全是下划线，会被它误认成签署表（生成链路先填数据
    再盖章，当事人表已无签署特征，不受影响）。"""
    for t in doc.tables:
        txt = " ".join(c.text for r in t.rows for c in r.cells)
        if S.COMPANY_NAME not in txt:
            continue
        if "日期" not in txt or not any(k in txt for k in ("签名", "盖章", "签署")):
            continue
        comp = cli = None
        for row in t.rows:
            for c in row.cells:
                if S.COMPANY_NAME in c.text:
                    comp = c
                elif "____" in c.text:
                    cli = cli or c
        if comp is not None and cli is not None and comp._tc is not cli._tc:
            return comp, cli
    return None


def _blank_immigration_seal(doc):
    """高才：空模板下载也带公司签字+章（2026-12-12 她令），走 apply_company_seal
    同一 B 路径——图、尺寸、插入位置与线上生成件完全同源。签署表由 _locate_sign_table
    定位（见其 docstring 的 locate 认错表坑）。找不到签署表=模板被改过 → ValueError；
    印信文件缺失 → 静默跳过，退回无章模板（与生成链路缺图不报错同口径）。"""
    located = _locate_sign_table(doc)
    if located is None:
        raise ValueError("高才移民模板未找到签署表，无法生成带章空模板")
    S.apply_company_seal(doc, sealed=True, located=located)


def build_blank_docx(type_key: str, port: str = "") -> bytes:
    """生成空白模板 docx 字节。只认 type/port，任何表单字段都不参与。"""
    cfg = get_type(type_key)
    tpl = template_path(cfg, {"port": port})
    doc = Document(tpl)
    if type_key == "car":
        _blank_car_defaults(doc)
    elif type_key == "immigration":
        _blank_immigration_amounts(doc)
        _blank_immigration_seal(doc)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()
