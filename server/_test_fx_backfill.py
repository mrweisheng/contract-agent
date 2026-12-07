# -*- coding: utf-8 -*-
"""历史汇率补录脚本 scripts/fx_backfill.py 的离线回归（2026-12-06）。

钉住的口径：
  - 只补窗口内「官方公布了中间价」且库里缺的交易日；节假日、周末不补（新浪序列在节假日也有行）；
  - 已有快照永不覆盖（INSERT OR IGNORE）；补录行来源＝sina_hist；重复执行幂等；
  - 不补今天；8 点前运行只补到前天；
  - 新浪收盘与官方中间价偏差超过 3% 的日子、新浪缺数据的日子 → 跳过并说明；
  - 默认只预览，--apply 才写库；--undo 只删本脚本补的行；
  - 旧版代码（仍带 FX_DAILY_KEEP_DAYS）拒绝执行；官方日历取不到时拒绝，--weekdays-only 才放行；
  - 补完之后结算单服务能按日取到（休市日沿用上一交易日）。

隔离：库落临时目录；两个数据源打桩不联网；「今天」固定为 2026-12-06（周日）。
自带变异验证：故意改坏脚本 8 处，逐个确认测试会变红。"""
import contextlib
import datetime
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))
SCRIPT = os.path.join(ROOT, "scripts", "fx_backfill.py")

TMP = os.path.join(tempfile.gettempdir(), "fx_backfill_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store                     # noqa: E402
store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP
store.init()

from engine import fx                    # noqa: E402
from settlement import service as svc    # noqa: E402
from api import routes                   # noqa: E402

D = datetime.date
TODAY = D(2026, 12, 6)                   # 周日
HOLIDAYS = {"2026-09-25", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06",
            "2026-10-07", "2026-10-08"}  # 2026 年中秋＋国庆休市日（均为工作日）


def weekdays(a, b):
    d = a
    while d <= b:
        if d.weekday() < 5:
            yield d
        d += datetime.timedelta(days=1)


SINA = {d.isoformat(): 0.849 + (i % 7) * 0.0001 + (i % 3) * 1e-8       # 第 7~8 位小数：考四舍五入
        for i, d in enumerate(weekdays(D(2026, 9, 1), D(2026, 12, 4)))}  # 含节假日行，与真实序列一致
SINA.update({"2026-11-07": 0.84, "2026-11-08": 0.84})                  # 周末行：不该被补
del SINA["2026-12-03"]                                                  # 新浪缺这个交易日
SINA["2026-11-20"] = 0.95                                               # 与官方中间价偏差 11%：坏数据
SINA["2026-11-09"] = 0.8509414826
PARITY = {d.isoformat(): 0.8556 for d in weekdays(D(2026, 9, 1), D(2026, 12, 4))
          if d.isoformat() not in HOLIDAYS}
REAL = [("2026-11-26", 0.849704, "sina", "2026-11-26 16:48:40"),
        ("2026-11-27", 0.849813, "sina", "2026-11-27 16:49:32"),
        ("2026-12-02", 0.849777, "sina", "2026-12-02 15:07:56"),
        ("2026-12-04", 0.851658, "sina", "2026-12-04 19:52:04")]

# 默认窗口 2026-11-06～12-05 的 21 个交易日里：真实快照 4 天保留、坏数据 1 天跳过、缺数据 1 天跳过、其余 15 天补录
EXPECT_FILL = ["2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13",
               "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-23", "2026-11-24",
               "2026-11-25", "2026-11-30", "2026-12-01"]


def load(patched=None, name="fx_backfill_under_test"):
    """把脚本当模块载入；patched 可改写源码（变异验证用）。"""
    with open(SCRIPT, encoding="utf-8") as f:
        src = f.read()
    if patched:
        src = patched(src)
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader=None))
    mod.__dict__["__file__"] = SCRIPT          # 脚本靠 __file__ 定位 server/ 目录
    exec(compile(src, SCRIPT, "exec"), mod.__dict__)
    return mod


def reset_db():
    con = sqlite3.connect(store.DB_PATH)
    try:
        with con:
            con.execute("DELETE FROM fx_daily")
            con.executemany("INSERT INTO fx_daily(base,quote,day,rate,source,fetched_at) VALUES('HKD','CNY',?,?,?,?)", REAL)
    finally:
        con.close()          # Windows 下不关连接，临时库文件删不掉


def db_rows(path=None):
    con = sqlite3.connect(path or store.DB_PATH)
    try:
        return [tuple(r) for r in con.execute(
            "SELECT base,quote,day,rate,source,fetched_at FROM fx_daily ORDER BY day")]
    finally:
        con.close()


def real_part(path=None):
    """库里各行去掉币种两列后的 (日期, 汇率, 来源, 时间)，用来与 REAL 快照逐字段比。"""
    return [r[2:] for r in db_rows(path)]


def stub_day():
    return dict(SINA)


def stub_cal(first, last):
    return {d: v for d, v in PARITY.items() if first <= d <= last}


def boom_cal(first, last):
    raise RuntimeError("官方中间价接口没有正常响应")


def call(mod, argv, *, day=None, cal=None, today=TODAY, hour=15):
    """跑脚本的 main()，数据源打桩，收走输出。返回 (返回码, 输出)。"""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = mod.main(argv, fetch_day=day or stub_day, fetch_cal=cal or stub_cal, today=today, hour=hour)
    return rc, buf.getvalue()


def with_http(responder):
    """临时替换 fx._http_get；responder(url, referer) → 响应文本。返回调用记录。"""
    calls = []

    def fake(url, referer=None, encoding="utf-8"):
        calls.append((url, referer))
        return responder(url, referer)
    fx._http_get, saved = fake, fx._http_get
    return calls, saved


def run(mod, quiet=False):
    fails = []

    def check(cond, msg):
        if not quiet:
            print(("ok  " if cond else "FAIL ") + msg)
        if not cond:
            fails.append(msg)

    # ---------- 0) 解析：新浪日线 ----------
    sample = ('/*<script>location.href=\'//sina.com\';</script>*/\nvar _fx_susdcny=("2014-11-07,0.7900766374,'
              '0.7900142203,0.7902015014,0.7894529091,|2026-12-03,0.8503039837,0.8497765088,0.8508755509,'
              '0.8502606049,|2026-12-04,0.8502389171,0.8500221006,0.8517742458,0.8514913872");')
    parsed = mod.parse_sina(sample)
    check(parsed == {"2014-11-07": 0.7894529091, "2026-12-03": 0.8502606049, "2026-12-04": 0.8514913872},
          "新浪日线：按「日期,开,低,高,收」取第 5 列收盘价")
    bad = ('var _fx_susdcny=("2026-12-01,0.1,0.1,0.1,0.05,|2026-12-02,0.1,0.1,0.1,9.9,|2026-12-03,a,b,c,'
           'x,|2026-12-04,a,b,c");')
    check(mod.parse_sina(bad) == {}, "新浪日线：离谱值（0.05 / 9.9）、非数字、列数不足的行全丢弃")
    check(mod.parse_sina(None) == {} and mod.parse_sina("") == {} and mod.parse_sina("var x=1;") == {},
          "新浪日线：空响应 / 格式不对 → 空结果")
    calls, saved = with_http(lambda url, ref: sample)
    try:
        got = mod.fetch_sina()
        sina_url, sina_ref = calls[0]
    finally:
        fx._http_get = saved
    check(got and "2026-12-04" in got and len(calls) == 1, "fetch_sina：一次请求取回日线")
    check("NewForexService.getDayKLine" in sina_url and "symbol=fx_shkdcny" in sina_url,
          "fetch_sina：请求的是实时源同一品种 fx_shkdcny")
    check(sina_ref == fx._SINA_REFERER, "fetch_sina：带新浪要求的 Referer")

    # ---------- 1) 解析：官方中间价（分页，records 在顶层） ----------
    days = [d.isoformat() for d in weekdays(D(2026, 9, 1), D(2026, 12, 4))][:53]
    pages = []
    for part in (days[:50], days[50:]):
        pages.append(json.dumps({"head": {}, "data": {"total": 53, "pageTotal": 2, "pageNum": len(pages) + 1},
                                 "records": [{"date": d, "values": ["0.85596"]} for d in part]}))

    def paged(url, ref):
        return pages[int(url[url.index("pageNum=") + 8:url.index("&pageSize")]) - 1]
    calls, saved = with_http(paged)
    try:
        got = mod.fetch_cfets("2026-09-01", "2026-12-04")
    finally:
        fx._http_get = saved
    check(len(got) == 53 and set(got) == set(days) and set(got.values()) == {0.85596},
          "官方中间价：按 pageTotal 翻页取全，53 天一条不少")
    check(len(calls) == 2 and "startDate=2026-09-01" in calls[0][0] and "endDate=2026-12-04" in calls[0][0]
          and "currency=HKD/CNY" in calls[0][0], "官方中间价：带着窗口起止日和币种请求")
    for broken, why in (("<html>403</html>", "非 JSON"), ("[]", "不是对象"), (json.dumps({"data": 5}), "data 不是对象"),
                        (json.dumps({"data": {}, "records": [{"date": "2026-12-04", "values": []}]}), "记录缺值")):
        calls, saved = with_http(lambda url, ref: broken)
        try:
            try:
                mod.fetch_cfets("2026-11-01", "2026-12-05")
                hit = False
            except RuntimeError:
                hit = True
        finally:
            fx._http_get = saved
        check(hit, f"官方中间价：{why} → 报错，不当成「没有交易日」")
    calls, saved = with_http(lambda url, ref: json.dumps({"head": {}, "data": {"total": 0, "pageTotal": 0},
                                                          "records": []}))
    try:
        empty = mod.fetch_cfets("2026-12-05", "2026-12-06")        # 周六～周日：本来就没有交易日
    finally:
        fx._http_get = saved
    check(empty == {}, "官方中间价：接口正常但窗口内没有交易日 → 空日历（补 0 行，不报错）")

    # ---------- 2) 排计划：默认窗口（今天往前 30 天，到昨天为止） ----------
    reset_db()
    rows = mod.plan(D(2026, 11, 6), D(2026, 12, 5), {r[0] for r in REAL}, SINA, PARITY)
    fills = [(d, r) for d, r, a, _ in rows if a == "fill"]
    check([d for d, _ in fills] == EXPECT_FILL, f"默认窗口：只补缺的交易日，共 {len(fills)} 天且顺序正确")
    check(len(rows) == 21 and sum(a == "keep" for _, _, a, _ in rows) == 4
          and sum(a == "skip" for _, _, a, _ in rows) == 2, "默认窗口：21 个交易日＝补 15＋已有 4＋跳过 2")
    check(all(r == round(SINA[d], 6) for d, r in fills) and dict(fills)["2026-11-09"] == 0.850941,
          "补录值＝当日收盘价四舍五入到 6 位（与真实快照同格式）")
    skips = {d: why for d, _, a, why in rows if a == "skip"}
    check(set(skips) == {"2026-11-20", "2026-12-03"} and "官方中间价" in skips["2026-11-20"]
          and "新浪没有该日数据" in skips["2026-12-03"], "坏数据日、新浪缺数据日 → 跳过并写明原因")
    check(not ({"2026-11-07", "2026-11-08"} & {d for d, *_ in rows}), "新浪的周末行不当交易日")

    # ---------- 3) 排计划：拉长窗口，节假日不补 ----------
    rows = mod.plan(D(2026, 9, 24), D(2026, 12, 5), set(), SINA, PARITY)
    picked = {d for d, *_ in rows}
    check(not (HOLIDAYS & picked), "中秋、国庆休市日：新浪有行也不补")
    check({"2026-09-24", "2026-09-28", "2026-10-09"} <= picked, "休市日两侧的交易日照常补")

    # ---------- 4) 窗口边界：不补今天；8 点前只补到前天 ----------
    full = dict(SINA, **{"2026-12-03": 0.850261})                         # 这一段要让 12-03 有数据
    reset_db()
    rc, out = call(mod, ["--apply"], day=lambda: dict(full), today=D(2026, 12, 4), hour=15)   # 周五 15 点
    got = {r[2]: r[4] for r in db_rows()}                                    # 日期 → 来源
    check(got.get("2026-12-03") == "sina_hist" and got.get("2026-12-04") == "sina",
          "白天运行：补到昨天为止，今天不补（今天那行仍是实时快照）")
    reset_db()
    rc, out = call(mod, ["--apply"], day=lambda: dict(full), today=D(2026, 12, 4), hour=7)    # 周五 7 点
    got = {r[2] for r in db_rows()}
    check("2026-12-03" not in got and "2026-12-01" in got and "已写入" in out,
          "8 点前运行：昨天日线未定型，只补到前天")
    reset_db()
    rc, out = call(mod, ["--since", "2026-10-13", "--apply"])
    got = {r[2] for r in db_rows()}
    check(rc == 0 and "2026-10-13" in got and "2026-10-09" not in got and not (HOLIDAYS & got),
          "--since 指定起点：从那天起补，节假日仍不补")

    # ---------- 5) 预览不写库；写入不碰已有快照 ----------
    reset_db()
    before = db_rows()
    rc, out = call(mod, [])
    check(rc == 0 and db_rows() == before and "预览模式，未写库" in out and "补录 15" in out,
          "默认预览：打印计划但库一字不变")
    rc, out = call(mod, ["--apply"])
    after = db_rows()
    check(rc == 0 and "已写入 15 行" in out, "--apply：写入 15 行")
    check([r for r in after if r[2] in {x[0] for x in REAL}] == [("HKD", "CNY") + x for x in REAL],
          "已有的 4 条真实快照：数值、来源、时间全部原样")
    added = [r for r in after if r[2] not in {x[0] for x in REAL}]
    check([r[2] for r in added] == EXPECT_FILL, "写入的正好是计划要补的那 15 天")
    check(all(r[:2] == ("HKD", "CNY") and r[4] == "sina_hist" for r in added), "补录行：币种对，来源标记 sina_hist")
    check(all(len(r[5]) == 19 and r[5][4] == "-" and r[5][10] == " " for r in added), "补录行：fetched_at 与快照同格式")
    check(mod.write(store.DB_PATH, [("2026-11-26", 0.7), ("2026-10-30", 0.8491)]) == 1 and db_rows() != after
          and [r for r in db_rows() if r[2] == "2026-11-26"] == [tuple(("HKD", "CNY") + REAL[0])],
          "write()：已有同日快照时不覆盖（INSERT OR IGNORE）")
    reset_db()
    call(mod, ["--apply"])
    rc, out = call(mod, ["--apply"])
    check("已写入 0 行" in out and len(db_rows()) == 19, "重复执行幂等：第二次一行不写")

    # ---------- 6) 结算单服务按日取得到 ----------
    r = svc.rate_for_date("2026-11-09")
    check(r["cny_to_hkd"] == round(1 / 0.850941, 5) and r["date"] == "2026-11-09" and r["basis"] == "history",
          "服务端：补录日可按日取到，口径与真实快照一致")
    check(svc.rate_for_date("2026-11-07")["date"] == "2026-11-06", "服务端：周六取到沿用上一交易日（11-06）")
    check(svc.rate_for_date("2026-11-27")["cny_to_hkd"] == round(1 / 0.849813, 5), "服务端：真实快照日仍取真实值")
    try:
        svc.rate_for_date("2026-11-05")
        hit = False
    except fx.FXError:
        hit = True
    check(hit, "服务端：窗口之前的日子依旧没有记录（不乱补）")
    d = routes.settlement_rate_dates()
    check(d["first_day"] == "2026-11-06" and len(d["days"]) == 19, "/rate/dates：可选起点与条数跟着补录走")

    # ---------- 7) 撤销：只删本脚本补的行 ----------
    rc, out = call(mod, ["--undo"])
    check(rc == 0 and "删除 15 行" in out and real_part() == REAL, "--undo：删掉 15 行补录，4 条真实快照原样")
    rc, out = call(mod, ["--undo"])
    check("删除 0 行" in out and real_part() == REAL, "--undo：再执行一次无东西可删")
    fresh = os.path.join(TMP, "fresh.db")
    sqlite3.connect(fresh).close()
    rc, out = call(mod, ["--undo", "--db", fresh])
    check(rc == 1 and "没有 fx_daily 表" in out, "--undo：库里没有这张表 → 明说，不崩")

    # ---------- 8) 防呆：旧版代码、取不到数据、空窗口 ----------
    reset_db()
    before = db_rows()
    store.FX_DAILY_KEEP_DAYS = 10                   # 模拟还没更新的旧版代码
    try:
        rc, out = call(mod, ["--apply"])
        check(rc == 2 and "旧版" in out and db_rows() == before, "旧版代码（会删 10 天前记录）：拒绝补录")
        rc, out = call(mod, ["--apply", "--undo"])
        check(rc == 0, "旧版代码下 --undo 仍可用（只是删自己补的行）")
    finally:
        del store.FX_DAILY_KEEP_DAYS
    rc, out = call(mod, ["--apply"], day=lambda: {})
    check(rc == 1 and "新浪日线没有取到数据" in out and db_rows() == before, "新浪取不到：报错，不动库")
    rc, out = call(mod, ["--apply"], cal=boom_cal)
    check(rc == 1 and "官方交易日日历" in out and "未做任何改动" in out and db_rows() == before,
          "官方日历取不到：识别不了节假日，拒绝写入")
    rc, out = call(mod, ["--since", "2026-09-24", "--weekdays-only"], cal=boom_cal)
    check(rc == 0 and "请自行确认窗口内没有法定节假日" in out, "--weekdays-only：放行，但明说节假日没法识别")
    reset_db()
    rc, out = call(mod, ["--since", "2026-12-20", "--apply"])
    check(rc == 0 and "补录 0" in out and db_rows() == before, "起点晚于昨天：空窗口，不写库")
    rc, out = call(mod, ["--since", "2026/11/06"])
    check(rc == 2 and "YYYY-MM-DD" in out, "--since 格式不对：提示用法")
    rc, out = call(mod, ["--days", "0"])
    check(rc == 2 and "--days" in out, "--days 不是正整数：提示用法")
    rc, out = call(mod, ["--db", os.path.join(TMP, "nope.db")])
    check(rc == 1 and "找不到数据库文件" in out, "数据库文件不存在：明说")
    rc, out = call(mod, ["--db", fresh])
    check(rc == 1 and "没有 fx_daily 表" in out, "库里没有 fx_daily 表：明说")
    return fails


def mutants():
    """(说明, 对源码的改法)——每一处改坏都必须让上面的测试变红。"""
    return [
        ("已有快照改成覆盖", lambda s: s.replace("INSERT OR IGNORE INTO fx_daily", "INSERT OR REPLACE INTO fx_daily")),
        ("交易日不看官方日历", lambda s: s.replace("for day in sorted(d for d in parity if", "for day in sorted(d for d in sina if")),
        ("去掉旧版代码拦截", lambda s: s.replace("if hasattr(store, \"FX_DAILY_KEEP_DAYS\"):", "if False:")),
        ("8 点前也补到昨天", lambda s: s.replace("days=2 if hour < FINAL_HOUR else 1", "days=1")),
        ("不校验坏数据", lambda s: s.replace("- 1) > MAX_PARITY_GAP", "- 1) > MAX_PARITY_GAP * 0 + 1e9")),
        ("不四舍五入", lambda s: s.replace("round(sina[day], 6)", "sina[day]")),
        ("来源标记冒充真实快照", lambda s: s.replace('FILL_SOURCE = "sina_hist"', 'FILL_SOURCE = "sina"')),
        ("预览模式也写库", lambda s: s.replace("if not args.apply:", "if False:")),
    ]


if __name__ == "__main__":
    fails = run(load())
    print()
    for i, (name, patch) in enumerate(mutants()):
        src = open(SCRIPT, encoding="utf-8").read()
        if patch(src) == src:
            print(f"FAIL 变异「{name}」没有作用到源码（改法失效，需更新测试）")
            fails.append(f"变异失效：{name}")
            continue
        try:
            caught = run(load(patch, name=f"mut{i}"), quiet=True)
        except Exception as ex:      # 改坏后直接抛异常也算被抓住
            caught = [f"raised {type(ex).__name__}"]
        print(("ok   " if caught else "FAIL ") + f"变异「{name}」→ 测试变红 {len(caught)} 条")
        if not caught:
            fails.append(f"变异没抓住：{name}")
    shutil.rmtree(TMP, ignore_errors=True)
    print()
    print("FAIL 清单：" + ("；".join(fails) if fails else "无"))
    print("总体: " + ("存在失败" if fails else "全部通过"))
    sys.exit(1 if fails else 0)
