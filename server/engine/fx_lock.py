# -*- coding: utf-8 -*-
"""结算单每日固定汇率调度器（2026-12-09 她定稿）：每天 9:30 拉一次、锁一个价。

业务背景：同一天上午、下午两笔结算若各取各的实时价，客户对价有异议。
业务要求一天内锁一个价——每天早上 9:30 拉取，作为当天全天结算的固定值，以天为周期。
适用范围只管结算单；合同第二币种换算不受影响，继续走 fx.get_hkd_cny() 实时价。

失败策略（与她对齐过的口径）：
  - 9:30 起**最多重试 10 次**、每次间隔 20-30 秒（总窗口约 5 分钟），任一次成功即锁定；
  - 10 次全败 → 状态 failed，结算单照常可用（取价沿用 ≤今天的最近一条锁定价＝昨天
    的固定价），前端进结算单页弹一次提示（带手动重试按钮）；
  - 后台**每 30 分钟自动补拉**直到成功（或当天结束），补拉到后当天起用新值，已出单不追溯；
  - 服务启动时若已过 9:30 且当天还没有锁定值（部署重启错过窗口），立即进锁价窗口——
    当场补锁比干等 30 分钟强。

数据：写 api/store 的 fx_fixed 表（与 fx_daily 备份快照分开存、互不覆盖）。
调度在服务进程内的常驻线程跑（main.py 启动时调 start()），无需系统级 cron；
多进程同跑也安全——fx_fixed 同日 DO NOTHING，不会互相覆盖出第二个价。

时区：按服务器本地时间（生产与本地都是东八区）。上线核实项：服务器 date 确认时区。
"""
import datetime
import random
import threading
import time as _time

from api import store
from engine import fx

BASE, QUOTE = "HKD", "CNY"

LOCK_HOUR, LOCK_MINUTE = 9, 30        # 每天锁价时刻（北京时间，业务开工前）
RETRY_N = 10                          # 窗口内最多尝试次数
RETRY_GAP = (20, 30)                  # 两次尝试间隔秒数（区间内随机）
REPULL_AFTER = 30 * 60                # 全败后自动补拉间隔（秒）
GRACE_AFTER = datetime.time(9, 40)    # 过此时刻当天仍未锁定，前端才弹提示（窗口约 9:35 跑完，留缓冲）

# 内存态（status() 供 /api/settlement/rate/status 透传给前端）：
# status ∈ pending(未到 9:30) / locking(窗口重试中) / locked(当天已锁定) / failed(窗口全败、补拉中)
_state = {"day": "", "status": "pending", "attempts": 0,
          "rate": None, "locked_at": "", "last_error": ""}
_mutex = threading.Lock()


def _today() -> str:
    return datetime.date.today().isoformat()


def _past_grace(now: datetime.datetime | None = None) -> bool:
    """已过当日缓冲时刻（9:40）：此刻还没锁定就该提示了。"""
    return (now or datetime.datetime.now()).time() >= GRACE_AFTER


def _sleep_until(target: datetime.datetime, sleep=_time.sleep) -> None:
    """睡到目标时刻；分小段睡并重读时钟，系统对时跳变也不会一觉睡过头。
    sleep 参数仅供离线测试注入假时钟用。"""
    while True:
        remain = (target - datetime.datetime.now()).total_seconds()
        if remain <= 0:
            return
        sleep(min(remain, 60))


def _today_locked(day: str) -> bool:
    """当天是否已有锁定价（沿用不算——那是昨天/更早的值）。"""
    row = store.fx_fixed_get_le(BASE, QUOTE, day)
    return bool(row and row["day"] == day)


def _fetch_lock(day: str, fetch=None, put=None) -> bool:
    """拉一次并写入当天锁定价。当天已有值直接成功（不重复外呼、不覆盖已锁的价）。"""
    if _today_locked(day):
        row = store.fx_fixed_get_le(BASE, QUOTE, day)
        with _mutex:   # 别人（另一进程/手动重试）已锁：状态跟着对齐，别卡在旧值
            _state.update(status="locked", day=day, rate=row["rate"] if row else None,
                          locked_at=(row or {}).get("fetched_at") or "", last_error="")
        return True
    try:
        info = (fetch or fx.get_hkd_cny)()
        (put or store.fx_fixed_put)(BASE, QUOTE, day, info["rate"], info["source"])
    except Exception as ex:
        with _mutex:
            _state.update(attempts=_state["attempts"] + 1, last_error=str(ex)[:200])
        return False
    with _mutex:
        _state.update(status="locked", rate=info["rate"], locked_at=store._now(),
                      last_error="", day=day)
    return True


def _lock_sequence(day: str, sleep=None, fetch=None) -> bool:
    """一个交易日的完整锁价流程：窗口内 10 次重试 → 全败转 30 分钟补拉，直到成功或跨天。
    sleep 为 None 时用真实时间（测试注入 0 等待）。"""
    doze = sleep or (lambda s: _time.sleep(s))
    with _mutex:
        _state.update(day=day, status="locking", attempts=0, last_error="")
    for i in range(RETRY_N):
        if _fetch_lock(day, fetch=fetch):
            return True
        if i < RETRY_N - 1:
            doze(random.uniform(*RETRY_GAP))
    with _mutex:
        _state.update(status="failed")
    # 补拉：每 30 分钟一次，直到成功或跨天（跨天后明天的窗口自会再试，今天不再挣扎）
    while _today() == day:
        if _fetch_lock(day, fetch=fetch):
            return True
        doze(REPULL_AFTER)
    return False


def refresh_once(fetch=None) -> dict:
    """前端弹窗「重试」按钮：当场拉一次。当天已锁定则不动任何值（当天价不许变）。"""
    day = _today()
    if _today_locked(day):
        with _mutex:
            _state.update(status="locked", day=day)
        return status()
    ok = _fetch_lock(day, fetch=fetch)
    if not ok:
        with _mutex:
            _state.update(status="failed", day=day)   # 补拉线程可能还睡着，状态如实回落 failed
    return status()


def status() -> dict:
    """锁价状态（含前端弹窗开关 warn：过了 9:40 当天仍未锁定）。"""
    with _mutex:
        s = dict(_state)
    s["warn"] = bool(s["status"] == "failed" and s["day"] == _today() and _past_grace())
    return s


def _run() -> None:
    """常驻主循环：每天 9:30 进锁价窗口；启动时已过窗口且当天没锁 → 立即补。"""
    while True:
        now = datetime.datetime.now()
        target = now.replace(hour=LOCK_HOUR, minute=LOCK_MINUTE, second=0, microsecond=0)
        if now < target:
            with _mutex:
                _state.update(day=_today(), status="pending")
            _sleep_until(target)
            now = datetime.datetime.now()
        # 此刻 ≥ 今天的 9:30：当天没锁就跑窗口（启动自检也走这里）
        if not _today_locked(_today()):
            _lock_sequence(_today())
        # 睡到明天 9:30（补拉若拖到跨天，醒来时已过明天窗口，下一轮直接跑）
        nxt = (datetime.datetime.now() + datetime.timedelta(days=1)).replace(
            hour=LOCK_HOUR, minute=LOCK_MINUTE, second=0, microsecond=0)
        _sleep_until(nxt)


def start() -> None:
    """main.py 启动时调用：起常驻线程。"""
    threading.Thread(target=_run, name="fx-lock", daemon=True).start()
