# -*- coding: utf-8 -*-
"""外部合同盖章：上传 docx/pdf → 我方信号识别 → 公司角色判定 → 签署区定位 → 落章。

信号识别规则（她 2026-12-16 拍板）：
  主判据=公司名（简体/繁体）命中 → 直接放行；
  公司名未命中但辅助信号（注册编号/联系人/电话）任一命中 → 放行（weak）；
  全部未命中 → 拒绝。PDF 无文本层 → 扫描件拒绝。
落章策略：签 1.6in / 章 1.3in 与系统生成一致，尺寸绝不缩；
  章可骑签名线/压签尾/轻压正文；签名图绝不压字（她拍板）。
落章前必经预览确认。核心链路不接 LLM。
"""
import io
import os
import re

COMPANY_FULL = "华星资源开发有限公司"
COMPANY_FULL_TC = "華星資源開發有限公司"
REG_NO = "77788156"
CONTACTS = ("陈焕明", "陳煥明")
PHONE = "98702065"

DOCX_EXT = ".docx"          # 老 .doc 不收：二进制格式，python-docx 打不开
PDF_EXT = ".pdf"


class ScanLikePDF(ValueError):
    """PDF 无文本层（扫描件），无法处理。"""


# ---------- 文本提取 ----------

def extract_text_docx(path: str) -> str:
    """docx 全 story 文本：正文段落+表格+页眉页脚（信号可能藏在任何位置）。"""
    from docx import Document
    doc = Document(path)
    parts = [p.text for p in doc.paragraphs]

    def walk_table(t):
        seen = set()
        for row in t.rows:
            for c in row.cells:
                if c._tc in seen:
                    continue
                seen.add(c._tc)
                parts.extend(p.text for p in c.paragraphs)
                for inner in c.tables:
                    walk_table(inner)

    for t in doc.tables:
        walk_table(t)
    for sec in doc.sections:
        for part in (sec.header, sec.footer):
            parts.extend(p.text for p in part.paragraphs)
            for t in part.tables:
                walk_table(t)
    return "\n".join(parts)


def extract_text_pdf(path: str, min_chars_per_page: int = 20) -> str:
    """pdf 全文本。整卷平均每页字符数过低 → 判扫描件（ScanLikePDF）。"""
    import pypdfium2 as pdfium
    pdf = pdfium.PdfDocument(path)
    try:
        n = len(pdf)
        pages = []
        for i in range(n):
            pages.append(pdf[i].get_textpage().get_text_range())
    finally:
        pdf.close()
    total = sum(len(t) for t in pages)
    if total < min_chars_per_page * n:
        raise ScanLikePDF(f"未检测到文本层（扫描件）：{n} 页共 {total} 字符")
    return "\n".join(pages)


# ---------- 信号识别 ----------

def identify(text: str) -> dict:
    """→ {verdict: ok|weak|reject, signals: [{nm, hit, dt}]}"""
    has = lambda s: s in text
    signals = [
        {"nm": "公司全名", "hit": has(COMPANY_FULL),
         "dt": "命中" if has(COMPANY_FULL) else "未命中"},
        {"nm": "公司名（繁体）", "hit": has(COMPANY_FULL_TC),
         "dt": "命中" if has(COMPANY_FULL_TC) else "未命中"},
        {"nm": "注册编号", "hit": has(REG_NO), "dt": REG_NO if has(REG_NO) else "未命中"},
    ]
    contact_hit = any(has(c) for c in CONTACTS)
    phone_hit = has(PHONE)
    signals.append({"nm": "联系人", "hit": contact_hit,
                    "dt": next((c for c in CONTACTS if has(c)), "未命中")})
    signals.append({"nm": "联络电话", "hit": phone_hit,
                    "dt": PHONE if phone_hit else "未命中"})

    name_hit = signals[0]["hit"] or signals[1]["hit"]
    aux_hit = signals[2]["hit"] or contact_hit or phone_hit
    if name_hit:
        verdict = "ok"
    elif aux_hit:
        verdict = "weak"      # 她拍板：辅助信号命中即放行
    else:
        verdict = "reject"
    return {"verdict": verdict, "signals": signals}


# ---------- 入口 ----------

def analyze(path: str) -> dict:
    """→ {kind, text?, verdict, signals, error?}；扫描件/未知扩展名在此拦截。"""
    ext = os.path.splitext(path)[1].lower()
    if ext == DOCX_EXT:
        text = extract_text_docx(path)
        kind = "docx"
    elif ext == PDF_EXT:
        text = extract_text_pdf(path)
        kind = "pdf"
    else:
        return {"kind": os.path.basename(path), "verdict": "reject-format",
                "error": "仅支持 .docx / .pdf"}
    res = identify(text)
    return {"kind": kind, "text": text, **res}


# ---------- 公司角色判定 ----------

ROLE_KW = ("甲方", "乙方", "丙方")

def detect_role(text: str, doc=None) -> dict:
    """公司是甲方还是乙方。优先表格同行标签（最可靠），退回全文最近词窗口。
    → {role: 甲方|乙方|unknown, how}"""
    # 1) docx：公司格**左侧**最近的「甲方/乙方」标签格（同一行按列序就近——
    #    当事人行常同时含「甲方（委托方）…乙方（服务方）」，公司名左侧的才是它的角色）
    if doc is not None:
        for t in doc.tables:
            comp_cell = None
            for row in t.rows:
                for c in row.cells:
                    if COMPANY_FULL in c.text or COMPANY_FULL_TC in c.text:
                        comp_cell = c
                        break
                if comp_cell is not None:
                    break
            if comp_cell is None:
                continue
            for row2 in t.rows:
                cells = []
                if any(c._tc is comp_cell._tc for c in row2.cells):
                    seen = set()
                    for c in row2.cells:
                        if c._tc in seen:
                            continue
                        seen.add(c._tc)
                        cells.append(c)
                    break
            else:
                continue
            left_kw = right_kw = same_kw = None
            comp_seen = False
            for c in cells:
                hit = next((kw for kw in ROLE_KW if kw in c.text), None)
                if c._tc is comp_cell._tc:
                    comp_seen = True
                    same_kw = hit                  # 公司名与标签同格（「乙方：华星」式）
                    continue
                if hit:
                    if comp_seen and right_kw is None:
                        right_kw = hit             # 公司格右侧第一个标签（仅作 fallback）
                    elif not comp_seen:
                        left_kw = hit              # 公司格左侧最近标签（持续覆盖到公司格为止）
            kw = same_kw or left_kw or right_kw
            if kw:
                return {"role": kw, "how": f"当事人/签署表格中公司名格的{'同格' if same_kw else '左侧最近' if left_kw else '右侧'}「{kw}」标签"}
            # 表格里没标签，至少说明公司在此表 → 继续文本窗口
            break
    # 2) 全文窗口：公司名各次出现位置，往前找最近的「甲方/乙方」
    for name in (COMPANY_FULL, COMPANY_FULL_TC):
        i = text.find(name)
        while i >= 0:
            window = text[max(0, i - 120):i]
            hits = [(window.rfind(kw), kw) for kw in ROLE_KW if window.rfind(kw) >= 0]
            if hits:
                _, kw = max(hits)
                return {"role": kw, "how": f"公司名前最近的「{kw}」标签（正文窗口 ±120 字）"}
            i = text.find(name, i + 1)
    return {"role": "unknown", "how": "未能判定公司角色，请在预览中人工确认落章位置"}


# ---------- 签署区定位（docx） ----------

def find_sign_cell(doc):
    """找签署表：含公司名 + 日期 + 签署特征（同 blank._locate_sign_table 标准，
    避开 seal.locate 在空模板/外合同上认错表的坑）。
    → (table, company_cell) 或 None。"""
    for t in doc.tables:
        txt = " ".join(c.text for r in t.rows for c in r.cells)
        if COMPANY_FULL not in txt and COMPANY_FULL_TC not in txt:
            continue
        if "日期" not in txt or not any(k in txt for k in ("签名", "盖章", "签署")):
            continue
        comp = None
        for row in t.rows:
            for c in row.cells:
                if COMPANY_FULL in c.text or COMPANY_FULL_TC in c.text:
                    comp = c
                    break
            if comp is not None:
                break
        if comp is not None:
            return t, comp
    return None


def find_sign_para(doc):
    """表格定位失败 → 找公司侧签署文本行：同段含公司名+（盖章/签字/签章），
    或含「（签字／盖章）」「（签字/盖章）」类标签的段。
    → 段落 或 None。"""
    import re
    pat = re.compile(r"[（(]\s*签字\s*[/／]\s*盖章\s*[)）]|[（(]\s*盖章\s*[)）]|签章|授权代表")
    for p in doc.paragraphs:
        t = p.text
        if (COMPANY_FULL in t or COMPANY_FULL_TC in t) and pat.search(t):
            return p
    for p in doc.paragraphs:
        if pat.search(p.text) and len(p.text.strip()) <= 30:
            return p          # 短签署标签行（无法判公司侧时交预览确认）
    return None


# ---------- 落章（docx） ----------

def stamp_docx(src_path: str, dst_path: str, adjust: dict = None) -> dict:
    """在签署区公司侧插入签字+章合成图（复用生产 seal.py 的 B 式注入）。
    Word 流式排版会自动撑开行/格，无空间取舍问题。adjust 预留给前端微调。"""
    from docx import Document
    from docx.shared import Inches
    from engine import seal

    assets = seal._assets()
    if not assets:
        return {"ok": False, "error": "印信文件缺失（seals/sign.png、seal.png）"}
    doc = Document(src_path)

    placed = None
    t_cell = find_sign_cell(doc)
    if t_cell is not None:
        _, comp = t_cell
        p_name = seal.first_para_with(comp, COMPANY_FULL) or \
            seal.first_para_with(comp, COMPANY_FULL_TC) or comp.paragraphs[0]
        avail = seal.cell_content_width(comp) or 2.6
        placed = (p_name, avail)
    if placed is None:
        p = find_sign_para(doc)
        if p is None:
            return {"ok": False, "error": "未能自动定位签署区（Word 文件暂不支持手动落点），请检查文件后人工处理",
                    "manual": True}
        placed = (p, 2.6)
    p_name, avail = placed
    composed = seal.compose_sign_seal(assets[0], assets[1], avail)
    if composed is None:                      # 格太窄放不下并排 → 竖排两图
        sign_h = seal._img_height_in(assets[0], seal.SIGN_W.inches)
        seal_h = seal._img_height_in(assets[1], seal.SEAL_W.inches)
        p1 = seal.blank_para_after(p_name, sign_h)
        p1.add_run().add_picture(assets[0], width=seal.SIGN_W)
        p2 = seal.blank_para_after(p1, seal_h)
        p2.add_run().add_picture(assets[1], width=seal.SEAL_W)
    else:
        png, h = composed
        p_img = seal.blank_para_after(p_name, h)
        p_img.add_run().add_picture(png, width=Inches(avail))
    doc.save(dst_path)
    return {"ok": True, "anchor": "sign_cell" if t_cell is not None else "sign_para"}


# ---------- 签署区定位（pdf） ----------

SIGN_LABEL_PAT = ("签字／盖章", "签字/盖章", "盖章）", "签章", "授权代表", "盖章：", "签名：")

def find_sign_label_pdf(path: str, role: str = "unknown"):
    """pdf 签署标签定位：搜签署关键词 → 确定公司侧（按角色映射左右，unknown 取「盖章」类优先）。
    → {page_idx, label_bbox, line_y, side} 或 None。line_y 用像素横线检测。"""
    import pypdfium2 as pdfium
    pdf = pdfium.PdfDocument(path)
    try:
        side_map = {"甲方": "left", "乙方": "right", "unknown": None}
        want_side = side_map.get(role)
        best = None
        for pi in range(len(pdf)):
            page = pdf[pi]
            w = page.get_size()[0]
            tp = page.get_textpage()
            txt = tp.get_text_range()
            for kw in SIGN_LABEL_PAT:
                i = txt.find(kw)
                while i >= 0:
                    b = tp.get_charbox(i)
                    left_side = b[0] < w / 2
                    score = 0
                    if want_side and (left_side == (want_side == "left")):
                        score += 2                 # 角色匹配左右侧
                    if "盖章" in kw or "签章" in kw:
                        score += 1                 # 我方盖章类标签优先于纯签名行
                    cand = {"page_idx": pi, "kw": kw, "bbox": b, "side": "left" if left_side else "right", "score": score}
                    if best is None or cand["score"] > best["score"]:
                        best = cand
                    i = txt.find(kw, i + 1)
        if best is None:
            return None
        page = pdf[best["page_idx"]]
        line_y = _detect_line_y(page, best["bbox"])
        best.pop("score")
        best["line_y"] = line_y
        best["page_w"], best["page_h"] = page.get_size()
        return best
    finally:
        pdf.close()


def _detect_line_y(page, label_bbox, scan_span=(4, 80), min_frac=0.4):
    """标签下方找签名横线：渲染页面（150dpi）扫暗像素行。找不到返回 None（落点用标签相对布局）。"""
    import pypdfium2 as pdfium
    from PIL import Image
    scale = 150 / 72
    img = page.render(scale=scale).to_pil().convert("L")
    px = img.load()
    w, h = img.size
    x0 = max(0, int(label_bbox[0] * scale))
    x1 = min(w - 1, int(min(label_bbox[2] + 180, w) * scale))
    # 标签下方 pdf_y ∈ [lb-80, lb-4] → 像素 y = (page_h - pdf_y)·scale（随 pdf_y 减小而增大）
    y_from = int(max(0, (page.get_size()[1] - label_bbox[1] + scan_span[0]) * scale))
    y_to = int(max(0, (page.get_size()[1] - label_bbox[1] + scan_span[1]) * scale))
    best_y, best_n = None, 0
    for y in range(y_from, max(y_from + 1, y_to)):
        n = sum(1 for x in range(x0, x1) if px[x, y] < 120)
        if n > (x1 - x0) * min_frac and n > best_n:
            best_y, best_n = y, n
    if best_y is None:
        return None
    return page.get_size()[1] - best_y / scale


def manual_page_idx(path: str) -> int:
    """手动落点默认页：取最后一个出现公司名的页面（签署页通常在后文），找不到用第 0 页。
    analyze 预览与 apply 落章共用此函数，保证点选的坐标与落章页一致。"""
    import pypdfium2 as pdfium
    pdf = pdfium.PdfDocument(path)
    try:
        idx = 0
        for i in range(len(pdf)):
            txt = pdf[i].get_textpage().get_text_range()
            if COMPANY_FULL in txt or COMPANY_FULL_TC in txt:
                idx = i
        return idx
    finally:
        pdf.close()


# ---------- 落章（pdf） ----------

SIGN_W_PT = 1.6 * 72
SEAL_W_PT = 1.3 * 72

def _char_boxes(page):
    """全字符 bbox 列表（遮挡评分用）。"""
    tp = page.get_textpage()
    n = tp.count_chars()
    return [tp.get_charbox(i) for i in range(n)]


def _overlap_area(a, boxes):
    """矩形 a 与字符 bbox 集合的相交面积和（pt²）。"""
    s = 0.0
    for b in boxes:
        x = min(a[2], b[2]) - max(a[0], b[0])
        y = min(a[3], b[3]) - max(a[1], b[1])
        if x > 0 and y > 0:
            s += x * y
    return s


def stamp_pdf(src_path: str, dst_path: str, adjust: dict = None) -> dict:
    """pdf 公司侧落签+章（reportlab 透明层 + pypdf 合并，与骑缝章同栈）。
    策略：签名图绝不压字（邻域滑动找零遮挡位）；章可骑线/压签尾/轻压正文。
    adjust: {dx, dy} 微调偏移（pt）；手动点选传 {pt: {x, y}}（y 为距页面顶部距离），
      可选 page_idx；无 anchor 时按 manual_page_idx 取默认页。"""
    from pypdf import PdfReader, PdfWriter
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas
    from PIL import Image as PILImage
    import pypdfium2 as pdfium

    seals = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "seals")
    sign_p, seal_p = os.path.join(seals, "sign.png"), os.path.join(seals, "seal.png")
    if not (os.path.exists(sign_p) and os.path.exists(seal_p)):
        return {"ok": False, "error": "印信文件缺失（seals/sign.png、seal.png）"}

    adjust = adjust or {}
    anchor = adjust.get("anchor") or find_sign_label_pdf(src_path, adjust.get("role", "unknown"))
    manual_pt = adjust.get("pt")
    if anchor is None and not manual_pt:
        return {"ok": False, "error": "未能自动定位签署区，请在前端手动放置", "manual": True}

    dpi = 300
    px = lambda pt: round(pt * dpi / 72)
    sign = PILImage.open(sign_p).convert("RGBA")
    seal_img = PILImage.open(seal_p).convert("RGBA")
    sw = px(SIGN_W_PT)
    sh = round(sign.size[1] * sw / sign.size[0])
    lw = px(SEAL_W_PT)
    lh = round(seal_img.size[1] * lw / seal_img.size[0])
    sh_pt, lh_pt = sh * 72 / dpi, lh * 72 / dpi

    pdf_doc = pdfium.PdfDocument(src_path)
    try:
        try:
            if anchor is not None:
                page_idx = int(anchor.get("page_idx") or 0)
            else:
                page_idx = int(adjust.get("page_idx", manual_page_idx(src_path)))
        except (TypeError, ValueError):
            page_idx = manual_page_idx(src_path) if anchor is None else 0
        page_idx = max(0, min(page_idx, len(pdf_doc) - 1))
        page = pdf_doc[page_idx]
        page_w, page_h = page.get_size()
        boxes = _char_boxes(page)
    finally:
        pdf_doc.close()

    if manual_pt:                                # 前端手动点选：点击点=签左上（y 从页面顶部量）
        sign_x = float(manual_pt["x"])
        sign_x = max(0.0, min(sign_x, max(0.0, page_w - (64.0 + SEAL_W_PT))))
        sign_y = page_h - float(manual_pt["y"]) - sh_pt   # 转 reportlab 左下原点，贴上即不出版
        sign_y = max(0.0, min(sign_y, max(0.0, page_h - lh_pt)))
        seal_x = sign_x + 64.0
        seal_y = sign_y                          # 章底与签底对齐（原型 gc：章顶高出签顶约 40pt）
    else:
        lb = anchor["bbox"]
        line_y = anchor.get("line_y")
        if line_y is None:
            line_y = lb[1] - 6                   # 无线可检测：标签下沿当签名线
        # 签：标签右侧空白起，底压线；右滑找零遮挡位，页边距内夹界（签名绝不压字——
        # 找不到零遮挡时取最小遮挡返回，overlap 数值随结果报告给前端标注，由人工确认兜底）
        x_min, x_max = 42.0, page_w - 42.0 - SIGN_W_PT
        sign_x = min(max(lb[2] + 4, x_min), max(x_min, x_max))
        best_x, best_ov = sign_x, None
        for step in range(14):                   # 逐步右滑找不压字的落点
            ov = _overlap_area((sign_x, line_y + 1, sign_x + SIGN_W_PT, line_y + 1 + sh_pt), boxes)
            if best_ov is None or ov < best_ov:
                best_x, best_ov = sign_x, ov
            if ov <= 1.0:
                break
            sign_x = min(sign_x + 12, x_max)
        sign_x = best_x
        sign_y = line_y + 1
        # 章：骑线，右缘对齐页内容右缘；章底=签名线下方最近文字（日期行）的上沿+2——
        # 骑线压签尾但不压日期等下方待填文字；线下全空白则整章置于线上方
        seal_x = min(lb[2] + 160, page_w - SEAL_W_PT - 42)
        below = [b for b in boxes if b[1] < line_y - 2 and b[3] > line_y - 60]
        seal_y = (max(b[3] for b in below) + 2) if below else (line_y - lh_pt + 10)
    dx, dy = adjust.get("dx", 0), adjust.get("dy", 0)
    sign_x += dx; sign_y += dy; seal_x += dx; seal_y += dy

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(page_w, page_h))
    for img, wpt, x, y in ((sign, SIGN_W_PT, sign_x, sign_y), (seal_img, SEAL_W_PT, seal_x, seal_y)):
        b = io.BytesIO(); img.save(b, "PNG"); b.seek(0)
        c.drawImage(ImageReader(b), x, y, width=wpt, height=round(img.size[1] * wpt / img.size[0]),
                    mask="auto")
    c.save()
    overlay = PdfReader(io.BytesIO(buf.getvalue())).pages[0]

    reader = PdfReader(src_path)
    writer = PdfWriter()
    for i, page_r in enumerate(reader.pages):
        if i == page_idx:
            page_r.merge_page(overlay)
        writer.add_page(page_r)
    out = io.BytesIO()
    writer.write(out)
    with open(dst_path, "wb") as f:
        f.write(out.getvalue())
    seal_overlap = _overlap_area((seal_x, seal_y, seal_x + SEAL_W_PT, seal_y + lh_pt), boxes)
    return {"ok": True, "anchor": anchor, "sign_overlap_pt2": round(_overlap_area(
        (sign_x, sign_y, sign_x + SIGN_W_PT, sign_y + sh_pt), boxes), 1),
        "seal_overlap_pt2": round(seal_overlap, 1)}
