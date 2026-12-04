# -*- coding: utf-8 -*-
"""转发有效期 + 撤销签署 + 对外接口收缩（2026-12-04）离线回归。

覆盖她定稿的规则：管理员转发开窗（默认 2 小时，工作台可配）；窗口内任何登录用户可读，
读过的进其「待簽署」列表；谁签绑谁，签后其他人看不到；过期谁都看不到（410）；
撤销签署＝清资料（照片直接删）+ 关窗 + 已签版留档；对外全量列表与签名回传下线。
隔离：库与产物全落临时目录，不碰真实数据；签名合成用真模板真引擎。"""
import sys, io, os, json, base64, tempfile, shutil, datetime
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

TMP = os.path.join(tempfile.gettempdir(), "forward_window_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store
store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP
store.init()

# 公司印信打桩（builder 生成即盖章，需要 seal.png / sign.png）
os.makedirs(os.path.join(TMP, "seals"), exist_ok=True)
from PIL import Image, ImageDraw
for _n, _sz, _c in (("seal.png", (60, 60), (40, 40, 160)), ("sign.png", (80, 30), (20, 20, 20))):
    Image.new("RGB", _sz, _c).save(os.path.join(TMP, "seals", _n), "PNG")
from engine import seal as _seal_mod
_seal_mod.seals_dir = lambda: os.path.join(TMP, "seals")

from fastapi import HTTPException
from engine.builder import build_contract
from api import forward_api, my_api, open_api, routes, materials_api, sample_api

FAIL = []
def check(cond, msg):
    print(("ok  " if cond else "FAIL ") + msg)
    if not cond: FAIL.append(msg)

def status(fn):
    """fn 抛出的 HTTP 状态码；没抛（成功）返回 None。"""
    try:
        fn()
    except HTTPException as ex:
        return ex.status_code
    return None

# ---------- 可拨动的时钟：forward_api 与 store 都读它，不用真等 2 小时 ----------
CLOCK = {"offset": datetime.timedelta()}
forward_api._now = lambda: datetime.datetime.now() + CLOCK["offset"]
store._now = lambda: (datetime.datetime.now() + CLOCK["offset"]).strftime("%Y-%m-%d %H:%M:%S")
def advance(**kw): CLOCK["offset"] += datetime.timedelta(**kw)
def near(a, b, tol=60): return a is not None and abs((a - b).total_seconds()) <= tol

# ---------- 准备：两份在线合同 + 一份线下合同 + 管理员与四个用户 ----------
form = {"agreement_no": "", "sign_date": "2026-12-04", "currency": "HKD",
        "client_name": "陈大文", "client_id": "H123456(7)", "client_phone": "13800138000",
        "plate": "LN 1234", "vin": "WIN0000000000001", "model": "Toyota Alphard", "year": "2024",
        "total_price": 500000}
payment = {"mode": "default", "deposit_amount": 100000, "deposit_date": "2026-12-04",
           "balance_date": "2027-01-04", "choice": "较早者"}
def mk_contract(no, fn, client, synced=True):
    build_contract("car", dict(form), payment, no, os.path.join(TMP, fn))
    store.confirm_no(no, "car", client, "default", "HKD", fn, "ok")
    # 表单存档（模拟 routes.generate 的落档动作）：列表卡的金额 / 关键标识从这里取
    with open(open_api._form_path({"filename": fn}), "w", encoding="utf-8") as fh:
        json.dump({"no": no, "type": "car", "form": form, "payment": payment, "filename": fn, "status": "ok"},
                  fh, ensure_ascii=False)
    if synced:
        store.sync_to_admin(no)
NO, FN = "20261204001", "20261204陈大文卖车.docx"
NO2, FN2 = "20261204002", "20261204王先生卖车.docx"
NO_OFF, FN_OFF = "20261204003", "20261204线下客户卖车.docx"
mk_contract(NO, FN, "陈大文")
mk_contract(NO2, FN2, "王先生")
mk_contract(NO_OFF, FN_OFF, "线下客户", synced=False)

def mkuser(openid, phone, nickname, role="user"):
    u = store.user_upsert_by_openid(openid, "")
    u = store.user_update(u["id"], phone=phone, nickname=nickname)
    return store.user_update(u["id"], role=role) if role != "user" else u
ADM = mkuser("o-adm", "13900139000", "管理员甲", role="admin")
A = mkuser("o-A", "13800138000", "陈大文")
B = mkuser("o-B", "13700137000", "李小明")
C = mkuser("o-C", "", "")                      # 未授权手机号
D = mkuser("o-D", "13600136000", "赵小姐")

_img = Image.new("RGBA", (600, 240), (0, 0, 0, 0))
ImageDraw.Draw(_img).line([(30, 180), (200, 60), (380, 180), (560, 90)], fill=(0, 0, 0, 255), width=6)
_buf = io.BytesIO(); _img.save(_buf, "PNG")
SIG = "data:image/png;base64," + base64.b64encode(_buf.getvalue()).decode()
def back(code): return {"image": code}
_pbuf = io.BytesIO(); Image.new("RGB", (120, 90), (180, 40, 40)).save(_pbuf, "PNG")
PNG = _pbuf.getvalue()
class FakeFile:
    def __init__(self, data): self.file = io.BytesIO(data)

# ---------- 0) 有效期设置：默认 2，可改可存，非法值拒绝 ----------
check(forward_api.ttl_hours() == 2.0, "有效期默认 2 小时")
check(routes.get_settings() == {"forward_ttl_hours": 2.0}, "工作台读到的运行参数")
r = routes.put_settings(routes.SettingsReq(forward_ttl_hours=3))
check(r["ok"] is True and r["forward_ttl_hours"] == 3.0 and forward_api.ttl_hours() == 3.0,
      "改成 3 小时立即生效")
for bad in (0, -1, 0.001, "abc", "", None, 99999):
    check(status(lambda b=bad: forward_api.set_ttl_hours(b)) == 422, f"非法有效期 {bad!r} → 422")
check(forward_api.ttl_hours() == 3.0, "非法值不落库，仍是 3")
try:
    routes.SettingsReq(forward_ttl_hours=0); check(False, "请求体 0 应被拒")
except Exception:
    check(True, "请求体 0 → 校验不过（线上即 HTTP 422）")
store.setting_set(forward_api.TTL_KEY, "not-a-number")
check(forward_api.ttl_hours() == forward_api.TTL_DEFAULT, "库里存坏了 → 回默认 2")
routes.put_settings(routes.SettingsReq(forward_ttl_hours=2))

# ---------- 1) 转发：只有管理员、只能转未签的在线合同 ----------
check(status(lambda: forward_api.forward_contract(NO, A)) == 403, "普通用户转发 → 403")
check(status(lambda: forward_api.forward_contract("20990101001", ADM)) == 404, "不存在的合同 → 404")
check(status(lambda: forward_api.forward_contract(NO_OFF, ADM)) == 404, "未同步（线下）合同 → 404")
check(forward_api.window_open(store.get_gen(NO)) is False, "没转发过：窗口是关的")
check(status(lambda: my_api.my_contract_detail(NO, A)) == 410, "没转发：谁读都是 410")

# ---------- 2) 开窗：第一次转发起算；窗口内再转发不延长；过期后再转发重新计 ----------
info = forward_api.forward_contract(NO, ADM)
rec = store.get_gen(NO)
t0 = forward_api._dt(rec["forwarded_at"])
check(info["ok"] is True and info["window_open"] is True and info["forward_count"] == 1, "第一次转发：开窗、次数 1")
check(info["forward_last_by"] == "管理员甲", "记下是哪位管理员转发的")
check(info["ttl_hours"] == 2.0 and forward_api._dt(info["window_end_at"]) == t0 + datetime.timedelta(hours=2),
      "窗口结束＝转发时间 + 2 小时")
advance(minutes=30)
info2 = forward_api.forward_contract(NO, ADM)
rec = store.get_gen(NO)
check(forward_api._dt(rec["forwarded_at"]) == t0 and info2["forward_count"] == 2, "窗口内再转发：起点不变、次数 +1")
check(near(forward_api._dt(rec["forward_last_at"]), t0 + datetime.timedelta(minutes=30)), "最近转发时间刷新")
advance(minutes=89, seconds=59)
check(forward_api.window_open(store.get_gen(NO)) is True, "1 小时 59 分 59 秒：窗口还开着")
advance(seconds=1)
check(forward_api.window_open(store.get_gen(NO)) is False, "满 2 小时：窗口关闭")
info3 = forward_api.forward_contract(NO, ADM)
rec = store.get_gen(NO)
check(info3["window_open"] is True and near(forward_api._dt(rec["forwarded_at"]), t0 + datetime.timedelta(hours=2)),
      "过期后再转发：以这次重新计时")
check(info3["forward_count"] == 3, "转发次数累计（不随窗口重置）")

# ---------- 3) 窗口内：任何登录用户可读，读过的进「待簽署」；没读的不进 ----------
CLOCK["offset"] = datetime.timedelta()        # 回到真实时间：窗口起点在「未来 2 小时」，仍算开着
check(status(lambda: my_api.my_contract_detail(NO, A)) is None, "窗口内 A 可读")
check(bool(my_api.my_contract_detail(NO, A)["blocks"]), "读到的是合同正文 blocks")
row = next((i for i in my_api.my_contracts(A)["items"] if i["no"] == NO), None)
check(row is not None and row["pending"] is True and row["signed"] is False, "A 的列表里出现这份待签合同")
check(bool(row and row["amount"] == 500000 and row["key_facts"]), "待签行带金额与业务关键标识")
check(not any(i["no"] == NO for i in my_api.my_contracts(B)["items"]), "B 没打开过：列表里没有")
check(status(lambda: my_api.my_contract_detail(NO, B)) is None, "B 拿到链接也能读（谁打开了谁都能看）")
check(any(i["no"] == NO and i["pending"] for i in my_api.my_contracts(B)["items"]), "B 读过后进 B 的待签列表")
check(os.path.basename(my_api.my_contract_file(NO, B).path) == FN, "窗口内可下载未签原版")
check(status(lambda: my_api.my_contract_detail(NO, C)) is None, "没授权手机号的也能读")
check(status(lambda: my_api.my_sign(NO, back(SIG), C)) == 403, "但没授权手机号不能签（403）")
adm = my_api.my_contracts(ADM)
arow = next(i for i in adm["items"] if i["no"] == NO)
check(arow["forward_count"] == 3 and arow["window_open"] is True and arow["forward_last_by"] == "管理员甲",
      "管理员列表带转发次数 / 窗口状态 / 转发人")
check(arow["pending"] is False and NO_OFF not in {i["no"] for i in adm["items"]}, "管理员列表不含未同步合同")
check(my_api.my_contracts(ADM, type="immigration")["total"] == 0, "管理员列表按业务类型筛选")
check({i["no"] for i in my_api.my_contracts(ADM, client="王先生")["items"]} == {NO2}, "管理员列表按客户名筛选")
check(status(lambda: my_api.my_contract_detail(NO, ADM)) is None, "管理员不受窗口限制")
check(store.pending_opens_of(ADM["id"]) == [], "管理员读过不进待签记录")

# ---------- 4) 改有效期对已开的窗口实时生效；过期谁都看不到 ----------
advance(hours=4, minutes=10)                  # 距这一窗起点（2 小时后）约 2h10m
check(forward_api.window_open(store.get_gen(NO)) is False, "默认 2 小时：已过期")
routes.put_settings(routes.SettingsReq(forward_ttl_hours=4))
check(forward_api.window_open(store.get_gen(NO)) is True, "改成 4 小时：同一个窗口立刻恢复有效")
routes.put_settings(routes.SettingsReq(forward_ttl_hours=2))
check(status(lambda: my_api.my_contract_detail(NO, A)) == 410, "过期后 A 读 → 410")
check(status(lambda: my_api.my_contract_detail(NO, B)) == 410, "过期后 B 读 → 410")
check(status(lambda: my_api.my_contract_file(NO, A)) == 410, "过期后下载 → 410")
check(status(lambda: my_api.my_sign(NO, back(SIG), A)) == 410, "过期后签 → 410")
try:
    my_api.my_contract_detail(NO, A); ex = None
except HTTPException as e:
    ex = e
check(ex is not None and "重新转发" in ex.detail, "提示语：联系业务员重新转发")
check(not any(i["no"] == NO for i in my_api.my_contracts(A)["items"]), "过期后从待签列表消失")
check(status(lambda: my_api.my_contract_detail(NO, ADM)) is None, "过期不影响管理员")

# ---------- 5) 谁签了绑谁；签后其他人看不到；读过的记录清掉 ----------
forward_api.forward_contract(NO, ADM)
check(status(lambda: my_api.my_contract_detail(NO, A)) is None, "重新转发后 A 又能读")
check(any(i["no"] == NO and i["pending"] for i in my_api.my_contracts(A)["items"]), "待签列表重新出现")
r = my_api.my_sign(NO, back(SIG), B)
check(r["bound"] is True and store.get_gen(NO)["signed_user_id"] == B["id"], "谁签了绑谁（B）")
check(store.pending_opens_of(A["id"]) == [] and store.pending_opens_of(B["id"]) == [], "签后清掉读过的记录")
check(status(lambda: my_api.my_contract_detail(NO, B)) is None, "签署人 B 可读详情")
check(status(lambda: my_api.my_signature_image(NO, B)) is None, "签署人 B 可取签名图")
check(status(lambda: my_api.my_contract_detail(NO, A)) == 404, "A 再读 → 404（不暴露存在）")
check(status(lambda: my_api.my_contract_file(NO, A)) == 404 and status(lambda: my_api.my_signature_image(NO, A)) == 404,
      "A 下载 / 签名图 → 404")
check(status(lambda: my_api.my_sign(NO, back(SIG), A)) == 409, "A 再签 → 409")
check(status(lambda: my_api.my_contract_detail(NO, ADM)) is None, "管理员仍可读")
check(not any(i["no"] == NO for i in my_api.my_contracts(A)["items"]), "A 的待签列表里不再有")
brow = next(i for i in my_api.my_contracts(B)["items"] if i["no"] == NO)
check(brow["signed"] is True and brow["pending"] is False, "B 的列表：已签")
check(status(lambda: forward_api.forward_contract(NO, ADM)) == 409, "已签的合同不能再转发")

# ---------- 6) 撤销签署：清资料（照片直接删、不备份）、关窗、清记录；已签版留档 ----------
materials_api.my_materials(NO, B)
it = next(i for i in materials_api._items_of(NO) if i["kind"] == "photo")
uploaded = materials_api.my_upload(NO, it["id"], FakeFile(PNG), B)["item"]["files"][0]
signed_docx = os.path.join(store.OUT_DIR, FN.rsplit(".docx", 1)[0] + "-已签.docx")
check(os.path.exists(os.path.join(store.DATA_DIR, uploaded)) and os.path.exists(signed_docx), "B 传过资料照片、已签版已落盘")
check(status(lambda: routes.reset_contract_signature(NO2)) == 409, "未签的合同不能撤销")
r = routes.reset_contract_signature(NO)
rec = store.get_gen(NO)
check(r["ok"] is True and not rec["signed_path"] and not rec["signed_user_id"] and not rec["signed_at"],
      "撤销后：已签状态与绑定清空")
check(not os.path.exists(os.path.join(store.DATA_DIR, uploaded)), "资料照片已删除（不备份）")
check(not os.path.isdir(os.path.join(store.DATA_DIR, "uploads", "docs", NO)), "照片目录已移除")
check(materials_api._items_of(NO) == [] and not rec["doc_submitted_at"], "资料清单与提交时间清空")
check(rec["forwarded_at"] == "" and rec["forward_count"] == 4, "窗口关闭（需重新转发）；转发次数留痕")
check(forward_api.window_open(rec) is False, "撤销后窗口是关的")
check(store.pending_opens_of(A["id"]) == [] and store.pending_opens_of(B["id"]) == [], "读过的记录清掉")
check(status(lambda: my_api.my_contract_detail(NO, B)) == 410, "原签署人再读 → 410（要重新转发）")
check(not os.path.exists(signed_docx), "已签版从原位移走")
check(bool(r["backup"]) and all(os.path.exists(os.path.join(store.OUT_DIR, "_signed_reset", NO, b)) for b in r["backup"]),
      "已签版与签名图留档备份")
check(r["doc_files_removed"] == 1, "返回删掉的照片数")

# ---------- 7) 撤销后：重新转发可再走一遍；新签署人看到的是空清单 ----------
forward_api.forward_contract(NO, ADM)
check(status(lambda: my_api.my_contract_detail(NO, A)) is None, "重新转发后 A 能读")
r = my_api.my_sign(NO, back(SIG), A)
check(r["bound"] is True and store.get_gen(NO)["signed_user_id"] == A["id"], "换 A 签：绑到 A")
items, configured = materials_api._ensure_items(NO, store.get_gen(NO))
check(configured and all(i["status"] == "missing" and i["files"] in ("[]", "") for i in items),
      "A 看到的是全新的空清单（看不到 B 的资料）")
check(status(lambda: materials_api.my_materials(NO, B)) == 404, "B 已不是签署人：读不到这份合同的资料")

# ---------- 8) 示例合同不受转发有效期限制；对外接口收缩 ----------
my_api.my_contracts(D)
check(status(lambda: my_api.my_sign(sample_api.sample_no(D["id"]), back(SIG), D)) is None, "示例合同签署不受有效期限制")
check(not hasattr(open_api, "list_contracts") and not hasattr(open_api, "contract_signature"),
      "对外全量列表与签名回传已下线")
check(not hasattr(routes, "reset_test_traces"), "旧的「清理测试痕迹」接口已并入撤销签署")
open_paths = sorted(r.path for r in open_api.router.routes if hasattr(r, "path"))
check(open_paths == sorted(["/api/open/contracts/{no}", "/api/open/contracts/{no}/file",
                            "/api/open/contracts/{no}/signature", "/api/open/company-seal.png",
                            "/api/open/company-sign.png"]), "对外接口只剩 5 个端点")
check(all("POST" not in (getattr(x, "methods", None) or ()) for x in open_api.router.routes), "对外接口无写操作")
check(open_api.contract_detail(NO)["no"] == NO, "第三方按编号只读查询不受影响")

print()
print("总体:", "全部通过" if not FAIL else f"存在失败 {len(FAIL)} 项")
if FAIL:
    for m in FAIL: print("  -", m)
sys.exit(1 if FAIL else 0)
