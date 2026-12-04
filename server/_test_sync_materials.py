# -*- coding: utf-8 -*-
"""在线合同同步 + 办理资料 离线测试（2026-11-28；2026-12-02 改严格口径）：
覆盖存量严格归位（一律线下、手动同步保留）、同步幂等、only_synced 过滤、_gen 同步校验、
资料清单快照（car / 两地牌系 / 高才移民 / 未配置）、状态机全流程、
用户权限（绑定校验）与员工代录。隔离：store 落临时目录，不碰真实库。"""
import sys, io, os, json, tempfile, shutil
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

TMP = os.path.join(tempfile.gettempdir(), "sync_materials_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store
store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP

from fastapi import HTTPException

FAIL = []
def check(cond, msg):
    print(("ok  " if cond else "FAIL ") + msg)
    if not cond: FAIL.append(msg)


def raises_http(fn, code):
    try:
        fn()
        return False
    except HTTPException as e:
        return e.status_code == code
    except Exception:
        return False


# ---------- 0) 严格口径（2026-12-02）：存量一律线下，只有手动同步过的才算在线 ----------
# 模拟旧库：手工建一个没有新列的 gens，插入历史数据后再 init 触发加列
with store._conn() as c:
    c.execute("""CREATE TABLE gens (
        id INTEGER PRIMARY KEY AUTOINCREMENT, no TEXT UNIQUE, type TEXT, client TEXT,
        mode TEXT, currency TEXT, filename TEXT, status TEXT, created_at TEXT)""")
    # 可见范围内的历史未签单（无签名列：由 init 的 ALTER 循环补默认值）
    c.execute("INSERT INTO gens(no,type,client,mode,currency,filename,status,created_at) "
              "VALUES('20261123001','car','老陈在管员端','default','HKD','a.docx','ok','2026-11-23 10:00:00')")
    # 可见起始日之前的未签单
    c.execute("INSERT INTO gens(no,type,client,mode,currency,filename,status,created_at) "
              "VALUES('20261120002','car','更早的历史单','default','HKD','b.docx','ok','2026-11-20 10:00:00')")
store.init()   # 首次 init：加列（默认 unsynced），不再补标 synced

check(store.get_gen("20261123001")["admin_sync_status"] == "unsynced",
      "严格口径：可见范围内的存量合同也是 unsynced（一律线下）")
check(store.get_gen("20261120002")["admin_sync_status"] == "unsynced",
      "可见起始日之前的未签合同保持 unsynced")

# 模拟「已部署过 8.1 迁移的服务器」：旧行被补标 synced 但无同步时间 → 再 init 应翻回
with store._conn() as c:
    c.execute("UPDATE gens SET admin_sync_status='synced', admin_synced_at='' WHERE no='20261123001'")
store.sync_to_admin("20261120002")   # 手动同步：synced + 落同步时间
store.init()   # 再次启动：幂等归位
check(store.get_gen("20261123001")["admin_sync_status"] == "unsynced",
      "部署即生效：8.1 迁移补标的行（synced 无同步时间）启动时翻回 unsynced")
check(store.get_gen("20261120002")["admin_sync_status"] == "synced"
      and store.get_gen("20261120002")["admin_synced_at"],
      "手动同步过的行（带同步时间）启动归位不误伤")


def add(no, type_key, client, created, status="ok", signed="", uid=None, sample=0):
    with store._conn() as c:
        c.execute(
            "INSERT INTO gens(no,type,client,mode,currency,filename,status,created_at,"
            "signed_path,signed_user_id,is_sample) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (no, type_key, client, "default", "HKD", f"{client}{type_key}.docx",
             status, created, signed, uid, sample))


# ---------- 1) 新合同默认未同步；同步幂等；失败单/示例单不可同步 ----------
add("20261128001", "car", "新客户甲", "2026-11-28 10:00:00", signed="x-已签.docx")
add("20261128002", "new_port", "新客户乙", "2026-11-28 11:00:00")
add("20261128003", "car", "失败单", "2026-11-28 12:00:00", status="failed")

check(store.get_gen("20261128001")["admin_sync_status"] == "unsynced",
      "init 之后新插入的合同默认 unsynced（归位 UPDATE 不影响新行）")

r1 = store.sync_to_admin("20261128001")
check(r1 and r1["admin_sync_status"] == "synced" and r1["admin_synced_at"], "同步：unsynced → synced，落同步时间")
at = r1["admin_synced_at"]
r2 = store.sync_to_admin("20261128001")
check(r2 and r2["admin_synced_at"] == at, "同步幂等：重复调用返回首次同步时间")
check(store.sync_to_admin("20261128003") is None, "失败合同不能同步")
check(store.sync_to_admin("00000000000") is None, "不存在的合同不能同步")
u = store.user_upsert_by_openid("o_test")
store.create_sample_gen("90000000001", u["id"], "测试用户", "示例.docx")
check(store.sync_to_admin("90000000001") is None, "示例合同不能同步")

# ---------- 2) 列表过滤：only_synced 只含在线合同；内部查询不受限 ----------
total_all, rows_all = store.contracts_query()
total_synced, rows_synced = store.contracts_query(only_synced=True)
nos_all = {r["no"] for r in rows_all}
nos_synced = {r["no"] for r in rows_synced}
check("20261128002" in nos_all and "20261128001" in nos_all, "内部合同管理：未同步合同不消失")
check("20261128002" not in nos_synced and "20261128001" in nos_synced, "only_synced=True 只返回在线合同")
check(total_synced < total_all, "only_synced 命中数小于全量")

# ---------- 3) _gen 同步校验：未同步对小程序/对外按「不存在」处理 ----------
from api import open_api, materials_api, routes
check(raises_http(lambda: open_api._gen("20261128002"), 404), "未同步合同走 _gen → 404（不暴露存在性）")
check(open_api._gen("20261128001")["no"] == "20261128001", "已同步合同 _gen 正常")
check(open_api._gen("20261128002", require_synced=False)["no"] == "20261128002",
      "require_synced=False 供工作台内部读取")
d = open_api._contract_detail("20261128001")
check(d.get("doc_status") == "none" and d.get("admin_sync_status") == "synced",
      "详情附带 doc_status 与 admin_sync_status")

open_list = open_api.list_contracts()
check(all(i["admin_sync_status"] == "synced" for i in open_list["items"]),
      "对外列表只含已同步合同")
check(all("doc_status" in it and "admin_sync_status" in it for it in routes.list_contracts()["items"]),
      "工作台列表附带 doc_status / admin_sync_status")

# ---------- 4) 资料清单快照：按业务类型下发 ----------
u2 = store.user_upsert_by_openid("o_test2")
store.sync_to_admin("20261128001")
add("20261127005", "car", "资料客户", "2026-11-27 09:00:00", signed="y-已签.docx", uid=u2["id"])
store.sync_to_admin("20261127005")

items, configured = materials_api._ensure_items("20261127005", store.get_gen("20261127005"))
check(configured and len(items) == 5, "卖车清单：5 项（4 必填 + 公司 BR/CR 按需）")
hk_id = next(i for i in items if i["item_key"] == "hk_id")
check(hk_id["min_photos"] == 2 and hk_id["required"] == 1, "香港身份证：必填、2 张")
br = next(i for i in items if i["item_key"] == "company_br")
check(br["conditional"] == 1, "公司 BR/CR：按需条目")
again, _ = materials_api._ensure_items("20261127005", store.get_gen("20261127005"))
check(len(again) == 5, "快照固化：二次查询不重复生成")

add("20261126006", "new_port", "两地牌客户", "2026-11-26 10:00:00", signed="z-已签.docx", uid=u2["id"])
store.sync_to_admin("20261126006")
items_np, cfg_np = materials_api._ensure_items("20261126006", store.get_gen("20261126006"))
check(cfg_np and len(items_np) == 15, "两地牌清单：15 项（牌簿 1 + 主/副司机各 7）")
veh = next(i for i in items_np if i["item_key"] == "veh_reg")
check(veh["required"] == 1 and veh["conditional"] == 0 and veh["person_role"] == "contract",
      "车辆牌簿：合同级必填")
drv = [i for i in items_np if i["person_role"] == "main_driver"]
check(len(drv) == 7 and all(i["conditional"] == 1 for i in drv),
      "司机条目全部按需（办牌时可暂不提供司机信息，后补）")
cn_lic = next(i for i in drv if i["item_key"] == "cn_license")
check(cn_lic["min_photos"] == 2, "内地驾驶证：正页＋副页共 2 张")
items_tg, _ = materials_api._ensure_items("20261126007", store.get_gen("20261126007")) if False else (None, None)

# 过户复用两地牌清单
add("20261126007", "transfer_gx", "过户客户", "2026-11-26 11:00:00", signed="w-已签.docx", uid=u2["id"])
store.sync_to_admin("20261126007")
items_tg, cfg_tg = materials_api._ensure_items("20261126007", store.get_gen("20261126007"))
check(cfg_tg and len(items_tg) == 15, "高新过户复用两地牌清单")

# 未配置类型
add("20261125008", "car_buy", "收车客户", "2026-11-25 10:00:00", signed="v-已签.docx", uid=u2["id"])
store.sync_to_admin("20261125008")
items_cb, cfg_cb = materials_api._ensure_items("20261125008", store.get_gen("20261125008"))
check(not cfg_cb and not items_cb, "收车未配置清单 → configured=False")

# ---------- 5) 用户端流程：草稿 → 提交 → 核验 → 齐全 ----------
from PIL import Image as PILImage
buf = io.BytesIO()
PILImage.new("RGB", (120, 90), (180, 40, 40)).save(buf, "PNG")
PNG = buf.getvalue()


class FakeFile:
    def __init__(self, data): self.file = io.BytesIO(data)


def item_by_key(no, key):
    return next(i for i in materials_api._items_of(no) if i["item_key"] == key)


# 权限：未绑定用户 404
u3 = store.user_upsert_by_openid("o_stranger")
check(raises_http(lambda: materials_api.my_materials("20261127005", u3), 404),
      "他人合同查资料 → 404")
check(materials_api.my_materials("20261127005", u2)["ok"] is True, "归属用户可读资料清单")
check(materials_api.my_materials("90000000001", u)["configured"] is False, "示例合同不下发资料清单")

# 上传：一张不够 2 张 → 未满足；未提交前是草稿 uploaded
it = item_by_key("20261127005", "hk_id")
res = materials_api.my_upload("20261127005", it["id"], FakeFile(PNG), u2)
check(res["item"]["status"] == "uploaded" and len(res["item"]["files"]) == 1, "上传第 1 张：草稿 uploaded")
check(os.path.exists(os.path.join(store.DATA_DIR, res["item"]["files"][0])), "照片已落盘 uploads/docs/{no}/")
materials_api.my_upload("20261127005", it["id"], FakeFile(PNG), u2)
res = materials_api.my_upload("20261127005", it["id"], FakeFile(PNG), u2)
check(len(res["item"]["files"]) == 3, "一项可多张（追加语义）")
res = materials_api.my_delete_file("20261127005", it["id"], 2, u2)
check(len(res["item"]["files"]) == 2, "删除单张")
check(store.user_get(u2["id"]).get("doc_consent_at"), "首次上传记录隐私说明同意时间")

# 非图片内容 → 422
check(raises_http(lambda: materials_api.my_upload("20261127005", it["id"], FakeFile(b"not-image"), u2), 422),
      "非法图片 → 422")

# info 填写
hk_contact = item_by_key("20261127005", "hk_contact")
res = materials_api.my_save_info("20261127005", hk_contact["id"], {"value": "+852 6123 4567 / a@b.com"}, u2)
check(res["item"]["status"] == "uploaded" and res["item"]["value"], "信息类填写为草稿")

# 提交：必填不齐 → 422（hk_license、addr_proof 未传）
check(raises_http(lambda: materials_api.my_submit("20261127005", u2), 422), "必填不齐不能提交")
check(raises_http(lambda: materials_api.my_submit("20261127005", u2), 422) is True, "")

payload = materials_api.my_materials("20261127005", u2)
check(payload["doc_status"] == "draft", "有草稿未提交 → doc_status=draft")

hk_lic = item_by_key("20261127005", "hk_license")
materials_api.my_upload("20261127005", hk_lic["id"], FakeFile(PNG), u2)
materials_api.my_upload("20261127005", hk_lic["id"], FakeFile(PNG), u2)
addr = item_by_key("20261127005", "addr_proof")
materials_api.my_upload("20261127005", addr["id"], FakeFile(PNG), u2)

payload = materials_api.my_submit("20261127005", u2)
check(payload["doc_status"] == "reviewing" and payload["doc_submitted_at"], "提交 → 审核中，落提交时间")
check(all(i["status"] == "pending" for i in payload["items"] if i["status"] != "missing"),
      "已上传项 uploaded → pending")
check(raises_http(lambda: materials_api.my_submit("20261127005", u2), 409), "重复提交 → 409")

# 锁定：待核验项不能改
check(raises_http(lambda: materials_api.my_upload("20261127005", it["id"], FakeFile(PNG), u2), 422),
      "待核验项不能继续上传")

# 公司核验：退回 → correction；重传 → pending；全部通过 → done
hk_id2 = item_by_key("20261127005", "hk_id")
res = materials_api.staff_review("20261127005", hk_id2["id"], {"action": "reject", "reason": "照片模糊，请重拍"})
check(res["item"]["status"] == "rejected" and "模糊" in res["item"]["reject_reason"], "退回必填原因并留痕")
check(res["doc_status"] == "correction", "有退回 → doc_status=correction")
# doc_rejected_bulk（2026-12-04）：小程序列表卡「N 項需補正」用，口径必须与 correction 判定一致
rj = materials_api.doc_rejected_bulk(["20261127005"])
check(rj.get("20261127005") == 1, "doc_rejected_bulk：1 项必填被退回 → 1")
check(materials_api.doc_status_bulk(["20261127005"]).get("20261127005") == "correction",
      "doc_rejected_bulk>0 时 doc_status 必为 correction（两处口径不打架）")
check(raises_http(lambda: materials_api.staff_review("20261127005", hk_id2["id"], {"action": "reject", "reason": "x"}), 422),
      "只有待核验项可审核（rejected 不能重复审）")
res = materials_api.my_upload("20261127005", hk_id2["id"], FakeFile(PNG), u2)
check(res["item"]["status"] == "pending" and not res["item"]["reject_reason"], "客户重传 → 回到待核验，原因清空")
check(materials_api.doc_rejected_bulk(["20261127005"]).get("20261127005") == 0,
      "doc_rejected_bulk：重传后退回数归 0")
materials_api.staff_review("20261127005", hk_id2["id"], {"action": "approve"})
materials_api.staff_review("20261127005", hk_lic["id"], {"action": "approve"})
materials_api.staff_review("20261127005", addr["id"], {"action": "approve"})
materials_api.staff_review("20261127005", hk_contact["id"], {"action": "approve"})
payload = materials_api.my_materials("20261127005", u2)
check(payload["doc_status"] == "done", "必填项全部核验通过 → 资料已齐全")

# ---------- 6) 员工代录：线下（未同步、未签）合同可由员工登记 ----------
add("20261124009", "immigration", "现场客户", "2026-11-24 15:00:00")   # 未同步、未签
items_ir, _ = materials_api._ensure_items("20261124009", store.get_gen("20261124009"))
cn_id = next(i for i in items_ir if i["item_key"] == "cn_id")
res = materials_api.staff_upload("20261124009", cn_id["id"], FakeFile(PNG), by="tester")
check(res["item"]["status"] == "uploaded" and res["item"]["uploaded_by"] == "staff:tester",
      "线下未签合同可代录，staff 留痕")
cn_phone = next(i for i in items_ir if i["item_key"] == "cn_phone")
res = materials_api.staff_save_info("20261124009", cn_phone["id"], {"value": "13800138000"})
check(res["item"]["status"] == "uploaded", "代录信息类：直接保存")
bulk = materials_api.doc_status_bulk(["20261124009"])
check(bulk.get("20261124009") == "draft", "doc_status_bulk：代录后为 draft")

print()
print("总体:", "全部通过" if not FAIL else f"存在失败 {len(FAIL)} 项")
sys.exit(1 if FAIL else 0)
