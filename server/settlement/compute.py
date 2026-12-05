#!/usr/bin/env python3
"""收款结算单核算引擎：把 rules.md 的算术规则固化成代码。

输入：业务结构化 JSON（或按 input-format.md 书写的标准段落文本）
输出：可直接交给 settlement_engine.py 的 spec JSON + 校验警告

用法：
    python settlement_compute.py --input business.json [--out spec.json]
    python settlement_compute.py --text note.txt
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path

CUR_ORDER = ("CNY", "HKD")
CUR_LABEL = {"CNY": "人民幣 CNY", "HKD": "港幣 HKD"}
CUR_SYMBOL = {"CNY": "¥", "HKD": "$"}
CUR_NAME = {"CNY": "人民幣", "HKD": "港幣"}

# 内容用字：输入什么就印什么，引擎不做繁简转换（2026-10-13 定，取代旧手写字表）。
# 纸面仍是繁体的只有代码里的固定标签（人民幣/港幣、結算類型、分位栏 十萬/萬）。

# ---------- 金额解析 ----------

CNY_HINTS = ("人民币", "人民幣", "rmb", "cny", "¥", "元人民")
HKD_HINTS = ("港币", "港幣", "港元", "hkd", "$", "元港")

# 「；人民币、港币等值金额：¥50000/$58999（已收）」这类双币等值后缀。
# 必须先切下来再判币种：整行含「人民币」字样（来自标签本身），
# 曾把 58999港币 的定金误判成 CNY，还污染了等值反推汇率。
EQUIV_MARK = re.compile(
    r"[；;]\s*(?:人民币|人民幣)\s*[、/，,]?\s*(?:港币|港幣)?\s*"
    r"等值(?:金额|金額)?\s*[：:]\s*"
)


def _number(raw: str) -> float:
    raw = raw.replace(",", "").replace("，", "").strip()
    mult = 10000 if ("万" in raw or "萬" in raw) else 1
    raw = raw.replace("万", "").replace("萬", "")
    match = re.search(r"-?\d+(?:\.\d+)?", raw)
    if not match:
        raise ValueError(f"无法解析金额：{raw}")
    return float(match.group()) * mult


def _equiv_amounts(seg: str) -> tuple:
    """等值段 → (cny_equiv, hkd_equiv)。认「¥50000/$58999」「¥50000，$58999」
    「50000人民币/58999港币」等写法；无标记裸数字歧义，不取。"""
    cny = hkd = None
    for token in re.split(r"[/／,，、;；]", seg):
        token = token.strip()
        if not token:
            continue
        low = token.lower()
        is_cny = any(h in low for h in ("¥", "￥", "人民币", "人民幣", "rmb", "cny"))
        is_hkd = any(h in low for h in ("$", "港币", "港幣", "港元", "hkd"))
        if is_cny and is_hkd:
            continue
        try:
            num = _number(token)
        except ValueError:
            continue
        if is_cny:
            cny = num
        elif is_hkd:
            hkd = num
    return cny, hkd


def parse_amount(text: str):
    """返回 (金额, 币种, 港币等值, 等值对 dict)。

    币种为 None 表示需从段落继承；等值对只含与主币种不同侧的等值
    （cny_equiv / hkd_equiv），斜杠双币写法与等值段写法都支持。
    """
    raw = str(text).strip()
    extra: dict = {}
    m = EQUIV_MARK.search(raw)
    if m:
        cny, hkd = _equiv_amounts(raw[m.end():])
        if cny is not None:
            extra["cny_equiv"] = cny
        if hkd is not None:
            extra["hkd_equiv"] = hkd
        raw = raw[:m.start()]
    low = raw.lower()
    currency = None
    if any(h in low for h in CNY_HINTS):
        currency = "CNY"
    elif any(h in low for h in HKD_HINTS):
        currency = "HKD"

    hkd_equiv = extra.pop("hkd_equiv", None)
    parts = re.split(r"[/／]|[,，](?=\s*\$|港)", raw)
    main = _number(parts[0])
    if len(parts) > 1 and hkd_equiv is None:
        try:
            hkd_equiv = _number(parts[1])
        except ValueError:
            hkd_equiv = None
    return main, currency, hkd_equiv, extra


# ---------- 标准段落文本解析 ----------

HEAD_FIELDS = {
    "群名": "group", "客户": "customer", "客戶": "customer",
    "结算类型": "settle_type", "結算類型": "settle_type", "结算類型": "settle_type",
    "申请口岸": "port", "申請口岸": "port", "口岸": "port",
    "日期": "date", "购买车辆": "vehicle", "購買車輛": "vehicle",
    "车辆": "vehicle", "車輛": "vehicle", "车牌": "plate", "車牌": "plate",
    # 业务类型仅存档（现牌结算单/港车买卖结算单…），核算与版式不区分
    "业务类型": "business", "業務類型": "business",
}
SECTION_MAP = {
    "合同内总费用": "contract_total", "合同內總費用": "contract_total",
    "合同内總費用": "contract_total", "合同內总费用": "contract_total",
    "合同总价": "contract_total", "合同總價": "contract_total",
    "合同内已收费用": "contract_paid", "合同內已收費用": "contract_paid",
    "合同内已收": "contract_paid", "合同內已收": "contract_paid",
    "合同内已收明细": "contract_paid", "合同內已收明細": "contract_paid",
    "合同内未收": "contract_unpaid", "合同內未收": "contract_unpaid",
    "合同内未收明细": "contract_unpaid", "合同內未收明細": "contract_unpaid",
    "合同外杂费明细": "extra_fees", "合同外雜費明細": "extra_fees",
    "合同外杂费": "extra_fees", "合同外雜費": "extra_fees",
    "合同外杂费实收": "extra_paid", "合同外雜費實收": "extra_paid",
    "合同外杂费实收明细": "extra_paid", "合同外雜費實收明細": "extra_paid",
    "合同外实收": "extra_paid", "合同外實收": "extra_paid",
    # 旧格式「合同外杂费已收：0」＝总数为 0 的段落头，后接明细行
    "合同外杂费已收": "extra_paid", "合同外雜費已收": "extra_paid",
}

# 行内标记：赠送＝金额照显示、不进任何合计（淇淇 2026-10-09 规则，2026-10-12 补文本解析）；
# 减免＝客户已付/抵扣，从杂费明细挪进「实收」段落（抵扣行，纸面红色负数）
GIFT_MARK = re.compile(r"[（(]\s*赠送\s*[)）]|[（(]\s*贈送\s*[)）]")
DEDUCT_MARK = re.compile(r"[（(]\s*减免\s*[)）]|[（(]\s*減免\s*[)）]")


def parse_text(text: str) -> dict:
    """把 input-format.md 的标准段落文本解析为业务结构化 JSON。"""
    data: dict = {
        "contract_total": [], "contract_paid": [], "contract_unpaid": [],
        "extra_fees": [], "extra_paid": [],
    }
    section = None
    inherited = None
    for line in text.splitlines():
        line = line.replace("\\", "").replace("\u00a0", " ").strip().rstrip("。.：:")
        if not line:
            continue
        head_key, head_val = None, None
        for key, field in HEAD_FIELDS.items():
            if line.startswith(key) and re.search(r"[：:]", line[: len(key) + 2]):
                head_key, head_val = field, line.split("：", 1)[-1].split(":", 1)[-1].strip()
                break
        if head_key:
            data[head_key] = head_val
            continue
        if line in SECTION_MAP:
            section = SECTION_MAP[line]
            inherited = None
            continue
        head = re.split(r"[：:]", line, 1)[0].strip()
        if head in SECTION_MAP:   # 「合同外杂费已收：0」＝段落头带总数，总数丢弃
            section = SECTION_MAP[head]
            inherited = None
            continue
        if section is None:
            continue
        if "：" not in line and ":" not in line:
            continue
        item, value = re.split(r"[：:]", line, 1)
        item = item.strip()
        try:
            amount, currency, hkd_equiv, extra = parse_amount(value)
        except ValueError:
            continue
        entry = {"item": item, "amount": amount}
        if currency:
            entry["currency"] = currency
            inherited = currency
        elif inherited:
            entry["currency"] = inherited
        # 等值只保留与主币种不同侧的数字：等值段里与原币相同的数字（如
        # 「180000人民币；…等值：¥180000/$212399」的 ¥180000）是冗余，不入库
        cur = entry.get("currency")
        if cur != "HKD" and hkd_equiv is not None:
            entry["hkd_equiv"] = hkd_equiv
        if cur != "CNY" and extra.get("cny_equiv") is not None:
            entry["cny_equiv"] = extra["cny_equiv"]
        # 赠送：金额照显示、不进合计（gift 标记由引擎的 _sum skip_nonpayable 消费）
        if GIFT_MARK.search(item) or GIFT_MARK.search(value):
            entry["gift"] = True
        # 减免：客户已付/抵扣，挪进「实收」段落（纸面红色负数扣减行）
        target = section
        if DEDUCT_MARK.search(item) or DEDUCT_MARK.search(value):
            target = "extra_paid"
        data[target].append(entry)
    return data


# ---------- 核算 ----------


def floor_amount(value: float) -> float:
    """「您今日需付」展示金额：截尾到元，小数固定 .00（铁律，淇淇 2026-10-02 指定）。"""
    return math.floor(value + 1e-6)


def _sum(entries, currency, skip_nonpayable: bool = False):
    total = 0.0
    for e in entries:
        if e.get("currency") != currency:
            continue
        # 赠送/已付项照显示金额，但不进任何合计：
        # 赠送＝公司承担；已付＝客户已付过，均只是纸面列示（2026-11-27）
        if skip_nonpayable and (e.get("gift") or e.get("paid")):
            continue
        total += float(e.get("amount", 0))
    return total


def normalize_currency(data: dict, warnings: list) -> dict:
    """总价币种自动纠偏：总价写错币种是最常见的人工录入错误。

    判据：总价金额与「已收+未收」在同一币种下对不上，但与另一币种的
    等值合计精确吻合时，按后者重标总价币种，并把警告写进输出。
    """
    total = data.get("contract_total") or []
    entries = list(data.get("contract_paid") or []) + list(data.get("contract_unpaid") or [])
    if len(total) != 1 or not entries:
        return data
    head = total[0]
    declared = head.get("currency", "HKD")
    amount = float(head.get("amount", 0))

    def native_sum(entries, cur):
        s = 0.0
        for e in entries:
            ecur = e.get("currency", "HKD")
            if ecur == cur:
                s += float(e.get("amount", 0))
            else:
                key = "hkd_equiv" if cur == "HKD" else "cny_equiv"
                if e.get(key):
                    s += float(e[key])
        return s

    if abs(amount - native_sum(entries, declared)) <= 1.0:
        return data  # 原口径自洽，不动

    other = "CNY" if declared == "HKD" else "HKD"
    if abs(amount - native_sum(entries, other)) <= 1.0:
        head["currency"] = other
        head["hkd_equiv" if other == "CNY" else "cny_equiv"] = native_sum(entries, declared)
        warnings.append(
            f"總價金額與「已收+未收」在{declared}下對不上，但與{other}等值合計吻合，"
            f"已自動按{CUR_NAME[other]} {amount:,.2f} 計價核算（如需改回請明確告知）。"
        )
    return data


def derive_rate_from_equiv(data: dict):
    """用户没给汇率、但给了某笔款项的双币等值时，反推 1 CNY = ? HKD。

    该比率仅是基准比率；按铁律，应收折算另乘 ×1.01（apply_101 默认 true），负净额按实汇率足额折。
    """
    ratios = []
    for key in ("contract_total", "contract_paid", "contract_unpaid", "extra_fees"):
        for e in data.get(key) or []:
            cur = e.get("currency", "HKD")
            try:
                amount = float(e.get("amount", 0))
            except (TypeError, ValueError):
                continue
            if not amount:
                continue
            if cur == "CNY" and e.get("hkd_equiv"):
                ratios.append(float(e["hkd_equiv"]) / amount)
            elif cur == "HKD" and e.get("cny_equiv"):
                ratios.append(amount / float(e["cny_equiv"]))
    if not ratios:
        return None
    return sum(ratios) / len(ratios)


def build_spec(data: dict) -> tuple:
    """结算类型（收定金/收第二期款/收尾款…）只作纸面显示，不参与收款范围筛选：
    未收区填的就是本次要收的钱，今日需付＝未收各行合计（业务定稿 2026-11-15）。"""
    warnings: list[str] = []
    data = normalize_currency(data, warnings)
    rate = dict(data.get("rate") or {})
    cny_to_hkd = rate.get("cny_to_hkd")
    hkd_to_cny = rate.get("hkd_to_cny")
    if not cny_to_hkd and not hkd_to_cny:
        derived = derive_rate_from_equiv(data)
        if derived:
            cny_to_hkd = derived
            hkd_to_cny = 1 / derived
            rate.setdefault("basis", "contract")
            rate.setdefault("apply_101", True)  # 铁律：应收折算 ×1.01；负净额（往外掏）足额折
            rate["derived_from_equiv"] = True
    if cny_to_hkd and hkd_to_cny and abs(cny_to_hkd * hkd_to_cny - 1) > 0.0005:
        warnings.append(
            f"双向汇率不互为倒数（1 CNY→{cny_to_hkd} HKD，1 HKD→{hkd_to_cny} CNY），"
            "已按 1 CNY 对 HKD 的基准汇率取倒数使用。"
        )
        hkd_to_cny = 1 / cny_to_hkd
    elif cny_to_hkd:
        hkd_to_cny = 1 / cny_to_hkd
    elif hkd_to_cny:
        cny_to_hkd = 1 / hkd_to_cny

    rows_by_cur: dict = {"CNY": [], "HKD": []}

    def push(currency, item, amount, status="normal", blank=False, block="extra"):
        row = {"item": item, "amount": float(amount), "status": status, "block": block}
        if blank:
            row["blank"] = True   # 模板稿行：渲染层金额与分位栏留白
        rows_by_cur.setdefault(currency, []).append(row)

    for e in data.get("contract_total", []):
        push(e.get("currency", "HKD"), e.get("item", ""), abs(float(e.get("amount", 0))),
             blank=bool(e.get("blank")), block="contract")
    for e in data.get("contract_paid", []):
        # 纸面已有「減：」前缀，项目名里的（已收）/（已付）标记剥掉免得重复
        item = str(e.get("item", "") or "")
        for mark in ("（已收）", "（已付）", "(已收)", "(已付)"):
            item = item.replace(mark, "")
        push(e.get("currency", "HKD"), item,
             -abs(float(e.get("amount", 0))), "paid", blank=bool(e.get("blank")), block="contract")

    due = {"CNY": 0.0, "HKD": 0.0}
    unpaid_face = {"CNY": 0.0, "HKD": 0.0}
    # 计入今日的未收款：原币合计，以及另一个币种下的等值（用户明确给出等值时优先采用）
    unpaid_native = {"CNY": 0.0, "HKD": 0.0}
    unpaid_equiv = {"CNY": 0.0, "HKD": 0.0}
    apply_101 = rate.get("apply_101", True)
    factor = 1.01 if apply_101 else 1.0
    has_unpaid = bool(data.get("contract_unpaid"))
    for e in data.get("contract_unpaid", []):
        currency = e.get("currency", "CNY")
        amount = float(e.get("amount", 0))
        unpaid_face[currency] += amount
        status = e.get("status", "today")
        # 下次收款属于收款安排，不是本次应收；已收是事实扣减，都不计入今日需付
        counts_today = status not in ("next", "paid")
        mark = {"today": "today", "next": "next", "paid": "paid"}.get(status, "today")
        # rules.md 71/72/73：同一笔款项只在原币种明细里列示一次；
        # 跨币种等值只进备注和「您今日需付」的另一个口径，不另开明细行。
        push(currency, e.get("item", ""), amount, mark, blank=bool(e.get("blank")), block="contract")
        if not counts_today:
            continue
        due[currency] += amount
        unpaid_native[currency] += amount
        # rules.md 124：用户已直接给出最终等值金额时以该金额为准，不重复折算
        if currency == "CNY":
            if e.get("hkd_equiv"):
                unpaid_equiv["HKD"] += float(e["hkd_equiv"])
            else:
                # 同一原则：应收（正数）折算加手续费，负数异常数据足额折
                unpaid_equiv["HKD"] += amount * (cny_to_hkd or 0.0) * (factor if amount > 0 else 1.0)
        elif e.get("cny_equiv"):
            unpaid_equiv["CNY"] += float(e["cny_equiv"])
        else:
            unpaid_equiv["CNY"] += amount * (hkd_to_cny or 0.0) * (factor if amount > 0 else 1.0)

    for e in data.get("extra_fees", []):
        # 赠送/已付项：明细行照原价列示，但不计入合同外应收合计。
        # 纸面已有标签（render 按 status 画），项目名里的标记后缀剥掉免得重复。
        # 两者互斥；万一脏数据同时为真，赠送优先，避免一行出两个标签。
        item = str(e.get("item", "") or "")
        mark = "gift" if e.get("gift") else ("settled" if e.get("paid") else "normal")
        marks = ("（赠送）", "（贈送）", "(赠送)", "(贈送)", "（不计入应收）", "（不計入應收）")
        if mark == "settled":
            marks += ("（已付）", "(已付)")
        for suffix in marks:
            item = item.replace(suffix, "")
        push(e.get("currency", "HKD"), item, abs(float(e.get("amount", 0))),
             mark, blank=bool(e.get("blank")), block="extra")
    for e in data.get("extra_paid", []):
        item = str(e.get("item", "") or "")
        for mark in ("（减免）", "（減免）", "(减免)", "(減免)", "（已收）", "（已付）"):
            item = item.replace(mark, "")
        push(e.get("currency", "HKD"), item,
             -abs(float(e.get("amount", 0))), "paid", blank=bool(e.get("blank")), block="extra")
    # 铁律（淇淇 2026-10-10 严厉纠正）：【严禁】把不同币种的钱直接相加减。
    # 客户垫付港币现金要抵扣人民币尾款，必须先把港币按汇率折成人民币再减。
    # 曾经的 face_offset「面值直减」开关会算出「¥178,000 − $5,000 = ¥173,000」这种
    # 荒唐结果（凭空少收 736 元），已**永久禁用**；遇到旧数据带这个标记一律忽略并报警。
    face_hkd = 0.0
    face_cny = 0.0
    if any(e.get("face_offset") for e in (data.get("extra_paid") or [])):
        warnings.append(
            "已忽略 face_offset（面值直减）：跨币种抵扣必须先把港币按汇率折成人民币再减，"
            "直接拿人民币减港币属严重错误，本单已按汇率折算处理。"
        )
    face_mode = False

    # 下次需付按币种的金额（主币原数；给了另一币等值也记上）。它只是不进今日需付，
    # 钱本身仍是未收的一部分——尾款对账时与本次未收一并计算，否则填了下次需付的
    # 正常单会被误报「对账不一致」（2026-12-05 用户要求清理不合逻辑的提示）。只影响提示，不碰任何金额。
    np_face: dict = {}
    np_src = data.get("next_pay") if isinstance(data.get("next_pay"), dict) else {}
    try:
        np_src_amount = abs(float(np_src.get("amount", 0) or 0))
    except (TypeError, ValueError):
        np_src_amount = 0.0
    if np_src_amount > 0.005:
        np_src_cur = np_src.get("currency") if np_src.get("currency") in ("CNY", "HKD") else "CNY"
        np_face[np_src_cur] = np_src_amount
        try:
            np_src_equiv = float(np_src.get("hkd_equiv" if np_src_cur == "CNY" else "cny_equiv"))
        except (TypeError, ValueError):
            np_src_equiv = 0.0
        if np_src_equiv:
            np_face["HKD" if np_src_cur == "CNY" else "CNY"] = np_src_equiv

    for currency in CUR_ORDER:
        # 赠送/已付项只上纸面、不进合计
        extra_balance = (_sum(data.get("extra_fees", []), currency, skip_nonpayable=True)
                         - _sum(data.get("extra_paid", []), currency))
        if not has_unpaid:
            contract_balance = _sum(data.get("contract_total", []), currency) - _sum(
                data.get("contract_paid", []), currency)
            due[currency] += contract_balance
        due[currency] += extra_balance
        # 面值抵扣是淇淇指定的正常做法，不算异常，不再报警
        if extra_balance < -0.01 and not face_mode:
            warnings.append(
                f"{CUR_NAME[currency]}合同外杂费应收 "
                f"{_sum(data.get('extra_fees', []), currency, skip_nonpayable=True):,.2f}，"
                f"客户已付 {_sum(data.get('extra_paid', []), currency):,.2f}，"
                f"差额 {extra_balance:,.2f} 已作抵扣（客户垫付／预付现金），请核对。"
            )
        if has_unpaid:
            total = _sum(data.get("contract_total", []), currency)
            paid = _sum(data.get("contract_paid", []), currency)
            np_face_cur = np_face.get(currency, 0.0)
            if total and paid and abs(total - paid - unpaid_face[currency] - np_face_cur) > 0.01:
                np_txt = f"（另下次需付 {np_face_cur:,.2f}）" if np_face_cur else ""
                warnings.append(
                    f"{CUR_NAME[currency]}尾款对账不一致：合同总价减已收 = "
                    f"{total - paid:,.2f}，但合同内未收合计 = {unpaid_face[currency]:,.2f}{np_txt}。"
                )

    currencies = [c for c in CUR_ORDER if rows_by_cur.get(c)]
    is_renew_biz = "续期" in str(data.get("business") or "")
    if not currencies:
        raise ValueError("没有任何带币种的明细，无法核算。")
    due_currencies = [c for c in currencies if abs(due.get(c, 0.0)) > 0.005] or currencies

    sections = [{"currency": c, "label": CUR_LABEL[c], "rows": rows_by_cur[c]} for c in currencies]

    # 今日需付：rules.md 67-69，涉及多币种时汇总区并列两个付款口径
    today_pay = {}
    selfcheck = {}
    hkd_ref = False
    if len(currencies) == 1:
        c = currencies[0]
        today_pay = {("cny" if c == "CNY" else "hkd"):
                     f"{CUR_SYMBOL[c]} {floor_amount(due[c]):,.2f}"}
        # 全港币单并列人民币参考口径，港币在前（2026-12-02 用户拍板全部业务统一；
        # 原本只有续期收费有，2026-11-18）。折算照全系统标准：正净额（要收的钱）
        # 换算加 1%（静默），负净额足额折不收手续费；无汇率时只出单口径不硬算。
        if c == "HKD" and hkd_to_cny:
            cv = due["HKD"] * hkd_to_cny * (factor if due["HKD"] > 0 else 1.0)
            today_pay["cny"] = f"¥ {floor_amount(cv):,.2f}"
            hkd_ref = True
        # 全人民币单并列港币参考口径（2026-12-05 用户要求补齐，与全港币单对称）。
        # 算法就是混合单港币口径那一条、原样搬用，不另立公式：本次要收的款项行里
        # 带了港币数的照用（表单 HK$ 框的数），没带的和合同外人民币费用按当日汇率 ×1.01；
        # 往外掏的（净额为负）按实际汇率足额折。人民币仍是主币种、排左槽。
        if c == "CNY" and cny_to_hkd:
            extra_cny = due["CNY"] - unpaid_native["CNY"]
            cny_fold = factor if extra_cny > 0 else 1.0
            hv = unpaid_equiv["HKD"] + extra_cny * cny_to_hkd * cny_fold
            today_pay["hkd"] = f"$ {floor_amount(hv):,.2f}"
    else:
        if not cny_to_hkd:
            warnings.append(
                "缺少汇率：本单涉及双币种，但未提供合同签订日或合同汇率。"
                "按规则不得默认使用操作日实时汇率，请先向用户索取。"
            )
            cny_to_hkd = 0.0
            hkd_to_cny = 0.0
        # rules.md 67-69：并列两个付款口径
        # 汇总顺序（2026-10-13 用户定稿）：同币种先各自加减出净额（赠送完全不参与），
        # 再只对净额做跨币种折算。折算手续费（静默，单据不出现字样）只加在「要收的钱」上：
        # 被折净额为正 ×1.01；净额为负（减免/多付，往外掏）按实际汇率足额折算，不收手续费。
        other_cny = due.get("CNY", 0.0) - unpaid_native["CNY"]
        other_hkd = due.get("HKD", 0.0) - unpaid_native["HKD"]
        cny_fold_factor = factor if other_hkd + face_hkd > 0 else 1.0
        cny_total = (other_cny + (other_hkd + face_hkd) * hkd_to_cny * cny_fold_factor - face_hkd
                     + unpaid_native["CNY"] + unpaid_equiv["CNY"])
        # 铁律（淇淇 2026-10-10 澄清）：汇率【分部分】套用，不能一刀切——
        #   ① 合同内款项（总价 / 定金 / 二期款 / 尾款）＝合同签订日的折算金额：
        #      用户已经给了双币等值，就是合同白纸黑字写明的，原样取用，
        #      严禁再按制作当日汇率重新折算（许兰坛教训：¥178,000 的合同等值
        #      是 $210,044，重折会算成 $208,7xx，跟合同对不上）。
        #   ② 合同外杂费 / 政府收费＝制作当天的百度实时汇率折算 × 1.01。
        #   ③ 既无合同也无等值、只有总金额时，全部按当天汇率算。
        # 因此人民币、港币两个口径不再强行互相验算（合同等值本就是签订日汇率），
        # 但自检必须把「合同内 / 合同外」两部分金额摊开打印，方便人眼核对。
        contract_hkd = unpaid_native["HKD"] + unpaid_equiv["HKD"]
        hkd_fold_factor = factor if other_cny - face_cny > 0 else 1.0
        extra_hkd = other_hkd + (other_cny - face_cny) * cny_to_hkd * hkd_fold_factor - face_cny
        hkd_total = contract_hkd + extra_hkd
        cny_shown = floor_amount(cny_total)
        today_pay = {
            "cny": f"¥ {cny_shown:,.2f}",
            "hkd": f"$ {floor_amount(hkd_total):,.2f}",
        }
        # 参考值：若整单都按当天汇率折算会是多少，只做提示不做断言。
        # 走面值抵扣时两口径本来就是各自直减，互验没有意义，不再提示。
        ref_hkd = cny_shown * cny_to_hkd * factor
        drift = 0.0 if face_mode else abs(floor_amount(hkd_total) - floor_amount(ref_hkd))
        selfcheck = {
            "cny_used": cny_shown,
            "cny_exact": round(cny_total, 2),
            "hkd_used": floor_amount(hkd_total),
            "hkd_exact": round(hkd_total, 2),
            "cny_to_hkd": cny_to_hkd,
            "factor": factor,
            "contract_part_hkd": round(contract_hkd, 2),
            "extra_part_hkd": round(extra_hkd, 2),
            "ref_all_today_hkd": floor_amount(ref_hkd),
            "expr": (f"合同内 ${contract_hkd:,.2f}（合同等值，不重折）"
                     f" ＋ 合同外 ${extra_hkd:,.2f}（当日汇率 {cny_to_hkd}）"
                     f" = ${hkd_total:,.2f}"),
            "ok": drift <= 1.0,
            "face_mode": face_mode,
            "verdict": ("客户垫付现金按面值直减，两个口径各自抵扣 ✓" if face_mode
                        else ("合同内已按合同等值取用 ✓" if drift > 1.0
                              else "合同内与当日汇率两口径一致 ✓")),
        }
        # 「合同内等值 vs 整单按当日重折」差异不进 warnings（用户 2026-10-12 确认删除）：
        # 该差异是"等值为准、不重折"铁律的必然结果，对错误零检出能力；
        # 分解式仍在 selfcheck.expr，供图下方小字核对。

    # 黄条是否并列了另一币种的参考数（金额全为 0 时服务端不画黄条，不算）
    bar_has_ref = len(today_pay) > 1 and any(
        not re.fullmatch(r"[¥$]\s*0\.00", v) for v in today_pay.values())

    # 备注（淇淇 2026-10-14 定稿，取代 2026-10-09「只列本次应收＋缺等值现折」旧规）：
    # 合同内款项（总价→已收→未收）全数列出，金额币种照用户输入原样——
    # 给了等值写 ¥/$ 成对，没给等值只写原币，【严禁】按当天汇率现折。
    # 2026-10-18 业务定稿追加：合同外人民币杂费（非赠送）列在合同款项之后，
    # 只给人民币的按出单时实时汇率×1.01 补港币等值展示（与港币口径对人民币
    # 杂费的折算同式，展示值即今日需付里实际计入的那笔）；港币杂费/赠送/减免
    # 照旧不进备注。纯展示字符串，不写回 data、不参与任何核算。
    def _entry_pair(e) -> str:
        amount = abs(float(e.get("amount", 0) or 0))
        if e.get("currency", "CNY") == "HKD":
            main = f"${amount:,.2f}"
            return f"{main} / ¥{float(e['cny_equiv']):,.2f}" if e.get("cny_equiv") else main
        main = f"¥{amount:,.2f}"
        return f"{main} / ${float(e['hkd_equiv']):,.2f}" if e.get("hkd_equiv") else main

    items: list = []
    for group, suffix in (("contract_total", ""), ("contract_paid", "（已收）"),
                          ("contract_unpaid", "")):
        for e in data.get(group) or []:
            if abs(float(e.get("amount", 0) or 0)) <= 0.005:
                continue
            name = str(e.get("item", "") or "") or "款項"
            for mark in ("（已收）", "（已付）", "(已收)", "(已付)",
                         "（应收）", "（應收）", "(应收)", "(應收)"):
                name = name.replace(mark, "")
            status_mark = {"next": "（下次收款）", "paid": "（已收）"}.get(
                str(e.get("status", "today")), "")
            items.append(f"{name}為 {_entry_pair(e)}{suffix or status_mark}")
    for e in data.get("extra_fees") or []:
        if e.get("gift") or e.get("currency", "HKD") != "CNY":
            continue
        amount = abs(float(e.get("amount", 0) or 0))
        if amount <= 0.005:
            continue
        name = str(e.get("item", "") or "") or "款項"
        for mark in ("（赠送）", "（贈送）", "(赠送)", "(贈送)",
                     "（不计入应收）", "（不計入應收）"):
            name = name.replace(mark, "")
        pair = f"¥{amount:,.2f}"
        if e.get("hkd_equiv"):
            pair += f" / ${float(e['hkd_equiv']):,.2f}"
        elif cny_to_hkd:
            pair += f" / ${amount * cny_to_hkd * factor:,.2f}"
        items.append(f"{name}為 {pair}")
    bits = ["，".join(items) + "。"] if items else []

    note = data.get("note")
    if note is None:
        # 括号注（日期+来源）拼出来是空的就不画括号，避免纸面出现「（）」
        def _rate_tail() -> str:
            if rate.get("basis") == "contract":
                meta = "合同簽訂日"
            else:
                meta = f"{rate.get('date') or ''}{rate.get('source') or ''}"
            body = f"匯率 1 CNY = {cny_to_hkd} HKD"
            return body + (f"（{meta}）。" if meta else "。")
        if bits:
            if rate.get("basis") == "contract":
                tail = "匯率核算以合同簽訂日為標準。"
            else:
                tail = _rate_tail()
            note = "".join(bits) + tail
        elif (len(due_currencies) > 1 or bar_has_ref) and cny_to_hkd:
            # 内部仍按 ×1.01 计算，但单据备注不得出现该字样（淇淇 2026-10-02 指定）。
            # 黄条印了换算出来的另一种货币，就得印出所用汇率，看单的人才知道那个数怎么来的
            note = _rate_tail()
        else:
            note = None

    amount_note = data.get("amount_note")
    # 有赠送/已付行时备注里点明性质（纸面标签，客户一眼分清收不收钱）
    has_gift = any(e.get("gift") for e in data.get("extra_fees") or [])
    has_paid = any(e.get("paid") and not e.get("gift") for e in data.get("extra_fees") or [])
    if amount_note is None:
        gift_clause = "贈送項目由本公司承擔，僅列示價值、不計入應收；" if has_gift else ""
        paid_clause = "已付項目為客戶已付款項，僅列示價值、不重複收取；" if has_paid else ""
        # 「哪一边是参考数」：混合单与全人民币单都是港币那一边，全港币单则是人民币那一边
        # （2026-12-05 理顺：全港币单原先也写「港幣等值僅作匯算參考」，可港币正是本单的记账币种）
        own_cur = currencies[0] if len(currencies) == 1 else "CNY"
        ref_name = CUR_NAME["HKD" if own_cur == "CNY" else "CNY"]
        if bits:
            amount_note = (f"{gift_clause}{paid_clause}負數表示已付款或扣減。人民幣與港幣分開核算，"
                           f"{ref_name}等值僅作匯算參考，明細行只列示一次。")
        elif len(currencies) == 1:
            if bar_has_ref:
                # 黄条并列了另一币种的参考数：写明那个数只是参考；
                # 「無需進行跨幣種換算」与纸面自相矛盾，不能出现
                amount_note = (f"{gift_clause}{paid_clause}本單全部款項均為{CUR_NAME[currencies[0]]}，"
                               f"{ref_name}等值僅作匯算參考。")
            else:
                amount_note = (f"{gift_clause}{paid_clause}本單全部款項均為{CUR_NAME[currencies[0]]}，"
                               "無需進行跨幣種換算。")
        else:
            amount_note = (f"{gift_clause}{paid_clause}負數表示已付款或扣減。"
                           "人民幣與港幣分開核算，港幣總額已按上述匯率折算。")

    # 基本资料
    group = data.get("group", "")
    # 客户不再回落群名（2026-11-16 业务反馈）：群名填了客户空，纸面两格曾显示同一个
    # 群名，客户后来再改还得手动擦——缺就是缺，不代填
    customer = str(data.get("customer", "") or "").strip()
    # 抬头第二行标签按业务类型定（2026-11-15）：车辆买卖业务一律「購買車輛」，
    # 哪怕车辆信息还没填——不能因为空值回落成「申請口岸」，业务切了标签就要跟着切。
    # 高才移民（2026-11-16）无口岸/车辆：第二行显示「業務：高才移民」
    biz_text = str(data.get("business") or "")
    is_vehicle_biz = bool(data.get("vehicle")) or "买卖" in biz_text
    is_gaocai_biz = "高才" in biz_text or "移民" in biz_text
    if is_renew_biz:
        # 续期收费（2026-11-18 定稿）：紙面「業務」=续期收费，「結算類型」=下拉所选类型；
        # 纯港币单备注整行不画（「本單全部款項均為港幣」句她定稿不合适）；
        # 出现人民币行后备注恢复标准枚举+汇率句（今日需付已并列两口径）
        second_label, second_value = "業務", "续期收费"
        settle_shown = str(data.get("renew_type") or "").strip()
        if currencies == ["HKD"]:
            note = None
            # 2026-11-22 / 11-27：有赠送/已付项时必须点明「只展示、不收钱」，
            # 只出这些说明，不把「本單全部款項均為港幣」那句带回来
            mark_notes = []
            if has_gift:
                mark_notes.append("贈送項目由本公司承擔，僅列示價值、不計入應收")
            if has_paid:
                mark_notes.append("已付項目為客戶已付款項，僅列示價值、不重複收取")
            amount_note = ("；".join(mark_notes) + "。") if mark_notes else None
    elif is_gaocai_biz:
        second_label, second_value = "業務", "高才移民"
    elif is_vehicle_biz:
        second_label, second_value = "購買車輛", data.get("vehicle") or ""
    else:
        second_label, second_value = "申請口岸", data.get("port") or ""
    meta = [
        ["客戶名稱", customer, "群名", group],
        [second_label, second_value, "結算類型",
         settle_shown if is_renew_biz else data.get("settle_type", "")],
    ]

    # 下次需付（2026-11-17）：收定金/第二期时顺带写明下一期金额。纯展示——
    # 不进今日需付、不进任何合计与备注句；手填多少写多少，缺等值边不代折
    # （前端联动已按抬头汇率补齐另一边，到引擎即所见即所得）。
    # 2026-12-05 起上纸为表格里的正式一行（见下方 np_row），不再是黄条下的独立窄条。
    np = data.get("next_pay") if isinstance(data.get("next_pay"), dict) else {}
    np_spec = None
    try:
        np_amount = abs(float(np.get("amount", 0) or 0))
    except (TypeError, ValueError):
        np_amount = 0.0
    if np_amount > 0.005:
        np_cur = np.get("currency") if np.get("currency") in ("CNY", "HKD") else "CNY"
        np_spec = {"label": str(np.get("item") or "").strip() or "下次需付",
                   "cny": f"¥ {np_amount:,.2f}" if np_cur == "CNY" else None,
                   "hkd": f"$ {np_amount:,.2f}" if np_cur == "HKD" else None}
        for k, cur in (("cny_equiv", "CNY"), ("hkd_equiv", "HKD")):
            if np_spec[cur.lower()] is not None:
                continue
            try:
                v = float(np.get(k))
            except (TypeError, ValueError):
                v = None
            if v:
                np_spec[cur.lower()] = f"{'¥' if cur == 'CNY' else '$'} {v:,.2f}"
    if np_spec:
        # 下次需付上纸＝表格里的正式一行（2026-12-05 用户定稿，取代黄条下的灰色窄条）：
        # 接着前面的序号排，两种货币都显示。纯展示行——和窄条一样不进今日需付、
        # 合计、备注与尾款对账，加在所有核算完成之后，对数字零影响。
        # 落在主币种那条带的末尾；整单没有该币种的行时才另起一条带。
        np_row = {"item": np_spec["label"], "amount": np_amount, "status": "next", "block": "next",
                  "display": np_spec["cny"] if np_cur == "CNY" else np_spec["hkd"], "next_pay": True}
        if np_spec["cny"] and np_spec["hkd"]:
            np_row["equiv"] = np_spec["hkd"] if np_cur == "CNY" else np_spec["cny"]
        np_band = next((s for s in sections if s["currency"] == np_cur), None)
        if np_band is None:
            sections.append({"currency": np_cur, "label": CUR_LABEL[np_cur], "rows": [np_row]})
        else:
            np_band["rows"].append(np_row)

    filename = data.get("filename")
    if not filename:
        date_digits = re.sub(r"[^0-9]", "", data.get("date_iso") or "")
        if not date_digits:
            m = re.search(r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日",
                          data.get("date", ""))
            date_digits = (f"{m.group(1)}{int(m.group(2)):02d}{int(m.group(3)):02d}"
                           if m else re.sub(r"[^0-9]", "", data.get("date", "")))
        suffix = f"_{date_digits}" if date_digits else ""
        filename = (f"{data.get('customer') or group}_"
                    f"{data.get('settle_type', '结算')}结算单{suffix}")

    spec = {
        "filename": filename + ("" if filename.lower().endswith(".pdf") else ".pdf"),
        "title": data.get("title", "收款結算單"),
        "subtitle": data.get("subtitle", "SETTLEMENT STATEMENT"),
        "date": data.get("date", ""),
        "meta": meta,
        "sections": sections,
        "note": note,
        "today_pay": today_pay,
        "amount_note": amount_note,
        "note_hidden": is_renew_biz and currencies == ["HKD"] and not has_gift and not has_paid,
        # 港币排左槽的只有两种：续期收费里出现港币行的单、全港币单。全人民币单即使续期也是人民币在左
        "today_hkd_first": (is_renew_biz and "HKD" in currencies) or hkd_ref,
    }
    if data.get("overrides"):
        spec["overrides"] = data["overrides"]
    if data.get("today_sep") is not None:
        spec["today_sep"] = str(data["today_sep"])
    else:
        # 铁律：并列两个付款口径时，两个金额之间必须用 "/" 分隔
        spec["today_sep"] = "/" if ("cny" in today_pay and "hkd" in today_pay) else ""

    detail = {
        "currencies": currencies,
        "due_by_currency": {c: round(due.get(c, 0.0), 2) for c in currencies},
        "today_pay": today_pay,
        "selfcheck": selfcheck,
        "rate": {"cny_to_hkd": cny_to_hkd, "hkd_to_cny": hkd_to_cny,
                 "date": rate.get("date"), "source": rate.get("source"),
                 "basis": rate.get("basis")},
        "warnings": warnings,
    }
    return spec, detail


def main() -> int:
    parser = argparse.ArgumentParser(description="收款结算单核算引擎")
    parser.add_argument("--input", help="业务结构化 JSON")
    parser.add_argument("--text", help="按标准段落书写的业务文本")
    parser.add_argument("--out", help="spec JSON 输出路径，默认 stdout")
    args = parser.parse_args()

    if args.text:
        data = parse_text(Path(args.text).read_text(encoding="utf-8"))
    elif args.input:
        data = json.loads(Path(args.input).read_text(encoding="utf-8"))
    else:
        data = json.loads(sys.stdin.read())

    spec, detail = build_spec(data)
    payload = {"spec": spec, "detail": detail}
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    print(text)
    return 1 if any("缺少汇率" in w or "对账不一致" in w for w in detail["warnings"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
