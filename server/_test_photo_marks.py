# -*- coding: utf-8 -*-
"""圖級退回 · 一鍵替換 離線測試（2026-12-03）：
file_marks 標記（圖級退回/重複標記防護/rejected 項可繼續標記）、replace_idx 原位替換
（槽位覆蓋/舊圖刪除/部分替換保餘標記/追加不清退回）、approve 清標記、整項退回語義零變化
（不寫標記、pending-only、老端重傳回 pending）、刪除對齊、舊數據兼容。
隔離：store 落臨時目錄，不碰真實庫。"""
import io
import json
import os
import shutil
import sys
import tempfile

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

TMP = os.path.join(tempfile.gettempdir(), "photo_marks_test")
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP)

from api import store, materials_api
from fastapi import HTTPException

store.DB_PATH = os.path.join(TMP, "t.db")
store.DATA_DIR = TMP
store.OUT_DIR = TMP
store.init()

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

def jpg_bytes():
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (80, 60), (200, 60, 60)).save(b, "JPEG")
    return b.getvalue()

def disk_path(rel):
    return os.path.join(store.DATA_DIR, rel)

def doc_status():
    return materials_api.doc_status_bulk([NO])[NO]

class F:
    """假 UploadFile：只用到 .file。"""
    def __init__(self, raw): self.file = io.BytesIO(raw)

# 夾具：一張已簽、已提交資料的 car 合同
NO = "20261203001"
with store._conn() as c:
    c.execute("INSERT INTO gens(no,type,client,mode,currency,filename,status,created_at,"
              "signed_path,signed_user_id,doc_submitted_at,admin_sync_status) "
              "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
              (NO, "car", "陳大文", "default", "HKD", "x.docx", "ok",
               "2026-12-03 10:00:00", "signed.docx", 1, "2026-12-03 10:30:00", "synced"))
rec = store.get_gen(NO)
items, configured = materials_api._ensure_items(NO, rec)
check(configured, "清單按 car 模板固化")
it = next(x for x in items if x["item_key"] == "hk_id")
IT_ID = it["id"]

# 上傳兩張（合同已提交 → 直接 pending）
materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), by="test")
materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), by="test")
it = materials_api._get_item_or_404(NO, IT_ID)
check(it["status"] == "pending" and len(json.loads(it["files"])) == 2, "已提交合同上傳兩張 → pending")

# ---------- 1) 圖級退回：只標 idx=1 ----------
r = materials_api.staff_review(NO, IT_ID, {"action": "reject", "file_idx": 1, "reason": "反面模糊，請重拍"})
it = materials_api._get_item_or_404(NO, IT_ID)
marks = json.loads(it["file_marks"])
check(it["status"] == "rejected", "圖級退回：項變 rejected")
check(marks[0] is None and marks[1]["status"] == "rejected" and marks[1]["reason"] == "反面模糊，請重拍",
      "只標記 idx=1，idx=0 無標記")
check(it["reject_reason"] == "反面模糊，請重拍", "項級 reject_reason=標記原因（舊端可顯示）")
pub = materials_api._item_public(it)
check(len(pub["file_marks"]) == 2 and pub["file_marks"][1]["reason"] == "反面模糊，請重拍",
      "_item_public 下發 file_marks")
check(r["doc_status"] == "correction", "doc_status → correction")

# ---------- 2) rejected 項可繼續標記另一張（正反面先後發現問題是常態） ----------
r = materials_api.staff_review(NO, IT_ID, {"action": "reject", "file_idx": 0, "reason": "正面反光"})
it = materials_api._get_item_or_404(NO, IT_ID)
marks = json.loads(it["file_marks"])
check(marks[0]["reason"] == "正面反光" and marks[1]["reason"] == "反面模糊，請重拍",
      "rejected 項上繼續逐張標記")
check(it["reject_reason"] == "正面反光；反面模糊，請重拍", "項級原因=兩條標記拼接")

# ---------- 3) 防護：重複標記/越界/非法 idx/整項退回已退回項 ----------
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "file_idx": 1, "reason": "再標"}), 422), "重複標記同一張 → 422")
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "file_idx": 5, "reason": "越界"}), 404), "file_idx 越界 → 404")
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "file_idx": "abc", "reason": "x"}), 422), "file_idx 非法 → 422")
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "reason": "整項再退"}), 422), "rejected 項整項退回 → 422（請逐張標記）")

# ---------- 4) 部分替換：只換反面，正面標記保留 ----------
it = materials_api._get_item_or_404(NO, IT_ID)
old_rel = json.loads(it["files"])[1]
check(os.path.exists(disk_path(old_rel)), "舊圖在盤上")
materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), by="test", replace_idx=1)
it = materials_api._get_item_or_404(NO, IT_ID)
files = json.loads(it["files"])
marks = json.loads(it["file_marks"])
check(len(files) == 2 and files[1] != old_rel, "替換後槽位數不變、路徑已換新")
check(not os.path.exists(disk_path(old_rel)) and os.path.exists(disk_path(files[1])), "舊圖刪除、新圖落盤")
check(marks[0] and marks[0]["reason"] == "正面反光" and marks[1] is None, "部分替換：另一張標記保留")
check(it["status"] == "rejected" and it["reject_reason"] == "正面反光",
      "仍有標記 → 保持 rejected，原因為剩餘標記")
check(doc_status() == "correction", "doc_status 保持 correction")

# ---------- 5) 追加上傳不清退回（帶標記項） ----------
materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), by="test")
it = materials_api._get_item_or_404(NO, IT_ID)
check(len(json.loads(it["files"])) == 3 and it["status"] == "rejected"
      and it["reject_reason"] == "正面反光", "追加上傳不清退回：仍 rejected、標記保留")

# ---------- 6) 全部替換完 → 回 pending、原因清空 ----------
marks = materials_api._marks_load(it)
last_idx = next(i for i, m in enumerate(marks) if m)   # 剩余标记位（追加后仍在 idx0）
materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), by="test", replace_idx=last_idx)
it = materials_api._get_item_or_404(NO, IT_ID)
check(it["status"] == "pending" and json.loads(it["file_marks"]) == [] and it["reject_reason"] == "",
      "最後一個標記替換完 → pending、標記歸空、原因清空")
check(doc_status() == "reviewing", "doc_status → reviewing")

# ---------- 7) 整項退回語義零變化（不寫標記、pending-only、老端重傳回 pending） ----------
r = materials_api.staff_review(NO, IT_ID, {"action": "reject", "reason": "整項重拍"})
it = materials_api._get_item_or_404(NO, IT_ID)
check(it["status"] == "rejected", "整項退回：項變 rejected")
check(json.loads(it["file_marks"]) == [], "整項退回：不寫標記（歷史語義零變化）")
check(it["reject_reason"] == "整項重拍", "整項退回：原因照舊")
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "reason": "整項再退"}), 422), "rejected 項整項退回 → 422")
res = materials_api.my_upload(NO, IT_ID, F(jpg_bytes()), user={"id": 1})
it = materials_api._get_item_or_404(NO, IT_ID)
check(res["item"]["status"] == "pending" and it["reject_reason"] == "",
      "老端流程：整項退回後重傳 → 回 pending、原因清空（零影響）")

# ---------- 8) approve 清全部標記；approved 不可替換/不可再審 ----------
materials_api.staff_review(NO, IT_ID, {"action": "reject", "file_idx": 0, "reason": "模糊"})
materials_api.staff_review(NO, IT_ID, {"action": "approve"})
it = materials_api._get_item_or_404(NO, IT_ID)
check(it["status"] == "approved" and json.loads(it["file_marks"]) == [], "approve → approved + 標記清空")
check(raises_http(lambda: materials_api.staff_review(NO, IT_ID,
      {"action": "reject", "file_idx": 0, "reason": "x"}), 422), "approved 項不可再審 → 422")
check(raises_http(lambda: materials_api.staff_upload(NO, IT_ID, F(jpg_bytes()), replace_idx=0), 422),
      "approved 項替換 → 422")

# ---------- 9) replace 校驗：無標記 → 422；越界 → 404 ----------
it2 = next(x for x in materials_api._items_of(NO) if x["item_key"] == "addr_proof")
materials_api.staff_upload(NO, it2["id"], F(jpg_bytes()), by="test")
check(raises_http(lambda: materials_api.staff_upload(NO, it2["id"], F(jpg_bytes()), replace_idx=0), 422),
      "未被標記的圖不可 replace → 422")
check(raises_http(lambda: materials_api.staff_upload(NO, it2["id"], F(jpg_bytes()), replace_idx=9), 404),
      "replace_idx 越界 → 404")

# ---------- 10) 刪除對齊：標記 idx1 後刪 idx0，標記前移 ----------
materials_api.staff_upload(NO, it2["id"], F(jpg_bytes()), by="test")
materials_api.staff_review(NO, it2["id"], {"action": "reject", "file_idx": 1, "reason": "第二張模糊"})
it2 = materials_api._get_item_or_404(NO, it2["id"])
it2 = materials_api._delete_file(it2, 0)
marks = json.loads(it2["file_marks"])
check(len(marks) == 1 and marks[0] and marks[0]["reason"] == "第二張模糊",
      "刪除 idx0 後標記前移對齊（idx1→idx0）")

# ---------- 11) 舊數據兼容：file_marks 為空串 ----------
it2["file_marks"] = ""
pub = materials_api._item_public(it2)
check(all(m is None for m in pub["file_marks"]) and len(pub["file_marks"]) == len(pub["files"]),
      "舊數據 file_marks 空串 → 下發與 files 對齊的全無標記")

print()
print("總體: " + ("全部通過" if not FAIL else f"{len(FAIL)} 項失敗"))
sys.exit(1 if FAIL else 0)
