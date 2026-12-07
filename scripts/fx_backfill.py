# -*- coding: utf-8 -*-
"""结算单历史汇率补录（2026-12-06）：把库里缺的交易日，用新浪同品种日线的当日收盘价补齐。

为什么用新浪日线：系统实时取的就是新浪 fx_shkdcny（engine/fx.py），日线是同一条序列的
每日开/低/高/收，口径与在用汇率一致（重叠日与真实快照差 ≤0.07%）。官方中间价是另一种
口径（比市场价高约 0.5%），只拿来当交易日日历和异常校验，不写进库。

规则：
  - 交易日＝中国外汇交易中心公布中间价的日子；新浪序列在法定节假日也有行，不补；
  - 库里已有该日快照 → 不动（真实在用值优先），只补缺的；
  - 补录行来源记 sina_hist，与真实快照可区分，--undo 一次撤销；
  - 不补今天；8 点前运行时昨天的日线还没定型，只补到前天；
  - 新浪收盘与官方中间价偏差超过 3% 的日子视为坏数据，不补并提示。

顺序：必须在新版（快照永久保留）部署之后运行——旧版每次写当日快照都会删掉 10 天前的记录。

用法（仓库根目录）：
  python scripts/fx_backfill.py                      预览最近 30 天（不写库）
  python scripts/fx_backfill.py --apply              写入
  python scripts/fx_backfill.py --since 2026-10-13   指定起点
  python scripts/fx_backfill.py --undo               撤销本脚本补的行
"""
import argparse
import datetime
import json
import os
import sqlite3
import sys
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

from api import store          # noqa: E402  取 DB_PATH，并据此判断代码是否已是永久保留版
from engine import fx          # noqa: E402  复用实时源同一套 HTTP 取法与合理区间

BASE, QUOTE = "HKD", "CNY"
FILL_SOURCE = "sina_hist"
SINA_DAY_URL = ("https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/"
                "var%20_fx_susdcny=/NewForexService.getDayKLine?symbol=fx_shkdcny&___qn=3")
CFETS_URL = ("https://www.chinamoney.com.cn/ags/ms/cm-u-bk-ccpr/CcprHisNew"
             "?startDate={start}&endDate={end}&currency=HKD/CNY&pageNum={page}&pageSize=50")
MAX_PARITY_GAP = 0.03     # 新浪收盘 vs 官方中间价：2026 年实测单日最大 1.25%，超过 3% 视为坏数据
FINAL_HOUR = 8            # 前一日日线定型时间：早于 8 点只补到前天
LABEL = {"fill": "补录", "keep": "已有", "skip": "跳过"}


def parse_sina(text):
    """新浪日线响应 '…var _fx_susdcny=("日期,开,低,高,收|…")' → {日期: 收盘价}；坏行、离谱值丢弃。"""
    out = {}
    if not text or '("' not in text or '")' not in text:
        return out
    for row in text[text.index('("') + 2:text.rindex('")')].split("|"):
        f = row.split(",")
        try:
            close = float(f[4])
        except (IndexError, ValueError):
            continue
        if fx._RATE_MIN < close < fx._RATE_MAX:
            out[f[0]] = close
    return out


def fetch_sina():
    return parse_sina(fx._http_get(SINA_DAY_URL, referer=fx._SINA_REFERER))


def fetch_cfets(first, last):
    """官方中间价公布日 → {日期: 中间价}，分页取全。records 在响应顶层、与 data 平级。"""
    out, page, pages = {}, 1, 1
    while True:
        raw = fx._http_get(CFETS_URL.format(start=first, end=last, page=page))
        try:
            data = json.loads(raw or "")
            pages = int((data.get("data") or {}).get("pageTotal") or 1)
            out.update({r["date"]: float(r["values"][0]) for r in data.get("records") or []})
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            raise RuntimeError(f"官方中间价接口没有正常响应（{first}～{last} 第 {page} 页）") from None
        if page >= pages:
            return out
        page += 1


def weekdays_only(sina):
    """官方日历取不到时的退路：周一至周五且新浪有数据的日子当交易日。"""
    return {d: c for d, c in sina.items() if datetime.date.fromisoformat(d).weekday() < 5}


def plan(first, last, existing, sina, parity):
    """窗口内逐个交易日给出处理：fill 补录 / keep 已有不动 / skip 跳过（带原因）。升序。"""
    out = []
    for day in sorted(d for d in parity if first.isoformat() <= d <= last.isoformat()):
        if day in existing:
            out.append((day, None, "keep", ""))
        elif day not in sina:
            out.append((day, None, "skip", "新浪没有该日数据"))
        elif abs(sina[day] / parity[day] - 1) > MAX_PARITY_GAP:
            out.append((day, None, "skip", f"与官方中间价偏差 {(sina[day] / parity[day] - 1) * 100:+.2f}%，疑似坏数据"))
        else:
            out.append((day, round(sina[day], 6), "fill", ""))
    return out


def existing_days(db_path):
    """库里已有的快照日期（只读打开，不建表）。"""
    try:
        con = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True, timeout=10)
    except sqlite3.OperationalError:
        raise RuntimeError(f"找不到数据库文件：{db_path}") from None
    try:
        if not con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fx_daily'").fetchone():
            raise RuntimeError(f"{db_path} 里没有 fx_daily 表（服务至少启动过一次才会有）")
        return {r[0] for r in con.execute("SELECT day FROM fx_daily WHERE base=? AND quote=?", (BASE, QUOTE))}
    finally:
        con.close()


def write(db_path, rows):
    """只补缺的：已有同日快照时 INSERT OR IGNORE 不覆盖。返回实际写入行数。"""
    con = sqlite3.connect(db_path, timeout=10)
    try:
        with con:
            n = 0
            for day, rate in rows:
                n += con.execute(
                    "INSERT OR IGNORE INTO fx_daily(base,quote,day,rate,source,fetched_at) VALUES(?,?,?,?,?,?)",
                    (BASE, QUOTE, day, rate, FILL_SOURCE, store._now())).rowcount
        return n
    finally:
        con.close()


def undo(db_path):
    """删除本脚本补的行（只认来源标记），真实快照不受影响。返回删除行数。"""
    con = sqlite3.connect(db_path, timeout=10)
    try:
        with con:
            return con.execute("DELETE FROM fx_daily WHERE base=? AND quote=? AND source=?",
                               (BASE, QUOTE, FILL_SOURCE)).rowcount
    finally:
        con.close()


def main(argv=None, *, fetch_day=fetch_sina, fetch_cal=fetch_cfets, today=None, hour=None):
    ap = argparse.ArgumentParser(description="结算单历史汇率补录（新浪同品种日线）")
    ap.add_argument("--since", help="起点 YYYY-MM-DD；默认＝今天往前 N 天")
    ap.add_argument("--days", type=int, default=30, help="窗口天数，默认 30")
    ap.add_argument("--apply", action="store_true", help="写入（默认只预览）")
    ap.add_argument("--undo", action="store_true", help="删除本脚本补的行")
    ap.add_argument("--weekdays-only", action="store_true",
                    help="官方中间价取不到时，按「周一至周五且新浪有数据」当交易日")
    ap.add_argument("--db", help="数据库路径，默认服务用的那个")
    args = ap.parse_args(argv)
    try:
        sys.stdout.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass

    db_path = args.db or store.DB_PATH
    if args.undo:
        try:
            n = undo(db_path)
        except sqlite3.OperationalError:
            print(f"{db_path} 里没有 fx_daily 表，无需撤销。")
            return 1
        print(f"已撤销补录：删除 {n} 行（来源 {FILL_SOURCE}）")
        return 0
    if hasattr(store, "FX_DAILY_KEEP_DAYS"):
        print("当前代码仍是「只保留 10 天」的旧版：每次取汇率都会删掉 10 天前的记录。"
              "请先更新到永久保留版，再补录。未做任何改动。")
        return 2

    today = today or datetime.date.today()
    hour = datetime.datetime.now().hour if hour is None else hour
    try:
        since = datetime.date.fromisoformat(args.since) if args.since else None
    except ValueError:
        print("--since 应为 YYYY-MM-DD")
        return 2
    if since is None and args.days <= 0:
        print("--days 应为正整数")
        return 2
    first = since or today - datetime.timedelta(days=args.days)
    last = today - datetime.timedelta(days=2 if hour < FINAL_HOUR else 1)

    sina = fetch_day()
    if not sina:
        print("新浪日线没有取到数据，未做任何改动。")
        return 1
    note = ""
    try:
        parity = fetch_cal(first.isoformat(), last.isoformat())
    except RuntimeError as ex:
        if not args.weekdays_only:
            print(f"{ex}\n取不到官方交易日日历，识别不了节假日，未做任何改动。"
                  "\n确认窗口内没有法定节假日后，可加 --weekdays-only 重试。")
            return 1
        parity = weekdays_only(sina)
        note = "（官方日历取不到：按周一至周五当交易日，请自行确认窗口内没有法定节假日）"
    try:
        rows = plan(first, last, existing_days(db_path), sina, parity)
    except RuntimeError as ex:
        print(ex)
        return 1

    fills = [(d, r) for d, r, action, _ in rows if action == "fill"]
    print(f"窗口 {first} ～ {last}{note}")
    print(f"交易日 {len(rows)} · 已有 {sum(a == 'keep' for _, _, a, _ in rows)} · "
          f"补录 {len(fills)} · 跳过 {sum(a == 'skip' for _, _, a, _ in rows)}")
    for day, rate, action, why in rows:
        shown = f"{rate:.6f}  1¥={1 / rate:.5f} HK$" if rate else "—"
        print(f"  {day}  {shown}  {LABEL[action]} {why}".rstrip())
    if not args.apply:
        print("预览模式，未写库。确认无误后加 --apply 写入。")
        return 0
    print(f"已写入 {write(db_path, fills)} 行（来源 {FILL_SOURCE}）。撤销：python scripts/fx_backfill.py --undo")
    return 0


if __name__ == "__main__":
    sys.exit(main())
