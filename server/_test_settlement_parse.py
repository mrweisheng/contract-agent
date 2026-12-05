# -*- coding: utf-8 -*-
"""解析修复单测：等值后缀、段落标题变体、多形态金额。"""
import sys, io, json, os, tempfile
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
# 仓库 2026-11-28 迁到 D:\HUAXING\contract-agent，原先写死的 E:\ 旧路径已不存在；
# 改成跟着本文件走，换机器也不会悄悄 import 到别处的旧引擎
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from settlement import compute, service, render

fails = []
def check(name, cond, got=None):
    if cond:
        print(f"  ✓ {name}")
    else:
        fails.append(name)
        print(f"  ✗ {name}  got={got!r}")

print("== 用户示例全文 ==")
data = service.parse_text(TEXT) if False else None
TEXT = """业务类型：现牌结算单
群名：0906霍荣佳莲塘现牌粤Z5Q19港
客户：霍荣佳
日期：2026年10月10日
口岸：莲塘口岸
结算类型：收尾款

合同内总费用。
总价：¥230000/$271398

合同内已收费用。
合同内已收明细：
定金：58999港币；人民币、港币等值金额：¥50000/$58999（已收）

合同内未收。
车牌尾款：180000人民币；人民币、港币等值金额：¥180000/$212399（应收）

合同外杂费明细。
换车费：5000人民币（应收）
批文卡：260港币（应收）
禁区纸：744港币（应收）
核证本：300港币（应收）
中检验车：790港币（应收）
大陆保险：4819港币（应收）
合同外杂费实收。
港币现金：$5000
"""
data = service.parse_text(TEXT)
paid = data["contract_paid"][0]
check("定金币种=HKD（核心 bug）", paid["currency"] == "HKD", paid)
check("定金 cny_equiv=50000", paid.get("cny_equiv") == 50000, paid)
check("定金无冗余 hkd_equiv", "hkd_equiv" not in paid, paid)
unpaid = data["contract_unpaid"][0]
check("尾款 CNY + hkd_equiv=212399", unpaid["currency"] == "CNY" and unpaid.get("hkd_equiv") == 212399, unpaid)
check("总价双币", data["contract_total"][0]["amount"] == 230000 and data["contract_total"][0].get("hkd_equiv") == 271398)
check("业务类型入档", data.get("business") == "现牌结算单", data.get("business"))
check("杂费 6 笔", len(data["extra_fees"]) == 6, data["extra_fees"])
check("实收 HKD 5000", data["extra_paid"][0]["currency"] == "HKD" and data["extra_paid"][0]["amount"] == 5000)
check("date_iso 补齐", data.get("date_iso") == "20261010", data.get("date_iso"))

print("== 注入系统汇率后核算 ==")
data["rate"] = {"cny_to_hkd": 1.17263, "basis": "today", "source": "实时汇率", "date": "2026-10-12", "apply_101": True}
spec, detail = compute.build_spec(data)
tp = spec["today_pay"]
# 人民币口径 = 尾款 180,000（等值照用）+ 换车费 5,000 + 净港币杂费 1,913×(1/1.17263)×1.01 ≈ 1,647（正净额加 1%，2026-10-13 定稿）
check("人民币口径=186647（正净额折算×1.01）", tp.get("cny") == "¥ 186,647.00", tp)
# 用户给了尾款等值 212399 → 合同内照用；杂费按当天汇率
# extra_hkd = 1913 + 5000*1.17263*1.01 = 7834.78 → hkd = 212399+7834.78 = 220233
check("港币口径=220233（等值照用）", tp.get("hkd") == "$ 220,233.00", tp)
check("无对账误报", not any("对账不一致" in w for w in detail["warnings"]), detail["warnings"])
check("备注含尾款等值对（项目名照抄原文）", "车牌尾款為 ¥180,000.00 / $212,399.00" in (spec.get("note") or ""), spec.get("note"))

print("== 等值段变体 ==")
v = compute.parse_amount("58999港币；人民幣、港幣等值金額：¥50000/$58999")
check("繁体标签", v[0] == 58999 and v[1] == "HKD" and v[3].get("cny_equiv") == 50000, v)
v = compute.parse_amount("50000人民币/58999港币")
check("斜杠双币（港币主）", v[0] == 50000 and v[1] == "CNY" and v[2] == 58999, v)
v = compute.parse_amount("18000")
check("裸数字无币种", v[0] == 18000 and v[1] is None, v)
v = compute.parse_amount("5万港币")
check("万单位", v[0] == 50000 and v[1] == "HKD", v)

print("== 汇率分部分铁律：无等值时走当天汇率 ==")
d2 = service.parse_text("""群名：测试群
客户：测试
日期：2026年10月12日
结算类型：收尾款
合同内总费用。
总价：¥200000/$236000
合同内未收。
车牌尾款：¥100000/$118000（应收）
合同外杂费明细。
批文卡：260港币
""")
d2["rate"] = data["rate"]
spec2, detail2 = compute.build_spec(d2)
# 尾款给了等值 → 港币口径 118000 + 260 = 118260
check("等值原样取用", spec2["today_pay"].get("hkd") == "$ 118,260.00", spec2["today_pay"])

print("== 许兰坛（赠送/减免/已收0）==")
d3 = service.parse_text("""业务类型：现牌结算单
群名：0908许兰坛深圳湾现牌粤ZLT27港
客户：许兰坛
日期：2026年10月9日
口岸：深圳湾口岸
结算类型：收尾款

合同内总费用。
总价：228000人民币

合同内已收费用。
合同内已收明细：
定金：50000人民币（已收）

合同内未收。
车牌尾款：178000人民币；人民币、港币等值金额：¥178000/$210044（应收）

合同外杂费明细。
换车费（赠送）：5000人民币（赠送）（不计入应收）
批文卡（赠送）：260港币（赠送）（不计入应收）
禁区纸（赠送）：744港币（赠送）（不计入应收）
核证本（赠送）：300港币（赠送）（不计入应收）
港币现金：5000港币（减免）
合同外杂费实收。
合同外杂费已收：0
""")
fees = d3["extra_fees"]
check("四笔杂费全 gift", len(fees) == 4 and all(f.get("gift") for f in fees), fees)
check("杂费金额照留", fees and fees[0]["amount"] == 5000 and fees[0]["currency"] == "CNY", fees)
check("减免挪进实收", len(d3["extra_paid"]) == 1 and d3["extra_paid"][0]["item"] == "港币现金"
      and d3["extra_paid"][0]["amount"] == 5000 and d3["extra_paid"][0]["currency"] == "HKD", d3["extra_paid"])
check("已收0段落头", d3["extra_fees"] == fees, d3)
d3["rate"] = {"cny_to_hkd": 1.17263, "hkd_to_cny": 1/1.17263, "basis": "today", "source": "实时汇率", "date": "2026-10-09", "apply_101": True}
spec3, detail3 = compute.build_spec(d3)
tp3 = spec3["today_pay"]
# 负净额足额折（2026-10-13 定稿）：人民币 178000 − 5000×(1/1.17263) = 173,735.76 → 173,736（不加 1%）；
# 港币 210044 − 5000 = 205,044（等值照用，赠送不进算式）
check("人民币口径=173736（赠送不计、负净额足额折）", tp3.get("cny") == "¥ 173,736.00", tp3)
check("港币口径=205044", tp3.get("hkd") == "$ 205,044.00", tp3)
gift_rows = [row for s in spec3["sections"] for row in s["rows"] if row.get("status") == "gift"]
check("赠送行照显示金额", len(gift_rows) == 4 and all(abs(r["amount"]) > 0 for r in gift_rows), gift_rows)
check("赠送行名剥标记（纸面标签接管）", any(r["item"] == "换车费" for r in gift_rows), [r["item"] for r in gift_rows])

print("== 混合正负净额（CNY +10万 / HKD -1万，每边看被折净额正负）==")
d4 = {"contract_total": [{"item": "总价", "amount": 100000, "currency": "CNY", "hkd_equiv": 117224}],
      "contract_unpaid": [{"item": "尾款", "amount": 100000, "currency": "CNY", "hkd_equiv": 117224}],
      "extra_paid": [{"item": "港币现金", "amount": 10000, "currency": "HKD"}],
      "rate": {"cny_to_hkd": 1.17224, "hkd_to_cny": 1/1.17224, "basis": "today",
               "source": "实时汇率", "date": "2026-10-13", "apply_101": True}}
spec4, _ = compute.build_spec(d4)
# 人民币口径 = 100000 − 10000×(1/1.17224)（负净额足额折，不加 1%）= 91,469.37 → floor 91,469
check("负净额折人民币不加1%", spec4["today_pay"].get("cny") == "¥ 91,469.00", spec4["today_pay"])
# 港币口径 = 117224（等值照用）− 10000
check("港币口径=107224", spec4["today_pay"].get("hkd") == "$ 107,224.00", spec4["today_pay"])

print("== 全人民币单今日需付并列港币（2026-12-05）：算法＝混合单港币口径那一条 ==")
RATE5 = {"cny_to_hkd": 1.17441, "hkd_to_cny": 1 / 1.17441, "basis": "today", "source": "实时汇率",
         "date": "2026-12-05", "apply_101": True}
def cny_only(**over):
    d = {"group": "群", "customer": "卢劲松", "date": "2026年12月5日", "port": "深圳湾",
         "settle_type": "装卡通关收尾款", "business": "现牌结算单",
         "contract_total": [{"item": "总价", "amount": 250000, "currency": "CNY", "hkd_equiv": 296465}],
         "contract_paid": [{"item": "定金", "amount": 50000, "currency": "CNY", "hkd_equiv": 59293}],
         "contract_unpaid": [{"item": "已选号收第二期款", "amount": 180000, "currency": "CNY",
                              "hkd_equiv": 213455, "status": "today"}],
         "extra_fees": [], "extra_paid": [], "rate": dict(RATE5)}
    d.update(over)
    return d
s5, dt5 = compute.build_spec(cny_only())
check("黄条并列港币：¥180,000 / $213,455（行里的 HK$ 照用）",
      s5["today_pay"] == {"cny": "¥ 180,000.00", "hkd": "$ 213,455.00"}, s5["today_pay"])
check("人民币在左、中间有 /", s5["today_hkd_first"] is False and s5["today_sep"] == "/",
      (s5["today_hkd_first"], s5["today_sep"]))
check("明细行不变（3 行）", sum(len(s["rows"]) for s in s5["sections"]) == 3)
s5b, _ = compute.build_spec(cny_only(extra_fees=[{"item": "试", "amount": 1, "currency": "HKD"}]))
check("与混合单同一算法：加 1 港币杂费变混合单，港币口径正好多 1",
      s5b["today_pay"].get("hkd") == "$ 213,456.00", s5b["today_pay"])
s5c, _ = compute.build_spec(cny_only(
    contract_unpaid=[{"item": "尾款", "amount": 180000, "currency": "CNY", "status": "today"}]))
# 行里没带港币数：180000×1.17441×1.01 = 213,507.74 → 截尾 213,507（收的钱换算加 1%）
check("没带港币数按当日汇率×1.01", s5c["today_pay"].get("hkd") == "$ 213,507.00", s5c["today_pay"])
s5d, _ = compute.build_spec({"business": "续期收费结算单", "renew_type": "两地牌续期", "settle_type": "杂费结算",
                             "contract_total": [], "contract_paid": [], "contract_unpaid": [],
                             "extra_fees": [{"item": "夹吉费", "amount": 300, "currency": "CNY"}],
                             "extra_paid": [], "rate": dict(RATE5)})
# 300×1.17441×1.01 = 355.85 → 截尾 355
check("续期全人民币：并列且人民币仍在左",
      s5d["today_pay"] == {"cny": "¥ 300.00", "hkd": "$ 355.00"} and s5d["today_hkd_first"] is False,
      (s5d["today_pay"], s5d["today_hkd_first"]))
s5e, _ = compute.build_spec({"business": "续期收费结算单", "renew_type": "两地牌续期", "settle_type": "杂费结算",
                             "contract_total": [], "contract_paid": [], "contract_unpaid": [],
                             "extra_fees": [{"item": "批文卡续期", "amount": 1000, "currency": "HKD"}],
                             "extra_paid": [], "rate": dict(RATE5)})
check("续期全港币：港币仍在左（原行为不变）",
      s5e["today_hkd_first"] is True and s5e["today_pay"]["hkd"] == "$ 1,000.00", s5e["today_pay"])
s5f, _ = compute.build_spec({"business": "现牌结算单", "settle_type": "杂费结算",
                             "contract_total": [], "contract_paid": [], "contract_unpaid": [],
                             "extra_fees": [{"item": "批文卡", "amount": 260, "currency": "HKD"}],
                             "extra_paid": [], "rate": dict(RATE5)})
# 黄条并列了另一币种时，备注不能再写「無需進行跨幣種換算」（自相矛盾），要写明哪个数只是参考
check("黄条并列时备注不说无需换算、写明参考的是谁",
      len(s5f["today_pay"]) == 2 and s5f["amount_note"] == "本單全部款項均為港幣，人民幣等值僅作匯算參考。",
      (s5f["today_pay"], s5f["amount_note"]))

print("== 下次需付：表格里成一行、两币都显示、不进核算（2026-12-05）==")
s6, dt6 = compute.build_spec(cny_only(next_pay={"item": "下次需付款", "amount": 20000, "currency": "CNY",
                                                "hkd_equiv": 23717}))
rows6 = [r for s in s6["sections"] for r in s["rows"]]
nxt = [r for r in rows6 if r.get("next_pay")]
check("成为表格最后一行（序号接着排）", len(nxt) == 1 and rows6[-1] is nxt[0],
      [(r["item"], r.get("status")) for r in rows6])
check("名称与两种货币都在行上",
      nxt and nxt[0]["item"] == "下次需付款" and nxt[0]["display"] == "¥ 20,000.00"
      and nxt[0]["equiv"] == "$ 23,717.00", nxt)
check("不进今日需付（与不带下次需付时逐字相同）",
      s6["today_pay"] == s5["today_pay"] and dt6["due_by_currency"] == dt5["due_by_currency"],
      (s6["today_pay"], dt6["due_by_currency"]))
check("备注不受影响", s6["note"] == s5["note"] and s6["amount_note"] == s5["amount_note"])
check("不再另出独立窄条", "next_pay" not in s6)
s6b, _ = compute.build_spec(cny_only(next_pay={"item": "收尾款", "amount": 20000, "currency": "CNY",
                                               "hkd_equiv": 23717}))
nxtb = [r for s in s6b["sections"] for r in s["rows"] if r.get("next_pay")]
check("名称照填的走", nxtb and nxtb[0]["item"] == "收尾款", nxtb)
s6c, _ = compute.build_spec(cny_only(next_pay={"item": "下次需付款", "amount": 20000, "currency": "CNY"}))
nxtc = [r for s in s6c["sections"] for r in s["rows"] if r.get("next_pay")]
check("只给一种货币：行上只有主币、不代折", nxtc and nxtc[0].get("equiv") is None and nxtc[0]["amount"] == 20000, nxtc)
s6d, dt6d = compute.build_spec(cny_only(next_pay={"item": "下次需付款", "amount": 23717, "currency": "HKD",
                                                  "cny_equiv": 20000}))
check("港币主的下次需付：整单没有港币行时另起一条港币带",
      [s["currency"] for s in s6d["sections"]] == ["CNY", "HKD"]
      and s6d["sections"][1]["rows"][0].get("equiv") == "¥ 20,000.00", s6d["sections"])
check("另起带不改币种判定与今日需付",
      dt6d["currencies"] == ["CNY"] and s6d["today_pay"] == s5["today_pay"],
      (dt6d["currencies"], s6d["today_pay"]))
td = tempfile.mkdtemp()
try:
    from pathlib import Path
    render.register_font()
    lay6 = render.plan_layout(s6)
    r6 = render.Renderer(s6, lay6)
    pdf6 = r6.render(Path(td) / "t.pdf")
    check("带下次需付行的成品能出 PDF、版式不溢出",
          pdf6.exists() and pdf6.stat().st_size > 0 and not any("溢出" in w for w in r6.warnings), r6.warnings)
finally:
    import shutil
    shutil.rmtree(td, ignore_errors=True)   # 只出 PDF 不栅格化：PDFium 句柄不关，Windows 上会把临时目录锁住删不掉

print("== 备注文案与核对提示：不许出现与纸面自相矛盾的说法（2026-12-05）==")
def fee_only(*fees, **head):
    d = {"business": "现牌结算单", "settle_type": "杂费结算", "contract_total": [], "contract_paid": [],
         "contract_unpaid": [], "extra_fees": list(fees), "extra_paid": [], "rate": dict(RATE5)}
    d.update(head)
    return d
s8, _ = compute.build_spec(fee_only(business="港车买卖结算单", settle_type="提车收尾款", vehicle="Toyota Alphard",
    contract_total=[{"item": "总价", "amount": 550000, "currency": "HKD"}],
    contract_paid=[{"item": "定金", "amount": 150000, "currency": "HKD"}],
    contract_unpaid=[{"item": "提车收尾款", "amount": 400000, "currency": "HKD", "status": "today"}]))
# 全港币单：港币是本单的记账币种，参考数是人民币（原先写反成「港幣等值僅作匯算參考」）
check("全港币单口径句：参考的是人民币",
      "人民幣等值僅作匯算參考" in s8["amount_note"] and "港幣等值" not in s8["amount_note"], s8["amount_note"])
s9, _ = compute.build_spec(fee_only({"item": "批文卡", "amount": 260, "currency": "HKD"},
                                    {"item": "禁区纸", "amount": 744, "currency": "HKD"}))
# 只有杂费的全港币单：黄条并列了人民币 → 备注印出所用汇率，口径句写明人民币只是参考
check("只有杂费的全港币单：印出所用汇率", (s9["note"] or "").startswith("匯率 1 CNY = 1.17441 HKD"), s9["note"])
check("…口径句写明人民币只是参考、不说无需换算",
      s9["amount_note"] == "本單全部款項均為港幣，人民幣等值僅作匯算參考。", s9["amount_note"])
check("…黄条港币在前", s9["today_pay"] == {"hkd": "$ 1,004.00", "cny": "¥ 863.00"} and s9["today_hkd_first"] is True,
      (s9["today_pay"], s9["today_hkd_first"]))
GENERIC = "負數表示已付款或扣減。人民幣與港幣分開核算，港幣等值僅作匯算參考，明細行只列示一次。"
check("混合单口径句一字不变", spec["amount_note"] == GENERIC, spec["amount_note"])
check("全人民币单口径句一字不变", s5["amount_note"] == GENERIC, s5["amount_note"])
s13, _ = compute.build_spec(fee_only({"item": "禁区纸", "amount": 744, "currency": "HKD", "gift": True}))
# 只有赠送：今日需付为 0，服务端不画黄条 → 没有「参考数」可说，原句照旧
check("只有赠送（黄条不显示）：仍写无需换算、不印汇率",
      s13["amount_note"] == "贈送項目由本公司承擔，僅列示價值、不計入應收；本單全部款項均為港幣，無需進行跨幣種換算。"
      and s13["note"] is None, (s13["amount_note"], s13["note"]))
# 核对提示：下次需付只是不进今日需付，钱仍是未收的一部分——对得上的不再误报
check("总价−已收 20 万 ＝ 本次 18 万 ＋ 下次 2 万 → 不再误报对账不一致",
      not any("对账不一致" in w for w in dt6["warnings"]), dt6["warnings"])
s10, d10 = compute.build_spec({k: v for k, v in cny_only().items() if k != "next_pay"})
check("没填下次需付、真差 2 万 → 照报", any("对账不一致" in w for w in d10["warnings"]), d10["warnings"])
s11, d11 = compute.build_spec(cny_only(next_pay={"item": "下次需付款", "amount": 5000, "currency": "CNY", "hkd_equiv": 5931}))
check("下次需付补不齐 → 照报，并点明另有下次需付 5,000",
      any("对账不一致" in w and "另下次需付 5,000.00" in w for w in d11["warnings"]), d11["warnings"])
s12, d12 = compute.build_spec(cny_only(next_pay={"item": "下次需付款", "amount": 23717, "currency": "HKD", "cny_equiv": 20000}))
check("下次需付是港币主、带了人民币等值 2 万 → 也算对得上",
      not any("对账不一致" in w for w in d12["warnings"]), d12["warnings"])
check("对账提示的改动不碰金额：今日需付与应收不变",
      s11["today_pay"] == s5["today_pay"] and d11["due_by_currency"] == dt5["due_by_currency"],
      (s11["today_pay"], d11["due_by_currency"]))

print()
print("FAILED:", fails if fails else "无 — 全部通过")
sys.exit(1 if fails else 0)
