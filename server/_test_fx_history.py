# -*- coding: utf-8 -*-
"""历史汇率 · 永久保留 + 日历可选范围 离线回归（2026-12-05）。

钉住的口径（她定稿）：
  - 快照永久保留，不再只留最近 10 天；
  - 可选范围起点＝现存最早一条快照；再往前无记录不可选；
  - 周末/节假日沿用 ≤该日最近一条快照（主流做法，引擎既有行为，计算不动）；
  - 未来日期 / 乱传日期串一律拒绝；
  - /rate/dates 给出全部快照 + first_day + today，供日历渲染。

隔离：库落临时目录，不碰真实数据；汇率源打桩不联网。"""
import sys, io, os, json, datetime, tempfile, shutil
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

TMP = os.path.join(tempfile.gettempdir(), "fx_history_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store
store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP
store.init()

from fastapi import HTTPException
from engine import fx
from settlement import service as svc
from api import routes

FAIL = []
def check(cond, msg):
    print(("ok  " if cond else "FAIL ") + msg)
    if not cond: FAIL.append(msg)

def status(fn):
    try:
        fn()
    except HTTPException as ex:
        return ex.status_code
    except fx.FXError:
        return "FXError"
    return None

def put(day, hkd_cny):          # hkd_cny：HKD→CNY 原始汇率；对外展示用倒数 CNY→HKD
    store.fx_daily_put("HKD", "CNY", day, hkd_cny, "stub")

def cny_hkd(hkd_cny):
    return round(1 / hkd_cny, 5)

# ---------- 0) 起步：没有任何快照 ----------
check(store.fx_daily_first_day("HKD", "CNY") == "", "无快照：first_day 为空")
check(svc.rate_dates() == [], "无快照：日期列表为空")
d = routes.settlement_rate_dates()
check(d == {"days": [], "first_day": "", "today": datetime.date.today().isoformat()},
      "无快照：/rate/dates 三键齐全")
check(status(lambda: svc.rate_for_date("2026-11-20")) == "FXError", "无快照：取任意历史日 → 报错")

# ---------- 1) 永久保留：60 天前的快照写入后不被删 ----------
old = datetime.date.today() - datetime.timedelta(days=60)
put(old.isoformat(), 0.88)
put((old + datetime.timedelta(days=1)).isoformat(), 0.885)
put(datetime.date.today().isoformat(), 0.90)      # 当天（每次写都会触发原「清理旧档」位置）
days = store.fx_daily_dates("HKD", "CNY")
check(old.isoformat() in days and len(days) == 3, f"60 天前的快照仍在（共 {len(days)} 条）")

# ---------- 2) 可选范围起点＝现存最早一条快照 ----------
check(store.fx_daily_first_day("HKD", "CNY") == old.isoformat(), "first_day ＝ 最早快照日")
check(routes.settlement_rate_dates()["first_day"] == old.isoformat(), "/rate/dates 带回 first_day")

# ---------- 3) 周末/节假日沿用 ≤该日最近一条（计算不动） ----------
sat = old + datetime.timedelta(days=8)              # 与 old 隔一周，中间无快照
while sat.weekday() not in (5, 6):
    sat += datetime.timedelta(days=1)
r = svc.rate_for_date(sat.isoformat())
check(r["cny_to_hkd"] == cny_hkd(0.885), "无快照的周六：沿用 ≤该日最近一条的汇值")
check(r["date"] == (old + datetime.timedelta(days=1)).isoformat(), "返回的生效日＝实际沿用的那条快照日")
check(r["basis"] == "history" and r["apply_101"] is True, "basis=history、×1.01 加成标记照旧（未动）")
r_today = svc.rate_for_date(datetime.date.today().isoformat())
check(r_today["cny_to_hkd"] == cny_hkd(0.90), "有快照的当天：取当天快照")

# ---------- 4) 起点之前：无记录 → 报错（不静默用别的汇率） ----------
before = old - datetime.timedelta(days=1)
check(status(lambda: svc.rate_for_date(before.isoformat())) == "FXError", "first_day 前一天 → 报错")
check(status(lambda: svc.rate_for_date("2026-01-01")) == "FXError", "更早 → 报错")
try:
    svc.rate_for_date(before.isoformat())
except fx.FXError as ex:
    check(str(old.isoformat()) in str(ex), f"报错文案写明最早可选日期（{ex}）")
else:
    check(False, "应报错")

# ---------- 5) 未来日期 / 乱传日期串：拒绝 ----------
tomorrow = datetime.date.today() + datetime.timedelta(days=1)
check(status(lambda: svc.rate_for_date(tomorrow.isoformat())) == "FXError", "未来日期 → 拒绝")
check(status(lambda: routes.settlement_rate(tomorrow.isoformat())) == 404, "接口层未来日期 → 404")
for bad in ("abc", "2026-13-40", "", "2026-1-5", "'; DROP TABLE fx_daily; --", None):
    check(status(lambda b=bad: svc.rate_for_date(b)) == "FXError", f"非法入参 {bad!r} → 拒绝")
check(len(store.fx_daily_dates("HKD", "CNY")) == 3, "非法入参没有破坏数据（仍 3 条）")

# ---------- 6) 同日多次写：后写覆盖先写；其余快照不受影响 ----------
put(datetime.date.today().isoformat(), 0.91)
check(svc.rate_for_date(datetime.date.today().isoformat())["cny_to_hkd"] == cny_hkd(0.91), "同日后写覆盖先写")
check(len(store.fx_daily_dates("HKD", "CNY")) == 3, "同日覆盖不新增行")
check(store.fx_daily_first_day("HKD", "CNY") == old.isoformat(), "覆盖当天不影响 first_day")

# ---------- 7) 汇值展示口径：/rate/dates 给 CNY→HKD（倒数），与 rate?date= 一致 ----------
lst = {x["day"]: x["cny_to_hkd"] for x in routes.settlement_rate_dates()["days"]}
check(lst[old.isoformat()] == cny_hkd(0.88), "日历用的汇值与接口取值同口径（CNY→HKD 五位）")

# ---------- 8) 跨月不乱：多个月的快照按日升序全量返回 ----------
#    造的日期全部晚于 old（不抢「最早」的位置），只验证跨月排序与条数
base = old.replace(day=15) + datetime.timedelta(days=32)     # old 之后某个月的 15 号
if base > datetime.date.today():
    base = old.replace(day=15) + datetime.timedelta(days=1)
put(base.isoformat(), 0.8881)
put((base + datetime.timedelta(days=31)).isoformat(), 0.8882) if base + datetime.timedelta(days=31) <= datetime.date.today() else None
put((base + datetime.timedelta(days=62)).isoformat(), 0.8883) if base + datetime.timedelta(days=62) <= datetime.date.today() else None
all_days = [x["day"] for x in svc.rate_dates()]
check(all_days == sorted(all_days), "全量快照按日升序")
check(all_days[0] == old.isoformat() and all_days[-1] == datetime.date.today().isoformat(),
      "首条＝最早快照、末条＝今天")
check(store.fx_daily_first_day("HKD", "CNY") == old.isoformat(), "first_day 仍是全局最早")

print()
print("总体:", "全部通过" if not FAIL else f"存在失败 {len(FAIL)} 项")
if FAIL:
    for m in FAIL: print("  -", m)
shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if FAIL else 0)
