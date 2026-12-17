# -*- coding: utf-8 -*-
"""外部合同盖章：信号识别离线测试（真模板 + 临时构造样本，不碰真实数据）。"""
import io, os, sys, tempfile
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))

from engine.external_seal import analyze, identify, ScanLikePDF, extract_text_docx

TMP = tempfile.mkdtemp(prefix="ext_seal_test_")
FAIL = []
def check(cond, msg):
    print(("ok  " if cond else "FAIL ") + msg)
    if not cond: FAIL.append(msg)

TPL = os.path.join(ROOT, "server", "templates", "高才移民合同.docx")

# 1) 真高才模板 → ok（公司名+编号+联系人+电话命中；繁体项模板本就没有，不算）
r = analyze(TPL)
check(r["verdict"] == "ok", f"真模板判定 ok（实际 {r['verdict']}）")
sig = {s["nm"]: s["hit"] for s in r["signals"]}
check(all(v for k, v in sig.items() if k != "公司名（繁体）"), "真模板 4 项信号命中（繁体除外）")

# 2) 全无信号 → reject
p = os.path.join(TMP, "无信号.docx")
from docx import Document
d = Document(); d.add_paragraph("租 车协议\n甲方：宏达租赁有限公司\n乙方：王小明")
d.save(p)
check(analyze(p)["verdict"] == "reject", "无信号 docx → reject")

# 3) 仅联系人+电话（公司名/编号无）→ weak 放行
p = os.path.join(TMP, "仅辅助.docx")
d = Document(); d.add_paragraph("补充协议\n联系人：陈焕明\n电话：98702065")
d.save(p)
r = analyze(p)
check(r["verdict"] == "weak", f"仅辅助信号 → weak 放行（实际 {r['verdict']}）")

# 4) 仅联系人单独命中 → weak（她拍板：辅助任一命中即放行）
p = os.path.join(TMP, "仅联系人.docx")
d = Document(); d.add_paragraph("确认书\n兹确认 陈焕明 为本项目联络人")
d.save(p)
check(analyze(p)["verdict"] == "weak", "仅联系人 → weak 放行")

# 5) 繁体公司名 → ok
p = os.path.join(TMP, "繁体.docx")
d = Document(); d.add_paragraph("乙方（服務方）：華星資源開發有限公司")
d.save(p)
check(analyze(p)["verdict"] == "ok", "繁体公司名 → ok")

# 6) 扫描件 PDF（无文本层）→ ScanLikePDF
from reportlab.pdfgen import canvas as rl_canvas
from PIL import Image as PILImage
p = os.path.join(TMP, "扫描件.pdf")
c = rl_canvas.Canvas(p)
img = PILImage.new("RGB", (400, 200), (240, 240, 240))
c.drawImage(img.__class__() if False else os.path.join(TMP, "x.png"), 0, 0) if False else None
# 直接画一个不带文字的矩形（无文本对象）
c.rect(0, 0, 595, 842, fill=1, stroke=0)
c.save()
try:
    analyze(p)
    check(False, "扫描件应报 ScanLikePDF")
except ScanLikePDF:
    check(True, "无文本层 PDF → ScanLikePDF 拒绝")

# 7) .doc 扩展名 → reject-format
r = analyze(os.path.join(TMP, "老格式.doc"))
check(r["verdict"] == "reject-format", "非 docx/pdf 扩展名 → reject-format")

# 8) 页眉藏信号也能命中（信号可能只在页眉）
p = os.path.join(TMP, "页眉信号.docx")
d = Document()
d.sections[0].header.paragraphs[0].text = "華星資源開發有限公司 · 服务协议"
d.add_paragraph("本协议由双方签署")
d.save(p)
check(analyze(p)["verdict"] == "ok", "页眉中的公司名可命中")

# ===== 引擎：角色判定 =====
from engine.external_seal import detect_role, find_sign_cell, find_sign_para, stamp_docx, \
    find_sign_label_pdf, stamp_pdf

TPL_CAR = os.path.join(ROOT, "server", "templates", "1-卖车-香港车辆买卖合约.docx")

# 9) docx 表格同行标签：高才=乙方 / 卖车=甲方（角色随业务翻转）
from docx import Document as DocxDoc
doc_imm = DocxDoc(TPL)
r = detect_role(extract_text_docx(TPL), doc_imm)
check(r["role"] == "乙方", f"高才模板角色=乙方（实际 {r['role']}）")
r = detect_role(extract_text_docx(TPL_CAR), DocxDoc(TPL_CAR))
check(r["role"] == "甲方", f"卖车模板角色=甲方（实际 {r['role']}）")

# 10) 无表文本窗口：公司名前最近的「乙方」
r = detect_role("甲方：王小明\n联系方式略。\n本协议由乙方：华星资源开发有限公司 提供服务。")
check(r["role"] == "乙方", f"文本窗口角色=乙方（实际 {r['role']}）")

# ===== 引擎：签署区定位（docx） =====
t_cell = find_sign_cell(doc_imm)
check(t_cell is not None, "高才模板定位到签署表")
check("华星" in t_cell[1].text, "签署表公司格含公司名")
t_cell_car = find_sign_cell(DocxDoc(TPL_CAR))
check(t_cell_car is not None and "华星" in t_cell_car[1].text, "卖车模板定位到签署表甲方格")

# ===== 引擎：docx 落章 =====
out_imm = os.path.join(TMP, "外盖章-高才.docx")
r = stamp_docx(TPL, out_imm)
check(r.get("ok"), f"高才 docx 落章 ok（{r}）")
d2 = DocxDoc(out_imm)
cell2 = find_sign_cell(d2)[1]
pics = len(cell2._tc.xpath(".//pic:pic"))
check(pics == 1, f"公司格 1 张合成图（实际 {pics}）")
all_txt = extract_text_docx(out_imm)
check("华星资源开发有限公司" in all_txt and "日期" in all_txt, "落章后文本完好（含表格）")
out_car = os.path.join(TMP, "外盖章-卖车.docx")
r = stamp_docx(TPL_CAR, out_car)
check(r.get("ok"), f"卖车 docx 落章 ok（{r}）")

# ===== 引擎：pdf 定位 + 落章 =====
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.pdfgen.canvas import Canvas
p_pdf = os.path.join(TMP, "测试协议.pdf")
c = Canvas(p_pdf, pagesize=(595, 842))
c.setFont("Helvetica", 12)
c.drawString(200, 700, "RENEWAL SERVICE AGREEMENT")
c.setFont("SimSun" if "SimSun" in c.getAvailableFonts() else "Helvetica", 12)
try:
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    pdfmetrics.registerFont(TTFont("MSYH", r"C:\Windows\Fonts\msyh.ttc"))
    c.setFont("MSYH", 12)
except Exception:
    pass
c.drawString(56, 660, "甲方（签字）：")
c.drawString(300, 660, "乙方（签字／盖章）：")     # 现实签名行后是空白线
c.drawString(56, 700, "服务方：华星资源开发有限公司（陈焕明）")
c.line(300, 620, 553, 620)   # 乙方签名线
c.drawString(300, 596, "日 期：＿＿＿＿年＿＿月＿＿日")
c.save()
anchor = find_sign_label_pdf(p_pdf, "乙方")
check(anchor is not None, "pdf 定位到乙方签署标签")
check(anchor["side"] == "right", f"标签在右侧（实际 {anchor['side']}）")
check(anchor["line_y"] is not None and 610 < anchor["line_y"] < 628,
      f"签名线检测 y≈620（实际 {anchor['line_y'] and round(anchor['line_y'],1)}）")
out_pdf = os.path.join(TMP, "外盖章.pdf")
r = stamp_pdf(p_pdf, out_pdf)
check(r.get("ok"), f"pdf 落章 ok（{r if not r.get('ok') else ''}）")
check(r.get("sign_overlap_pt2", 1) <= 1.0, f"签名图零压字（overlap={r.get('sign_overlap_pt2')}pt²）")
from pypdf import PdfReader
rr = PdfReader(out_pdf)
xo = rr.pages[0].get("/Resources", {}).get("/XObject", {})
n_img = sum(1 for k, v in (xo.items() if xo else []) if v.get_object().get("/Subtype") == "/Image")
check(len(rr.pages) == 1 and n_img == 2, f"输出 1 页含 2 图（实际 {len(rr.pages)} 页 {n_img} 图）")
check("乙方（签字／盖章）" in rr.pages[0].extract_text() or "签字" in rr.pages[0].extract_text(),
      "落章后文本完好")

# ===== API 层（直调核心函数，不起 HTTP） =====
from api.external_api import analyze_bytes, apply_bytes

with open(TPL, "rb") as f:
    tpl_bytes = f.read()
r = analyze_bytes(tpl_bytes, "高才移民合同.docx")
check(r["verdict"] == "ok" and r["role"]["role"] == "乙方", "API analyze 真模板 ok+乙方")
check(r["anchor"]["mode"] == "auto", "API docx 锚点 auto")
check("preview_png_b64" not in r, "docx 无服务端预览图（前端 docx-preview 渲染）")

r = analyze_bytes(b"%PDF-1.4 broken", "坏.pdf")
check(r["verdict"] == "corrupt" and "error" in r, f"坏 pdf → corrupt 拒绝（{r.get('error','')[:30]}）")

# pdf analyze：用测试样本（上面构造的 p_pdf）
with open(p_pdf, "rb") as f:
    pdf_bytes = f.read()
r = analyze_bytes(pdf_bytes, "测试协议.pdf")
check(r["verdict"] == "ok" and r["role"]["role"] == "乙方", "API pdf analyze ok+乙方")
check(r["anchor"]["mode"] == "auto" and r["anchor"]["anchor"]["side"] == "right", "API pdf 锚点右侧")
check("preview_png_b64" in r and r["anchor"]["anchor"].get("line_y"), "pdf 附签署页预览图+线坐标")

# apply：docx → bytes 带 1 图；pdf → bytes
res = apply_bytes(tpl_bytes, "高才移民合同.docx")
check(not isinstance(res, dict) and len(res) == 3, "API apply docx 返回 (bytes, 文件名, meta)")
check(res[1] == "高才移民合同-已盖章.docx", f"下载名带已盖章（{res[1]}）")
d3 = DocxDoc(io.BytesIO(res[0]))
check(len(find_sign_cell(d3)[1]._tc.xpath(".//pic:pic")) == 1, "apply 产物公司格 1 图")
res2 = apply_bytes(pdf_bytes, "测试协议.pdf")
check(not isinstance(res2, dict) and res2[0][:4] == b"%PDF", "API apply pdf 返回 PDF bytes")
check(res2[1] == "测试协议-已盖章.pdf", f"pdf 下载名（{res2[1]}）")

# manual 场景：无签署区的 docx → manual 提示
p = os.path.join(TMP, "无签署区.docx")
d = Document(); d.add_paragraph("由华星资源开发有限公司提供服务")
d.save(p)
with open(p, "rb") as f:
    r = analyze_bytes(f.read(), "无签署区.docx")
check(r["anchor"]["mode"] == "manual", f"无签署区 → manual（{r['anchor']}）")

# ===== 手动落点路径（修复）：定位失败 PDF 也有预览/可落章/坐标不倒置 =====
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
try:
    pdfmetrics.registerFont(TTFont("MSYH", r"C:\Windows\Fonts\msyh.ttc"))
    mfont = "MSYH"
except Exception:
    mfont = "Helvetica"

manual_p = os.path.join(TMP, "无签署标签.pdf")
cm_pdf = Canvas(manual_p, pagesize=(595, 842))
cm_pdf.setFont(mfont, 12)
cm_pdf.drawString(56, 700, "服务协议")
cm_pdf.drawString(56, 680, "服务方：华星资源开发有限公司")
cm_pdf.drawString(56, 660, "电话：98702065")
cm_pdf.save()
with open(manual_p, "rb") as f:
    manual_bytes = f.read()

r = analyze_bytes(manual_bytes, "无签署标签.pdf")
check(r.get("verdict") in ("ok", "weak"), f"manual pdf 识别放行（{r.get('verdict')}）")
check(r["anchor"]["mode"] == "manual", "manual pdf 锚点 manual")
check("preview_png_b64" in r and "preview_pt" in r, "manual pdf 也返回预览图+坐标")
check(r["anchor"].get("page_idx") == 0, "manual pdf 默认预览页 idx=0")

# y=120 是距页面顶部距离；脚本复位后落章应出现在页面上部（镜像 bug 会跑到下部）
res_m = apply_bytes(manual_bytes, "无签署标签.pdf", {"pt": {"x": 100, "y": 120}, "page_idx": 0})
check(not isinstance(res_m, dict) and res_m[0][:4] == b"%PDF", "manual pdf 落章不崩且返回 PDF bytes")
check(res_m[1] == "无签署标签-已盖章.pdf", f"manual pdf 下载名（{res_m[1]}）")
pdfium_t = __import__("pypdfium2")
img_m = pdfium_t.PdfDocument(io.BytesIO(res_m[0]))[0].render(scale=1).to_pil().convert("RGB")
pm = img_m.load()
ys_m = [y for y in range(img_m.size[1]) for x in range(img_m.size[0])
        if abs(pm[x, y][0] - pm[x, y][1]) > 18 or abs(pm[x, y][1] - pm[x, y][2]) > 18
        or abs(pm[x, y][0] - pm[x, y][2]) > 18]
check(bool(ys_m) and min(ys_m) < 300,
      f"手动落点 y=120 落在页面上部（实际 min_y={min(ys_m) if ys_m else '无'}）")

# 多页 PDF：manual 默认页取最后一个含公司名的页
mp_p = os.path.join(TMP, "两页.pdf")
cm_mp = Canvas(mp_p, pagesize=(595, 842))
cm_mp.setFont(mfont, 12)
cm_mp.drawString(56, 700, "第一页 华星资源开发有限公司 本页为客户资料说明与条款概览内容")
cm_mp.showPage()
cm_mp.setFont(mfont, 12)
cm_mp.drawString(56, 700, "第二页 华星资源开发有限公司 本页为双方签署确认条款与日期填写区域")
cm_mp.save()
with open(mp_p, "rb") as f:
    r2 = analyze_bytes(f.read(), "两页.pdf")
check(r2["anchor"]["mode"] == "manual" and r2["anchor"].get("page_idx") == 1,
      f"多页 manual 默认页=最后含公司名页（{r2['anchor'].get('page_idx')}）")

# 多页落章：page_idx 指向第 2 页时只在第 2 页出现彩色印迹
res_mp = apply_bytes(open(mp_p, "rb").read(), "两页.pdf",
                     {"pt": {"x": 100, "y": 120}, "page_idx": 1})
check(not isinstance(res_mp, dict), "多页 manual 落章成功")
if not isinstance(res_mp, dict):
    pdf_mp = pdfium_t.PdfDocument(io.BytesIO(res_mp[0]))
    def _has_stamp(page_i):
        im = pdf_mp[page_i].render(scale=1).to_pil().convert("RGB")
        px = im.load()
        return any(abs(px[x, y][0] - px[x, y][1]) > 18 or abs(px[x, y][1] - px[x, y][2]) > 18
                   or abs(px[x, y][0] - px[x, y][2]) > 18
                   for y in range(im.size[1]) for x in range(im.size[0]))
    check(len(pdf_mp) == 2 and not _has_stamp(0) and _has_stamp(1),
          "多页 manual 落章仅落在 page_idx=1")

# docx 无签署区：apply 层返回 manual 错误（前端按钮禁用，不静默落错位置）
with open(p, "rb") as f:
    res_d = apply_bytes(f.read(), "无签署区.docx")
check(isinstance(res_d, dict) and res_d.get("manual") is True, "无签署区 docx → apply 返回 manual 错误")

# 非 docx/pdf（API 层返回结构，前端对应分支）
rf = analyze_bytes(b"abc", "notes.txt")
check(rf.get("verdict") == "reject-format" and "role" not in rf and "anchor" not in rf,
      "API 非支持格式 → reject-format 且无 role/anchor")

# HTTP 端点：超上限在读入处直接 413
import asyncio
import api.external_api as EXA
from fastapi import HTTPException

class _FakeUpload:
    def __init__(self, data, name): self._data, self.filename = data, name
    async def read(self, n=-1):
        return self._data if n is None or n < 0 else self._data[:n]

async def _cap_status(coro):
    try:
        await coro
        return 200
    except HTTPException as h:
        return h.status_code

old_cap = EXA.MAX_UPLOAD_BYTES
try:
    EXA.MAX_UPLOAD_BYTES = 16
    st_a = asyncio.run(_cap_status(EXA.analyze_endpoint(_FakeUpload(b"x" * 17, "big.pdf"))))
    st_b = asyncio.run(_cap_status(EXA.apply_endpoint(_FakeUpload(b"x" * 17, "big.pdf"), "")))
finally:
    EXA.MAX_UPLOAD_BYTES = old_cap
check(st_a == 413 and st_b == 413, f"上传超限 → analyze/apply 均 413（实际 {st_a}/{st_b}）")

# 临时文件：analyze/apply 正常路径结束后均清理输入与输出临时文件
_tracked = []
_orig_save = EXA._save_temp
def _track_save(data, filename):
    path = _orig_save(data, filename)
    _tracked.append(path)
    return path
EXA._save_temp = _track_save
try:
    EXA.analyze_bytes(manual_bytes, "无签署标签.pdf")
    EXA.apply_bytes(manual_bytes, "无签署标签.pdf", {"pt": {"x": 100, "y": 120}, "page_idx": 0})
finally:
    EXA._save_temp = _orig_save
check(len(_tracked) == 2 and all(not os.path.exists(p) for p in _tracked)
      and all(not os.path.exists(p + ".out.pdf") for p in _tracked),
      "analyze/apply 临时文件已清理")

print()
print("总体:", "全部通过" if not FAIL else f"存在失败 {len(FAIL)} 项")
sys.exit(1 if FAIL else 0)
