# -*- coding: utf-8 -*-
"""结算单每日固定汇率 · 离线回归（2026-12-09 她定稿）。

钉住的口径：
  - 每天 9:30 锁一个价（RETRY_N=10、间隔 20-30s、全败后 30 分钟补拉、缓冲 9:40）；
  - fx_fixed 同日只写一次（DO NOTHING），先到为准，当天价不许被覆盖；
  - 结算取价优先锁定价：当天没锁到沿用 ≤今天最近一条（不拦出单），
    一条都没有退实时（上线第一个 9:30 之前）；
  - 历史选择器两表按生效日合并：新的赢、同日锁定价赢；
  - 手动重试当天已锁定时不外呼、不动值；
  - warn 弹窗条件：failed + 当天 + 过 9:40。

隔离：库落临时目录，不碰真实数据；汇率源打桩不联网；等待注入假 sleep，不真睡。
各用例用不同日期/先清行，互不污染（del_fixed/del_daily 只为测试隔离存在）。"""
import sys, io, os, sqlite3, datetime, tempfile, shutil
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

TMP = os.path.join(tempfile.gettempdir(), "fx_lock_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store
store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP
store.init()

from engine import fx, fx_lock
from settlement import service as svc

FAIL = []
def check(cond, msg):
    print(("ok  " if cond else "FAIL ") + msg)
    if not cond: FAIL.append(msg)

TODAY = datetime.date.today().isoformat()
YDAY = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
D5 = (datetime.date.today() - datetime.timedelta(days=5)).isoformat()
D9 = (datetime.date.today() - datetime.timedelta(days=9)).isoformat()
DA, DB, DC = "2030-01-01", "2030-01-02", "2030-01-03"

def del_fixed(day):
    con = sqlite3.connect(store.DB_PATH)
    with con:
        con.execute("DELETE FROM fx_fixed WHERE base='HKD' AND quote='CNY' AND day=?", (day,))
    con.close()

def del_daily(day):
    con = sqlite3.connect(store.DB_PATH)
    with con:
        con.execute("DELETE FROM fx_daily WHERE base='HKD' AND quote='CNY' AND day=?", (day,))
    con.close()

def reset_state():
    with fx_lock._mutex:
        fx_lock._state.update(day="", status="pending", attempts=0,
                              rate=None, locked_at="", last_error="")

def no_calls(tag=""):
    """打桩：不该被调的外呼，调了就暴露。"""
    calls = []
    def boom():
        calls.append(1)
        raise fx.FXError("不该外呼：" + tag)
    boom.calls = calls
    return boom

def ok_fetch(rate=0.91, source="sina"):
    calls = []
    def good():
        calls.append(1)
        return {"rate": rate, "source": source}
    good.calls = calls
    return good

def fail_fetch(n_fail):
    """前 n_fail 次失败，之后成功（补拉场景；999=一直失败）。"""
    calls = []
    def flaky():
        calls.append(1)
        if len(calls) <= n_fail:
            raise fx.FXError("新浪、腾讯汇率源均不可达")
        return {"rate": 0.92, "source": "tencent"}
    flaky.calls = calls
    return flaky

REAL_GET = fx.get_hkd_cny

# ---------- 0) 规格锚：她定稿的参数不许被静默改 ----------
check(fx_lock.LOCK_HOUR == 9 and fx_lock.LOCK_MINUTE == 30, "锁价时刻＝9:30")
check(fx_lock.RETRY_N == 10, "窗口重试 10 次")
check(fx_lock.RETRY_GAP == (20, 30), "重试间隔 20-30 秒")
check(fx_lock.REPULL_AFTER == 1800, "全败后每 30 分钟补拉")
check(fx_lock.GRACE_AFTER == datetime.time(9, 40), "弹窗缓冲时刻 9:40")

# ---------- 1) fx_fixed 同日 DO NOTHING：先到为准 ----------
store.fx_fixed_put("HKD", "CNY", DA, 0.90, "sina")
store.fx_fixed_put("HKD", "CNY", DA, 0.95, "tencent")   # 同日二次写入必须无效
row = store.fx_fixed_get_le("HKD", "CNY", DA)
check(row["rate"] == 0.90 and row["day"] == DA, "同日二次写入被拒（当天价锁定）")

# ---------- 2) _fetch_lock：成功写库＋状态对齐；当天已有值不外呼 ----------
reset_state()
f = ok_fetch(0.91)
check(fx_lock._fetch_lock(DB, fetch=f), "拉取成功 → True")
row = store.fx_fixed_get_le("HKD", "CNY", DB)
check(row["rate"] == 0.91 and row["source"] == "sina", "锁定价落库")
check(fx_lock.status()["status"] == "locked" and fx_lock.status()["rate"] == 0.91,
      "状态 locked 且带汇值")
g = no_calls("已锁定还外呼")
check(fx_lock._fetch_lock(DB, fetch=g), "当天已有值 → 直接 True")
check(g.calls == [], "当天已有值不再外呼")
check(fx_lock.status()["status"] == "locked", "早退路径状态也对齐 locked")

# ---------- 3) 窗口重试：第 3 次成功 → locked ----------
reset_state()
f3 = fail_fetch(2)
check(fx_lock._lock_sequence(DC, sleep=lambda s: None, fetch=f3) is True,
      "窗口内第 3 次成功")
check(len(f3.calls) == 3, f"共尝试 3 次（实际 {len(f3.calls)}）")
check(fx_lock.status()["status"] == "locked" and fx_lock.status()["day"] == DC,
      "状态 locked 且落在当天")

# ---------- 4) 全败 → failed → 补拉成功 → locked（必须用真实今天，跨天判断看它） ----------
reset_state()
del_fixed(TODAY)
f10 = fail_fetch(11)   # 窗口 10 次全败，补拉第 2 次成功（第 11 次也失败）
pulls = {"n": 0}
def fake_sleep(seconds):
    if seconds == fx_lock.REPULL_AFTER:
        pulls["n"] += 1
check(fx_lock._lock_sequence(TODAY, sleep=fake_sleep, fetch=f10) is True, "全败后补拉成功")
check(len(f10.calls) == fx_lock.RETRY_N + 2, f"尝试次数＝10+2（实际 {len(f10.calls)}）")
check(pulls["n"] == 1, "补拉只睡了一次 30 分钟间隔")
check(fx_lock.status()["status"] == "locked" and fx_lock.status()["day"] == TODAY,
      "补拉成功状态 locked")
check(store.fx_fixed_get_le("HKD", "CNY", TODAY)["rate"] == 0.92, "补拉值落库")

# ---------- 5) 全败且补拉期间跨天 → 放弃，返回 False ----------
reset_state()
del_fixed(TODAY)
real_today = fx_lock._today
state = {"rolled": False}
def rolling_today():
    return TODAY if not state["rolled"] else YDAY
fx_lock._today = rolling_today
falling = fail_fetch(999)
def sleep_roll(seconds):
    if seconds == fx_lock.REPULL_AFTER:
        state["rolled"] = True      # 睡一觉醒来跨天了
try:
    check(fx_lock._lock_sequence(TODAY, sleep=sleep_roll, fetch=falling) is False,
          "跨天仍失败 → 放弃（明天窗口自会再试）")
    check(fx_lock.status()["status"] == "failed", "状态停在 failed")
finally:
    fx_lock._today = real_today

# ---------- 6) refresh_once：已锁定不外呼不动值；未锁定成功/失败两路 ----------
reset_state()
store.fx_fixed_put("HKD", "CNY", TODAY, 0.90, "sina")
h = no_calls("已锁定还外呼")
s = fx_lock.refresh_once(fetch=h)
check(s["status"] == "locked" and h.calls == [], "手动重试：已锁定不外呼")
del_fixed(TODAY)
k = fail_fetch(0)
s = fx_lock.refresh_once(fetch=k)
check(s["status"] == "locked" and store.fx_fixed_get_le("HKD", "CNY", TODAY)["rate"] == 0.92,
      "手动重试成功：锁定并落库")
del_fixed(TODAY)
m = fail_fetch(999)
s = fx_lock.refresh_once(fetch=m)
check(s["status"] == "failed" and s["last_error"] != "", "手动重试失败：状态 failed 带错误")
del_fixed(TODAY)

# ---------- 7) warn 弹窗条件 ----------
reset_state()
with fx_lock._mutex:
    fx_lock._state.update(day=TODAY, status="locked")
check(fx_lock.status()["warn"] is False, "已锁定不弹")
with fx_lock._mutex:
    fx_lock._state.update(day=TODAY, status="failed", last_error="x")
grace = fx_lock._past_grace
fx_lock._past_grace = lambda now=None: True
try:
    check(fx_lock.status()["warn"] is True, "failed＋当天＋过 9:40 → 弹")
    fx_lock._past_grace = lambda now=None: False
    check(fx_lock.status()["warn"] is False, "窗口重试中（未过 9:40）不弹")
finally:
    fx_lock._past_grace = grace
with fx_lock._mutex:
    fx_lock._state.update(day=YDAY, status="failed")
fx_lock._past_grace = lambda now=None: True
try:
    check(fx_lock.status()["warn"] is False, "昨天遗留的 failed 不弹（只看当天）")
finally:
    fx_lock._past_grace = grace

# ---------- 8) today_rate 优先级：锁定价 > 沿用 > 实时兜底 ----------
reset_state()
del_fixed(TODAY); del_fixed(YDAY)
live = ok_fetch(0.89)
fx.get_hkd_cny = live
try:
    r = svc.today_rate()
    check(r["basis"] == "today" and r["source"] == "实时汇率", "无锁定价：退实时取价")
    check(len(live.calls) == 1, "此时外呼了实时源")
finally:
    fx.get_hkd_cny = REAL_GET
# 历史取价：锁定价优先
store.fx_fixed_put("HKD", "CNY", D5, 0.92, "tencent")
r = svc.rate_for_date(D5)
check(r["basis"] == "history" and r["source"] == "锁定价"
      and r["cny_to_hkd"] == round(1 / 0.92, 5), "历史取价：锁定价优先、倒数 5 位")
# 真今天：先只有昨天的锁定价 → 沿用不外呼；再补今天的 → 当日锁定价
store.fx_fixed_put("HKD", "CNY", YDAY, 0.88, "sina")
h = no_calls("有沿用值还外呼实时")
fx.get_hkd_cny = h
try:
    r = svc.today_rate()
    check(r["basis"] == "fixed" and r["date"] == YDAY and r["source"] == "沿用锁定价",
          "当天没锁到：沿用 ≤今天最近一条锁定价，不外呼")
    store.fx_fixed_put("HKD", "CNY", TODAY, 0.90, "sina")
    r = svc.today_rate()
    check(r["basis"] == "fixed" and r["date"] == TODAY and r["source"] == "当日锁定价",
          "当天锁到：用当天锁定价")
finally:
    fx.get_hkd_cny = REAL_GET

# ---------- 9) 历史选择器两表合并：同日锁定价赢、生效日新的赢 ----------
store.fx_daily_put("HKD", "CNY", YDAY, 0.87, "stub")     # 快照昨天 0.87（锁定价昨天 0.88）
store.fx_daily_put("HKD", "CNY", D9, 0.80, "stub")       # 快照 9 天前（那天无锁定价）
r = svc.rate_for_date(YDAY)
check(r["date"] == YDAY and r["cny_to_hkd"] == round(1 / 0.88, 5) and r["source"] == "锁定价",
      "同日两表都有：锁定价赢")
r = svc.rate_for_date(D9)
check(r["date"] == D9 and r["cny_to_hkd"] == round(1 / 0.80, 5) and r["source"] == "历史汇率",
      "锁定价没有的旧日期：回落备份快照")
r = svc.rate_for_date((datetime.date.today() - datetime.timedelta(days=2)).isoformat())
check(r["date"] == D5 and r["cny_to_hkd"] == round(1 / 0.92, 5) and r["source"] == "锁定价",
      "中间日：≤该日最新一天两表同日都有 → 锁定价赢")
# 快照比锁定价新的日子：生效日新的赢（删掉今天的锁定价造场景）
del_fixed(TODAY)
store.fx_daily_put("HKD", "CNY", TODAY, 0.95, "stub")
r = svc.rate_for_date(TODAY)
check(r["date"] == TODAY and r["cny_to_hkd"] == round(1 / 0.95, 5) and r["source"] == "历史汇率",
      "快照生效日比锁定价新：快照赢")
store.fx_fixed_put("HKD", "CNY", TODAY, 0.90, "sina")    # 还原今天的锁定价
days = svc.rate_dates()
by_day = {d["day"]: d for d in days}
check(by_day[YDAY]["cny_to_hkd"] == round(1 / 0.88, 5) and by_day[YDAY]["fixed"] is True,
      "日历：同日锁定价覆盖快照且带 fixed 标记")
check(by_day[D9]["fixed"] is False, "日历：快照日 fixed=False")
check(svc.first_rate_day() == D9, "first_day＝两表最早的日期")

# ---------- 10) routes 三接口冒烟 ----------
from api import routes
s = routes.settlement_rate_status()
check(s["status"] in ("pending", "locking", "locked", "failed") and "warn" in s,
      "/rate/status 结构完整")
s2 = routes.settlement_rate_refresh()
check(s2["status"] == "locked", "/rate/refresh：今天已锁定 → 原样返回不动值")
r = routes.settlement_rate()
check(r["basis"] == "fixed" and r["date"] == TODAY, "/rate 当天：锁定价直出")

print()
if FAIL:
    print(f"共 {len(FAIL)} 条失败：")
    for m in FAIL:
        print("  - " + m)
    sys.exit(1)
print("全部通过")
