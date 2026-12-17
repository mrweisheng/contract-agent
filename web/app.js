/* 华星智能合同生成系统 · 双栏工作台（方案 E）
 * 布局：墨绿侧栏 | 录入核对栏 | 合同实时预览栏
 * 预览：POST /api/preview → 真实 docx 字节 → docx-preview 渲染——所见即下载所得
 * 字段三态：待填红 / AI 金底未核（点一下标记已核）/ 已填中性
 */
import "/vendor/vue.global.prod.js";
const { createApp, reactive, ref, computed, watch, onMounted, nextTick } = window.Vue;
if (import.meta.env?.DEV) import("/workbench.css");

/* ---------- 工具 ---------- */
const CN_D = "零壹贰叁肆伍陆柒捌玖";
const CN_U = ["", "拾", "佰", "仟"];
const CN_G = ["", "万", "亿", "兆"];
function fourDigits(n) {
  if (!n) return "";
  let parts = [], zero = false, started = false;
  for (let pos = 3; pos >= 0; pos--) {
    const d = Math.floor(n / 10 ** pos) % 10;
    if (!d) { if (started) zero = true; }
    else {
      if (zero) { parts.push("零"); zero = false; }
      parts.push(CN_D[d] + CN_U[pos]); started = true;
    }
  }
  return parts.join("");
}
function toCN(v) {
  const n = parseInt(v);
  if (isNaN(n) || n < 0) return "";
  if (n === 0) return "零元整";
  const segs = [];
  let x = n;
  while (x > 0) { segs.push(x % 10000); x = Math.floor(x / 10000); }
  segs.reverse();
  const parts = []; let pending = false;
  segs.forEach((seg, i) => {
    if (!seg) { pending = true; return; }
    let s = fourDigits(seg);
    if (parts.length && (pending || seg < 1000)) parts.push("零");
    parts.push(s + CN_G[segs.length - 1 - i]);
    pending = false;
  });
  return parts.join("") + "元整";
}
function commas(v) { const n = parseInt(v); return isNaN(n) ? "" : n.toLocaleString("en-US"); }
const SEQ_CN = i => i <= 10 ? "一二三四五六七八九十"[i - 1] : String(i);
function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* ---------- Toast ---------- */
const toasts = ref([]);
function toast(msg, type = "ok", duration = 2800) {
  const id = Math.random().toString(36).slice(2);
  toasts.value.push({ id, msg, type });
  setTimeout(() => {
    toasts.value = toasts.value.filter(t => t.id !== id);
  }, duration);
}

const app = createApp({
  setup() {
    /* ---------- 状态 ---------- */
    const types = ref([]);
    const currencies = ref([]);
    const selected = reactive({ type: "", port: "" });
    const form = reactive({});
    const aiFilled = reactive({});
    const ckState = reactive({});      // 勾选式组（附赠与售后）：勾=写入合同；不勾=置灰、提交时回默认值（输入框灰显保留已填内容）
    const nlText = ref("");
    const extractNotes = ref([]);
    const warnNotes = ref([]);
    const extracting = ref(false);
    const parsing = ref(false);
    const generating = ref(false);
    const sealOn = ref(true);         // 电子签章（默认勾）：取消勾选＝预览与生成的合同不带公司签字/公章（含 PDF 骑缝章）
    const notesModal = ref(false);
    const resultModal = ref(false);
    const result = ref(null);
    const historyOpen = ref(false);
    const historyItems = ref([]);
    const elapsed = reactive({ gen: 0 });
    setInterval(() => {
      if (generating.value) elapsed.gen++; else elapsed.gen = 0;
    }, 1000);
    // 录入管线阶段（内联在智能录入卡内，不再全屏遮罩）
    const pipe = reactive({ extract: "", pay: "" });

    /* ---------- 在途请求管理（切换业务类型作废旧响应） ---------- */
    let reqGen = 0;
    const pendingCtrls = new Set();
    function cancelPending() {
      reqGen += 1;
      pendingCtrls.forEach(c => c.abort());
      pendingCtrls.clear();
      extracting.value = false;
      parsing.value = false;
      generating.value = false;  // 切换类型作废在途生成：被 abort 的 generate 走 AbortError 提前 return，不会自复位，必须在这里复位
      pipe.extract = ""; pipe.pay = "";
    }
    async function postJSON(url, body) {
      const ctrl = new AbortController();
      pendingCtrls.add(ctrl);
      try {
        const r = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body), signal: ctrl.signal,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.detail || "请求失败");
        return data;
      } finally {
        pendingCtrls.delete(ctrl);
      }
    }

    const payment = reactive({ rows: [], customText: "" });
    const payNotes = ref([]);

    const cfg = computed(() => types.value.find(t => t.key === selected.type) || null);
    const currencyLabel = c => ({ HKD: "港币 HK$", CNY: "人民币 ¥" }[c] || c);
    const totalKey = computed(() =>
      selected.type === "car" || selected.type === "car_buy" ? "total_price" : "total_fee");
    const total = computed(() => parseInt(form[totalKey.value]) || 0);
    const paneKey = computed(() => selected.type + "|" + selected.port);  // 切换业务时录入栏淡出淡入

    /* ---------- 实时约合提示（费用输入行） ----------
     * 汇率与落盘同源（/api/fx → fx.get_hkd_cny，含 1.01 加成），换算口径与
     * builder.convert_amount 一致；拉取失败/兜底时在录入栏顶部醒目提醒。 */
    const fxRate = ref(null);
    const fxSource = ref("loading");
    fetch("/api/fx")
      .then(r => r.json())
      .then(d => { fxRate.value = d.rate; fxSource.value = d.source; })
      .catch(() => { fxSource.value = "error"; });
    const fxNotice = computed(() => {
      const s = fxSource.value;
      if (s === "error") return "汇率获取失败：暂时无法换算港币/人民币金额，请检查网络后刷新页面再生成。";
      if (s === "fallback") return "市场汇率获取失败：第二币种金额按兜底汇率估算，仅供参考，请核对后再生成。";
      if (s === "stale") return "未能连接市场汇率源：使用最近一次汇率，可能非最新，请核对后再生成。";
      return "";
    });
    function fxAbout(v) {
      const n = parseInt(v);
      if (!fxRate.value || isNaN(n) || n <= 0) return "";
      // 收车式对外付款（pay_markup_free）按实汇率足额折，不加 1.01 加成
      const markupFree = !!types.value.find(t => t.key === selected.type)?.pay_markup_free;
      const k = markupFree ? 1 : 1.01;
      const other = form.currency === "HKD" ? "CNY" : "HKD";
      const amt = other === "HKD" ? Math.floor(n / fxRate.value * k + 0.5)
                                  : Math.floor(n * fxRate.value * k + 0.5);
      const lab = currencyLabel(other).split(" ")[0];
      return `（约合${lab}${other === "HKD" ? "HK$" : "¥"}${commas(amt)}）`;
    }

    /* ---------- 顶部导航 ---------- */
    const menu = computed(() => {
      const get = k => types.value.find(t => t.key === k);
      const items = [];
      const carItems = [];
      if (get("car")) carItems.push({ key: "car", port: "", label: "卖车" });
      if (get("car_buy")) carItems.push({ key: "car_buy", port: "", label: "收车" });
      if (carItems.length) items.push({ title: "车务", list: carItems });
      if (get("transfer_gx") && get("transfer_ns")) items.push({
        title: "现牌过户", list: [
          { key: "transfer_gx", port: "", label: "高新现牌" },
          { key: "transfer_ns", port: "", label: "纳税现牌" },
        ]
      });
      const np = get("new_port");
      if (np && np.ports) items.push({
        title: "粤Z新办", list: np.ports.map(p => ({ key: "new_port", port: p, label: p.replace("口岸", "").replace("大桥", "") }))
      });
      if (get("immigration")) items.push({ title: "高才移民", list: [{ key: "immigration", port: "", label: "高才移民" }] });
      items.push({ title: "结算单", list: [{ key: "settlement", port: "", label: "结算单" }] });
      items.push({ title: "电子收据", list: [{ key: "invoice", port: "", label: "电子收据" }] });
      items.push({ title: "外部盖章", list: [{ key: "ext_seal", port: "", label: "外部盖章" }] });
      items.push({ title: "合同管理", list: [{ key: "contracts", port: "", label: "合同管理" }] });
      items.push({ title: "用户管理", list: [{ key: "users", port: "", label: "用户管理" }] });
      return items;
    });
    const isActive = it => selected.type === it.key && selected.port === it.port;

    function initForm() {
      Object.keys(form).forEach(k => delete form[k]);
      Object.keys(aiFilled).forEach(k => delete aiFilled[k]);
      Object.keys(ckState).forEach(k => delete ckState[k]);   // 换类型清勾选态
      promiseRows.value = [];
      const c = cfg.value;
      if (!c) return;
      form.currency = c.currency_default;
      form.sign_date = todayISO();
      form.agreement_no = "";
      c.groups.forEach(g => g.fields.forEach(f => {
        form[f.key] = f.auto || (f.default !== undefined ? f.default : "");
      }));
      c.fee_fields.forEach(f => { form[f.key] = f.default !== undefined ? f.default : null; });
      form.port = selected.port;
      // 收车（对外付款散文条款）：交付日期默认当天、过户期限默认当天+2 个月（条款=签署日起两个月内），均可手改
      if (c.prose_money) {
        form.delivery_date = todayISO();
        form.transfer_deadline = addMonthsISO(todayISO(), 2);
      }
    }
    // ISO 日期加 N 个自然月（末日钳制，与引擎 _add_months_iso 同口径）
    function addMonthsISO(iso, months) {
      const [y, m, d] = iso.split("-").map(Number);
      const t = y * 12 + (m - 1) + months;
      const y2 = Math.floor(t / 12), m2 = (t % 12) + 1;
      const d2 = Math.min(d, new Date(y2, m2, 0).getDate());
      return `${String(y2).padStart(4, "0")}-${String(m2).padStart(2, "0")}-${String(d2).padStart(2, "0")}`;
    }
    // 按合同模板预置分期行（金额待填；签约当日期预填签署日期，非卖车定金行锁定为签署日期）
    function mkPresetRows(fill) {
      return (cfg.value?.pay_preset || []).map((p, i) => {
        const f = fill(i);
        return {
          seq: i + 1, label: f.label || p.label,
          // 预设自带模板金额（移民类）时预填，客户描述/AI 解析值优先
          amount: f.amount != null ? f.amount : (p.amount != null ? p.amount : null),
          // 日期兜底仅限"签约当日"行（无事件的定金/订金行）；其余行客户没给就留空，绝不代填
          date: (p.dated && !p.event) ? (f.date || form.sign_date || "") : (f.date || ""),
          event: p.event || "",
          lockDate: !!(p.dated && !p.event && !cfg.value?.car_default),
        };
      });
    }
    function initPayment() {
      payment.rows = mkPresetRows(() => ({ amount: null, date: "", label: "" }));
      payment.customText = "";
      payNotes.value = [];
    }
    function selectMenu(it) {
      if (isActive(it)) return;
      if (selected.type === "invoice" && it.key !== "invoice") invLeave();  // 離開收據頁：清空並釋放未存檔的號
      if (selected.type === "ext_seal" && it.key !== "ext_seal") exReset(); // 離開外部蓋章頁：釋放預覽/下載 URL 並作廢在途請求
      cancelPending();
      selected.type = it.key; selected.port = it.port;
      result.value = null; extractNotes.value = []; warnNotes.value = [];
      nlText.value = "";  // 不残留上一类型的业务描述，避免误点 AI 提取按新类型抽旧文本
      if (it.key === "contracts") { ctFetch(); fwLoad(); return; }   // 合同管理：独立列表页，不碰表单/预览/付款
      if (it.key === "users") { umFetch(); return; }        // 用户管理：同上，只读列表
      if (it.key === "ext_seal") { exReset(); return; }     // 外部盖章：独立工具页，不碰表单/预览/付款
      if (it.key === "invoice") { invSwitchIn(); return; }  // 电子收据：独立视图，不读 cfg、不触发合同预览
      initForm(); initPayment();
      onlyIssue.value = false; openPay.value = 0; aiOpen.value = false;   // 台账视图态复位
      sealOn.value = true;   // 切业务/口岸恢复默认勾选：取消勾选态不跨业务沿用，防带着「不盖章」误生成
      clearTimeout(pvHitTimer); clearPvHit(); pvHit = null;  // 切类型清联动：旧 key 在新锚点表里语义已失效
      schedulePreview(30, true);
      if (it.key === "settlement") stEnter();   // 首次进页铺默认模板；之后离开再回来保留已填内容（四业务一致）
    }

    /* ---------- 字段三态 ---------- */
    function fieldState(f) {
      if (f.auto) return "auto";
      const v = String(form[f.key] ?? "").trim();
      if (aiFilled[f.key]) return v ? "ai" : "miss";
      if (f.required && !v) return "miss";
      return v ? "done" : "";
    }
    // 用户改动即视为已核对：清 AI 未核标记（修 badge 永不清除的老 bug）
    function onFieldInput(key) { delete aiFilled[key]; }
    function confirmAI(key) { delete aiFilled[key]; }

    /* ---------- 勾选式组（附赠与售后，cfg 打 checkbox 标记）----------
     * 所有字段常驻：勾=写入合同，不勾=置灰不可编辑，页面无任何显隐/搬家/折叠条。
     * 勾选态独立于表单值：不勾不清值（灰显保留已填内容，重新勾选即恢复），
     * 提交时由 formForPost 统一把未勾字段回默认值。二值下拉（赠送/承诺/含）勾框即值，
     * 不再渲染下拉；多值下拉只留正向选项；勾了但全空 → 红线提示待填。 */
    const checkGroup = computed(() => (cfg.value?.groups || []).find(g => g.checkbox) || null);
    const checkFields = computed(() => {
      const g = checkGroup.value;
      return g ? Object.fromEntries(g.fields.map(f => [f.key, f])) : {};
    });
    const ckRows = computed(() => {
      const g = checkGroup.value, c = cfg.value;
      if (!g || !c) return [];
      const def = (c.ledger_rows || []).find(r => r.title === g.title);
      const byKey = Object.fromEntries(g.fields.map(f => [f.key, f]));
      return def
        ? def.rows.map(r => ({ label: r.label, facts: r.fields.map(k => byKey[k]).filter(Boolean) }))
        : g.fields.map(f => ({ label: "", facts: [f] }));
    });
    const ckGroupEn = computed(() => {
      const g = checkGroup.value, c = cfg.value;
      if (!g || !c) return "";
      return ((c.ledger_rows || []).find(r => r.title === g.title) || {}).en || "";
    });
    // 行事实→勾选事实组：check 字段开新事实，非 check 从属字段（质保的时长/公里数）并入前一事实
    function ckRowFacts(fields) {
      const groups = [];
      for (const f of fields) {
        if (f.check || !groups.length) groups.push({ lead: f.check ? f : null, fields: [f] });
        else groups[groups.length - 1].fields.push(f);
      }
      return groups;
    }
    function ckOn(key) { return ckState[key] === true; }
    function ckAffirmative(f) {   // 勾选写入的值：多值下拉=check_default，文本=预填默认（质保时长6个月/公里3万），二值不走此路
      if (f.check_default !== undefined) return f.check_default;
      return "";
    }
    function binaryCheck(f) {     // 二值下拉：正向选项只有一个 → 勾框即值，不再渲染下拉
      if (f.type !== "select") return false;
      return (f.options || []).filter(o => o !== String(f.default ?? "")).length <= 1;
    }
    function ckOptions(f) { return (f.options || []).filter(o => o !== String(f.default ?? "")); }
    function syncCkFromForm() {   // 表单值反推勾选态（AI 回填后调用：抽到非默认值自动亮勾）
      for (const [key, f] of Object.entries(checkFields.value)) {
        const v = String(form[key] ?? "").trim();
        if (v && v !== String(f.default ?? "")) ckState[key] = true;
        else if (!v) delete ckState[key];
      }
    }
    function ckToggle(f) {
      onFieldInput(f.key);        // 手动勾/取消 = 已核对，清 AI 未核标记
      schedulePreview();          // 勾选切换不动 form（提交门才回默认），预览须显式刷新
      if (ckOn(f.key)) {
        ckState[f.key] = false;   // 不勾不清值：提交门回默认
        pvHit = null;             // 取消勾选＝内容消失，无动效（无可指目标，指了反而误导）
        pvHitScrollPending = false;
        return;
      }
      ckState[f.key] = true;
      pvHit = { key: f.key };     // 勾选即联动（不依赖焦点：非二值勾框无 id，聚焦反推不出字段）
      pvHitScrollPending = true;  // 此刻定位可能扑空（新条款还没渲染）：目标出现的那次渲染带滚动补上
      const cur = String(form[f.key] ?? "").trim();
      if (binaryCheck(f)) {
        form[f.key] = ckOptions(f)[0] || "";
      } else if (!cur || cur === String(f.default ?? "")) {
        form[f.key] = ckAffirmative(f);
        if (f.type !== "select") nextTick(() => document.getElementById("f-" + f.key)?.focus());
      }
      // 从属字段（质保→时长/公里数）空值预填默认
      const g = checkGroup.value;
      if (g) {
        const fl = g.fields, idx = fl.findIndex(x => x.key === f.key);
        for (const sub of fl.slice(idx + 1)) {
          if (sub.check) break;
          if (sub.check_default !== undefined && !String(form[sub.key] ?? "").trim()) form[sub.key] = sub.check_default;
        }
      }
      if (f.multiline && !promiseRows.value.length) promiseRows.value.push("");   // 勾即给一条空白行
    }
    function ckFactState(g) {     // "" | "miss" | "ai"：勾了但组内全空 → 待填
      const lead = g.lead;
      if (!lead || !ckOn(lead.key)) return "";
      if (aiFilled[lead.key]) return "ai";
      if (g.fields.every(f => !String(form[f.key] ?? "").trim())) return "miss";
      return "";
    }
    function ckFactClass(g) {
      if (!g.lead) return "";
      return [ckOn(g.lead.key) ? "" : "off", ckFactState(g)].filter(Boolean).join(" ");
    }
    function ckRowIssue(r) {
      for (const g of ckRowFacts(r.facts)) if (ckFactState(g) === "miss") return "miss";
      return rowIssue(r);
    }
    /* ---------- 多行字段（multiline：一行一条，加行按钮，join("\n") 回写表单）---------- */
    const promiseRows = ref([]);   // 当前多行字段的行数据；键取 checkGroup 内 multiline 字段的 key
    function mlKey() {
      const ml = (checkGroup.value?.fields || []).find(f => f.multiline);
      return ml ? ml.key : null;
    }
    function syncPromiseRows() {   // AI 回填后把表单值拆成行
      const key = mlKey();
      const v = key ? String(form[key] ?? "") : "";
      promiseRows.value = v ? v.split(/[；;\n]+/).map(s => s.trim()).filter(Boolean) : [];
    }
    function writeRows(f) {
      form[f.key] = promiseRows.value.map(s => s.trim()).filter(Boolean).join("\n");
    }
    function onPromiseRow(ri, e, f) {
      promiseRows.value[ri] = e.target.value;
      writeRows(f);
      onFieldInput(f.key);
    }
    function addPromiseRow(f) {
      promiseRows.value.push("");
      nextTick(() => {
        const ins = document.querySelectorAll(".ck-fact .ck-row-in");
        ins[ins.length - 1]?.focus();
      });
    }
    function delPromiseRow(ri, f) {
      promiseRows.value.splice(ri, 1);
      writeRows(f);
      onFieldInput(f.key);
      schedulePreview();
    }
    // 提交门：未勾的字段不进合同——值回默认（文本回空）；灰显里保留的已填内容不上送
    function formForPost() {
      const out = JSON.parse(JSON.stringify(form));
      const g = checkGroup.value;
      if (g) for (const f of g.fields) {
        if (f.check && !ckOn(f.key)) out[f.key] = f.default !== undefined ? f.default : "";
      }
      return out;
    }

    /* ---------- 智能抽取 ---------- */
    async function runExtract() {
      if (nlText.value.trim().length < 5) { toast("请先输入业务描述", "warn"); return; }
      extracting.value = true; extractNotes.value = []; warnNotes.value = [];
      result.value = null;
      pipe.extract = "run"; pipe.pay = "";
      const raw = nlText.value.trim();
      const myGen = reqGen;
      const payPromise = /付|款|分期|订金|定金|尾款/.test(raw) ? (pipe.pay = "run", parseCustomText(raw, true)) : null;
      try {
        const data = await postJSON("/api/extract", { type: selected.type, text: raw });
        if (myGen !== reqGen) return;
        Object.entries(data.fields || {}).forEach(([k, v]) => {
          if (v === null || v === undefined) return;
          if (k === "quota_type") return;
          form[k] = v; aiFilled[k] = true;
        });
        syncCkFromForm();               // 提取完反推勾选态：抽到非默认值自动亮勾
        syncPromiseRows();              // 承诺文本拆行展示
        if (data.currency && ["HKD", "CNY"].includes(data.currency)) {
          form.currency = data.currency; aiFilled.currency = true;
        }
        if (data.total) { form[totalKey.value] = data.total; aiFilled[totalKey.value] = true; }
        if (data.payment_text) {
          payment.customText = data.payment_text;
          extractNotes.value.push("已自动解析付款约定为分期表，请核对金额与条件");
          if (!payPromise) {
            pipe.pay = "run";
            pipe.pay = (await parseCustomText(data.payment_text, true)) ? "done" : "fail";
          }
        }
        (data.notes || []).forEach(n => { extractNotes.value.push(n); warnNotes.value.push(n); });
        toast("已回填表单，金色字段请逐一核对", "ok");
      } catch (e) {
        if (e.name === "AbortError") return;
        toast(String(e.message || e), "error");
        pipe.extract = "fail";
      } finally {
        extracting.value = false;
        if (myGen === reqGen && pipe.extract === "run") pipe.extract = "done";
      }
      if (myGen !== reqGen) return;
      if (payPromise) pipe.pay = (await payPromise) ? "done" : "fail";
      if ([...warnNotes.value, ...payNotes.value].length) notesModal.value = true;
    }

    /* ---------- 付款解析 ---------- */
    async function parseCustomText(t, silent = false) {
      t = (t || "").trim();
      if (t.length < 3) { if (!silent) toast("请先填写付款约定的自然语言描述", "warn"); return false; }
      parsing.value = true;
      payNotes.value = [];
      result.value = null;
      const myGen = reqGen;
      try {
        const data = await postJSON("/api/parse-payment", {
          type: selected.type,
          currency: form.currency,
          total: total.value,
          text: t,
          sign_date: form.sign_date || "",
        });
        if (myGen !== reqGen) return false;
        const c = cfg.value?.pay_preset || [];
        const inst = data.installments || [];
        if (data.matches_preset && inst.length === c.length) {
          payment.rows = mkPresetRows(i => ({
            amount: inst[i].amount === null || inst[i].amount === undefined
              ? null : parseInt(inst[i].amount),
            date: inst[i].trigger_date || "",
            label: (inst[i].label || "").trim().slice(0, 6),
          }));
          if (!silent) toast("付款安排与合同模板一致，已填入各期金额，请核对", "ok");
        } else {
          payment.rows = inst.map((x, i) => ({
            seq: i + 1,
            label: (x.label || "").trim().slice(0, 6),
            amount: x.amount === null || x.amount === undefined ? null : parseInt(x.amount),
            date: x.trigger_date || "",
            event: x.trigger || "",
            lockDate: false,
          }));
          if (!silent) toast(`已按客户约定解析出 ${payment.rows.length} 期付款计划，请核对`, "ok");
        }
        (data.notes || []).forEach(n => {
          payNotes.value.push(n);
          if (!silent) toast(n, "warn", 4500);
        });
        return true;
      } catch (e) {
        if (e.name === "AbortError") return false;
        if (!silent) toast(String(e.message || e), "error");
        else {
          const msg = `付款约定自动解析未成功：${e.message || e}，请在付款计划中手动填写`;
          extractNotes.value.push(msg); warnNotes.value.push(msg);
        }
        return false;
      } finally {
        if (myGen === reqGen) { parsing.value = false; if (pipe.pay === "run") pipe.pay = "done"; }
      }
    }
    function addRow() {
      const rows = payment.rows;
      const row = { seq: 1, label: "", amount: null, date: "", event: "", lockDate: false };
      // 「尾款」永远最后一期：新行插到它前面，否则追加到末尾；按落位自动命名「第N期」
      // （前面已有第一/二/三期时，插在尾款前的新行自动叫「第三期」，以此类推；
      //   名字被占（删过中间期再加）就往后顺延，绝不重名）
      const last = rows[rows.length - 1];
      const at = last && (last.label || "").trim() === "尾款" ? rows.length - 1 : rows.length;
      const taken = new Set(rows.map(r => (r.label || "").trim()));
      let n = at + 1;
      while (taken.has(`第${SEQ_CN(n)}期`)) n += 1;
      row.label = `第${SEQ_CN(n)}期`;
      rows.splice(at, 0, row);
      rows.forEach((r, j) => r.seq = j + 1);
      schedulePreview();
    }
    function delRow(i) {
      payment.rows.splice(i, 1);
      payment.rows.forEach((r, j) => r.seq = j + 1);
    }
    function resetPayRows() { initPayment(); schedulePreview(0); }
    function onAmount(i) {
      // 卖车/收车预设两期：改第一期后余款自动 = 总价 − 首期款
      const r = payment.rows;
      if ((cfg.value?.car_default || cfg.value?.prose_money) &&
          r.length === 2 && i === 0 && (parseInt(r[0].amount) > 0)) {
        r[1].amount = total.value - parseInt(r[0].amount);
      }
    }
    const paySum = computed(() => payment.rows.reduce((s, r) => s + (parseInt(r.amount) || 0), 0));
    const payOk = computed(() =>
      payment.rows.length > 0 && total.value > 0 && paySum.value === total.value &&
      payment.rows.every(r => (parseInt(r.amount) || 0) > 0 &&
        (cfg.value?.prose_money ||
         (String(r.date || "").trim() || String(r.event || "").trim())))
    );

    /* ---------- 事实台账（ui_mode=ledger，试点：高新现牌 · 原型 06） ----------
     * 布局按「合同骨架」组织：分节编号与合同条款对应，事实行内编辑，付款为时间轴。
     * 只换皮：数据/AI/联动/生成全部复用既有状态——字段 id（f-<key>）、付款卡
     * （.pay-card[data-pfield]）、签署条（.sign-bar）与常规表单一致，
     * hitFromTarget 的预览定位逻辑不感知布局差异。 */
    const onlyIssue = ref(false);   // 只看待补：无缺失且无 AI 待核的行/期整行隐藏
    const openPay = ref(0);         // 时间轴展开的期索引（-1＝全部收起）
    const aiOpen = ref(false);      // AI 快速导入默认收起，点按钮展开
    const ledgerMode = computed(() => cfg.value?.ui_mode === "ledger");
    const shortLabel = s => String(s || "").replace(/（[^）]*）/g, "");   // 「换车费用（可为0…）」→「换车费用」
    function inpSize(v) {   // 行内输入框按内容估宽（CJK 记 2 单位）；number/date 由 CSS 定宽
      const s = String(v ?? "");
      const w = [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
      return Math.min(48, Math.max(10, w + 1));
    }
    // 行标图标：按行标签取内置描边 SVG（跟随分节色），未登记的行走通用回退
    const ROW_ICONS = {
      "主体": '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
      "联络": '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
      "地址": '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
      "车牌": '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H8c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 3 14v2c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
      "受让公司": '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01"/>',
      "申请人": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
      "随行家属": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/>',
      "附赠": '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5"/>',
      "质保": '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
      "其他费用": '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8M8 11h8M8 15h5"/>',
      "_default": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>',
    };
    function rowIcon(label) {
      const p = ROW_ICONS[String(label || "").trim()] || ROW_ICONS._default;
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
    }
    // 台账分节：组配置 + ledger_rows 行组织（按组标题匹配，未匹配的组平铺一行一字段）
    const ledgerSections = computed(() => {
      const c = cfg.value;
      if (!c) return [];
      return (c.groups || []).filter(g => !g.checkbox).map((g, i) => {
        const def = (c.ledger_rows || []).find(r => r.title === g.title);
        const byKey = Object.fromEntries(g.fields.map(f => [f.key, f]));
        const rows = def
          ? def.rows.map(r => ({ label: r.label, facts: r.fields.map(k => byKey[k]).filter(Boolean) }))
          : g.fields.map(f => ({ label: "", facts: [f] }));
        const req = g.fields.filter(f => f.required && !f.auto);
        const done = req.filter(f => String(form[f.key] ?? "").trim()).length;
        return { no: String(i + 1).padStart(2, "0"), en: def?.en || "", title: shortLabel(g.title), rows, done, total: req.length, pct: req.length ? Math.round(done / req.length * 100) : 100 };
      });
    });
    // 行问题态：miss 优先于 ai（红点压金点）；「只看待补」据此过滤
    function rowIssue(r) {
      const st = r.facts.map(f => fieldState(f));
      if (st.includes("miss")) return "miss";
      return st.includes("ai") ? "ai" : "";
    }
    function stepIssue(r) {
      return !(parseInt(r.amount) > 0) ||
        (!r.lockDate && !String(r.date || "").trim() && !String(r.event || "").trim());
    }
    function condText(r) {
      if (r.lockDate) return "签约当日" + (form.sign_date ? `（${form.sign_date}）` : "");
      const d = String(r.date || "").trim(), e = String(r.event || "").trim();
      return (d && e) ? `${d} · ${e}` : (d || e || "待填付款条件");
    }
    // 事件条件占位示例按业务与期次给：签约当日期不给「过户完成」这类张冠李戴的示例
    function eventPlaceholder(it, idx) {
      if (it.lockDate) return "签约当日支付，无需另填事件条件";
      const last = idx === payment.rows.length - 1;
      if (cfg.value?.car_default) return last ? "如：车辆完成香港过户登记当日" : "如：签约当日支付";
      if (cfg.value?.imm_fee) return last ? "如：获得入境处批准函后 3 个工作日内" : "如：公司过户完成后 3 个工作日内";
      if (selected.type === "new_port") return last ? "如：领取铁牌等通关资料当日" : "如：省厅提交并获编号后 1 个工作日内";
      return last ? "如：过户完成、交付铁牌资料当日" : "如：提交过户资料后 3 日内";
    }
    function togglePay(i) { openPay.value = openPay.value === i ? -1 : i; }
    // 付款计划问题诊断：生成栏与合计行共用的一句人话；fixDiff＝可一键补进尾款的差额
    const payIssue = computed(() => {
      const rows = payment.rows;
      if (!rows.length) return { text: "还没有付款计划，点「＋ 加一期」或「恢复模板预设」", short: "无付款计划" };
      const noAmt = rows.map((r, i) => parseInt(r.amount) > 0 ? null : i + 1).filter(Boolean);
      if (noAmt.length) {
        const w = noAmt.map(n => `第${SEQ_CN(n)}期`).join("、");
        return { text: `${w}还没填金额`, short: `${w}未填金额` };
      }
      const noWhen = rows.map((r, i) => (r.lockDate || String(r.date || "").trim() || String(r.event || "").trim() || cfg.value?.prose_money) ? null : i + 1).filter(Boolean);
      if (noWhen.length) {
        const w = noWhen.map(n => `第${SEQ_CN(n)}期`).join("、");
        return { text: `${w}还没填付款日期或事件条件`, short: `${w}缺日期/事件` };
      }
      if (total.value > 0) {
        const diff = total.value - paySum.value;
        const sym = form.currency === "HKD" ? "HK$" : "¥";
        if (diff !== 0) return {
          text: `分期合计 ${sym}${commas(paySum.value)}，与总${totalKey.value === "total_price" ? "售价" : "费用"} ${sym}${commas(total.value)} 相差 ${sym}${commas(Math.abs(diff))}`,
          short: `分期合计 ${sym}${commas(paySum.value)} ≠ 总价 ${sym}${commas(total.value)}`,
          fixDiff: diff,
        };
      }
      return null;
    });
    function fixDiffToLast() {
      const rows = payment.rows;
      if (!rows.length || total.value <= 0) return;
      const others = rows.slice(0, -1).reduce((s, r) => s + (parseInt(r.amount) || 0), 0);
      const last = rows[rows.length - 1];
      last.amount = Math.max(0, total.value - others);
      toast(`已把差额补进「${last.label || "尾款"}」，请核对`, "ok");
      schedulePreview();
    }
    // 价款区：totalKey 主费用进价款条，其余费用字段（换车费用/名目）排一行
    const feeMain = computed(() => (cfg.value?.fee_fields || []).find(f => f.key === totalKey.value) || null);
    const feeRest = computed(() => (cfg.value?.fee_fields || []).filter(f => f.key !== totalKey.value));
    const payDone = computed(() => payment.rows.filter(r => parseInt(r.amount) > 0).length);
    const overall = computed(() => {
      const factTotal = ledgerSections.value.reduce((s, x) => s + x.total, 0);
      const factDone = ledgerSections.value.reduce((s, x) => s + x.done, 0);
      const total = factTotal + payment.rows.length, done = factDone + payDone.value;
      return { done, total, pct: total ? Math.round(done / total * 100) : 0 };
    });

    /* ---------- 完整性 ---------- */
    const missing = computed(() => {
      const m = [];
      const c = cfg.value;
      if (!c) return m;
      c.groups.forEach(g => g.fields.forEach(f => {
        if (!f.required || f.auto) return;
        if (!String(form[f.key] ?? "").trim()) m.push({ key: f.key, label: f.label });
      }));
      c.fee_fields.forEach(f => {
        if (f.required && !form[f.key]) m.push({ key: f.key, label: f.label });
      });
      if (c.port_required && !form.port) m.push({ key: "port", label: "口岸" });
      return m;
    });
    const missingTotal = computed(() => missing.value.length + (payOk.value ? 0 : 1));
    const canGenerate = computed(() => missingTotal.value === 0);
    function jumpMissing() {
      const first = missing.value[0];
      if (!first) return;
      const el = document.getElementById("f-" + first.key);
      if (el) { el.scrollIntoView({ behavior: "smooth", block: "center" }); el.focus(); }
    }

    /* ---------- 实时 1:1 预览 ---------- */
    const pvState = ref("idle");   // idle | loading | ready | error
    const pvError = ref("");
    const pvIssues = ref([]);
    const pvIssuesOpen = ref(false);
    const pvHasContent = ref(false);   // 是否已有渲染内容：决定加载占位是否覆盖（有旧内容时保留旧合同）
    const sheetEl = ref(null);
    const pvScroll = ref(null);
    let pvTimer = null, pvCtrl = null, pvSeq = 0, pvFresh = false;
    function rowPayload(r) {
      return {
        label: (r.label || "").trim(),
        amount: r.amount === "" || r.amount === null || r.amount === undefined || Number.isNaN(r.amount)
          ? null : r.amount,
        date: (r.lockDate ? form.sign_date : r.date) || null,
        event: (r.event || "").trim(),
      };
    }
    function schedulePreview(delay = 450, fresh = false) {
      if (fresh) pvFresh = true;
      else if (pvFresh) return;   // 已有待执行的「切换类型」预览：忽略同批增量重排，避免把它的短延时顶掉
      clearTimeout(pvTimer);
      pvTimer = setTimeout(renderPreview, delay);
    }
    async function renderPreview() {
      const fresh = pvFresh; pvFresh = false;   // 先消费 fresh，避免早退（docx 未就绪）时护栏把后续预览全部吞掉
      if (!cfg.value || !window.docx) return;
      const mySeq = ++pvSeq;
      if (pvCtrl) pvCtrl.abort();
      pvCtrl = new AbortController();
      pvState.value = "loading";
      if (fresh) {
        // 切换业务类型：立即清空并回到顶部，避免残留上一类型合同造成"整页瞬切"
        pvHasContent.value = false;
        pvIssues.value = [];
        if (sheetEl.value) sheetEl.value.innerHTML = "";
        if (pvScroll.value) pvScroll.value.scrollTop = 0;
      }
      try {
        const r = await fetch("/api/preview", {
          method: "POST", headers: { "Content-Type": "application/json" },
          signal: pvCtrl.signal,
          body: JSON.stringify({
            type: selected.type,
            form: formForPost(),
            payment: { installments: payment.rows.map(rowPayload), source_text: payment.customText || null },
            seal: sealOn.value,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (mySeq === pvSeq) { pvState.value = "error"; pvError.value = d.detail || `预览失败（HTTP ${r.status}）`; pvIssues.value = []; }
          return;
        }
        const bin = atob(d.docx_b64);
        const buf = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
        if (mySeq !== pvSeq || !sheetEl.value) return;
        // 双缓冲：渲进离屏容器，完成后同帧整体换入——旧纸面（含联动高亮）保持可见
        // 到换入那一刻，编辑打字不再出现「清空白屏→重渲→淡入」的闪烁
        const savedTop = pvScroll.value ? pvScroll.value.scrollTop : 0;
        const stage = document.createElement("div");
        await window.docx.renderAsync(buf, stage, null,
          { inWrapper: true, breakPages: true });
        if (mySeq !== pvSeq || !sheetEl.value) return;  // 渲染期间又有新请求：整张丢弃
        sheetEl.value.replaceChildren(...Array.from(stage.childNodes));
        if (fresh) {
          // 整页换新（切业务类型）才淡入；增量重渲不播动画
          const el = sheetEl.value;
          el.style.transition = "none";
          el.style.opacity = "0";
          void el.offsetHeight;
          el.style.transition = "opacity .28s ease";
          el.style.opacity = "1";
        }
        if (pvScroll.value) pvScroll.value.scrollTop = savedTop;
        pvState.value = "ready";
        pvHasContent.value = true;
        pvIssues.value = d.draft_issues || [];
        if (pvHit) applyPvHit(pvHitScrollPending);  // 重渲后 DOM 重建：重贴水洗并重新校准光环位置，巡游不中断；
        // 目标上次还没出现（如勾了再输入）：这次渲染出来了就带滚动补定位（applyPvHit 成功时自清 pending）
      } catch (e) {
        if (e.name === "AbortError") return;
        if (mySeq === pvSeq) { pvState.value = "error"; pvError.value = String(e.message || e); pvIssues.value = []; }
      }
    }
    watch(form, () => schedulePreview(), { deep: true });
    watch(() => payment.rows, () => schedulePreview(), { deep: true });
    watch(sealOn, () => schedulePreview());   // 勾选切换：预览与下载同源，签章随之显隐

    /* ---------- 字段聚焦 → 预览联动定位 ----------
     * 结构定位（表格锚文本+行标签子串+列号，或段落子串），不用值匹配——
     * 金额在合同里是「港币（大写）零元整（HK$0）」，拿表单原值搜文本必失败。
     * 锚点配置在 server/engine/types_config.py field_anchors，经 /api/types 下发。
     * 分期卡片：款项名/金额→费用表行；事件条件、日期（无日期列模式）→表格下方逐期条款段。
     * 生命周期为「激活信号」驱动（focusin / pointerdown / 日期 change 均可激活）：
     * 焦点仍在字段内就一直保持，移到非字段区域后缓冲 PV_HIT_HIDE_MS 再隐藏，无硬超时。 */
    const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");
    let pvHit = null;            // { key, cardIdx?, pfield? } 当前联动字段
    let pvHitTimer = null;
    let pvHitScrollPending = false;  // 联动目标还没在预览里出现过（勾选新条款/聚焦时定位扑空）：等它第一次渲染出来那次带滚动补定位
    let pvBeacon = null;         // 巡游光环覆盖层（单例，重渲不销毁，动效无缝连续）
    const PV_HIT_HIDE_MS = 1800; // 焦点移出联动字段后的隐藏缓冲
    const isoOk = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(Date.parse(s));

    // 当前分期表对应的服务端付款模式（与 builder.derive_payment 同口径，仅用于算行号）
    function payModeNow() {
      const rows = payment.rows, preset = cfg.value?.pay_preset || [];
      if (rows.length === 1) return "one_time";
      const matched = preset.length > 0 && rows.length === preset.length && rows.every((r, i) => {
        const pe = String(preset[i].event || "").trim(), ev = String(r.event || "").trim();
        if (pe) return ev === pe;
        if (ev && !ev.includes("签约")) return false;
        return isoOk(r.date) || !!ev;
      });
      return matched ? "default" : "custom";
    }

    // 卖车默认模式：费用表带「订金支付日期」行，日期落在表里（其余模式日期只在条款文字）
    const carDateInTable = () => payModeNow() === "default" && !!cfg.value?.car_default;

    // 分期卡片 → 费用表行号（0=总费用行；-1=末行）。卖车默认模式错位：
    // 订金金额→行1、订金日期→行2、尾款→末行（购车尾款）；其余模式统一 行1+期号；
    // 移民式分期表（imm_fee）无总费用行，行号=期号
    function installmentRowIdx(idx, pfield) {
      if (cfg.value?.imm_fee) return idx;
      if (carDateInTable()) {
        if (idx === 0) return pfield === "date" ? 2 : 1;
        return -1;
      }
      return 1 + idx;
    }

    // 事件条件/日期聚焦的目标条款段：取费用表目标行行名（服务端兜底名，卡片 label 留空也有），
    // 找正文以「行名：」开头的段落（条款行与表行一一对应，见 builder._custom_mode）。
    // 行名含「｜」时（默认模式模板行名如「第三期｜尾款」）依次尝试：原样→去「｜」拼接
    // （「第三期尾款：」）→各段（「尾款：」），覆盖模板条款措辞；同名多期按卡片序号取第 N 个。
    // 全部不中（如卖车模板尾款是「剩余购车尾款港币…」句式）→ 返回 null 回退高亮费用表行。
    function clauseTarget(cardIdx, instIdx) {
      const a = cfg.value.field_anchors?.installment;
      const tbl = a && resolveAnchor(a);
      const row = tbl?.rows?.[instIdx === -1 ? tbl.rows.length - 1 : instIdx];
      const label = row?.cells?.[0]?.textContent?.trim();
      if (!tbl || !label) return null;
      const cands = [label];
      if (label.includes("｜")) {
        cands.push(label.replace(/｜/g, ""));
        for (const seg of label.split("｜")) if (seg) cands.push(seg);
      }
      const ps = [...sheetEl.value.querySelectorAll("p")];
      const texts = ps.map(p => (p.textContent || "").trim());
      for (const cand of cands) {
        const hits = ps.filter((_, i) => texts[i].startsWith(`${cand}：`) || texts[i].startsWith(`${cand}:`));
        if (hits.length) return hits[cardIdx % hits.length];
      }
      return null;
    }

    function resolveAnchor(a, instIdx) {
      const sheet = sheetEl.value;
      if (!sheet || !a) return null;
      const paras = a.para === undefined ? null : (Array.isArray(a.para) ? a.para : [a.para]);
      try {
        if (paras || a.para_by_idx) {
          // para_by_idx：按期号直达正文落位段（instIdx 1=第一期…；越界回落 para 整段锚）
          let kws = paras || [];
          if (a.para_by_idx) {
            const pick = a.para_by_idx[Math.max(0, (instIdx ?? 1) - 1)];
            if (pick) kws = [pick];
          }
          for (const kw of kws)
            for (const p of sheet.querySelectorAll("p"))
              if ((p.textContent || "").includes(kw)) return p;
          return null;
        }
        for (const t of sheet.querySelectorAll("table")) {
          // 表名/行名都支持数组（如换车费用行名随客户用词在「换车费用/上车费用」间切换）
          const tKeys = Array.isArray(a.table) ? a.table : [a.table];
          if (!tKeys.some(k => (t.textContent || "").includes(k))) continue;
          const rows = t.rows;
          if (instIdx !== undefined)
            return (instIdx === -1 ? rows[rows.length - 1] : rows[instIdx]) || null;
          if (a.row === undefined) return t;   // 无行锚：整表高亮（如签署确认块/换车费用小表）
          const rKeys = Array.isArray(a.row) ? a.row : [a.row];
          for (const tr of rows)
            if (rKeys.some(k => (tr.textContent || "").includes(k)))
              return tr.cells?.[a.col ?? 1] || tr;
          return null;   // 表命中但行不在（条件节未启用等）→ 不再尝试其余表
        }
      } catch { /* docx-preview 结构变化等：静默降级，不影响预览 */ }
      return null;
    }

    function clearPvHit() {
      sheetEl.value?.querySelectorAll(".pv-hit").forEach(el => el.classList.remove("pv-hit"));
      pvBeacon?.classList.add("off");   // 渐隐；元素保留，同字段复用时动效不中断
    }

    // 光环覆盖层定位到锚点元素（内容坐标，随滚动移动）；±3px 外扩让环不贴字
    function pinBeacon(el) {
      const c = pvScroll.value, s = sheetEl.value;
      if (!c || !s) return;
      if (!pvBeacon) {
        pvBeacon = document.createElement("div");
        pvBeacon.className = "pv-beacon";
        c.appendChild(pvBeacon);
      }
      const r = el.getBoundingClientRect(), cr = c.getBoundingClientRect();
      pvBeacon.style.left = (r.left - cr.left + c.scrollLeft - 3) + "px";
      pvBeacon.style.top = (r.top - cr.top + c.scrollTop - 3) + "px";
      pvBeacon.style.width = (r.width + 6) + "px";
      pvBeacon.style.height = (r.height + 6) + "px";
      pvBeacon.classList.remove("off");
    }

    // scroll=定位后滚动到目标；重渲重贴走同一入口，光环位置随新内容重新校准
    function applyPvHit(scroll) {
      clearTimeout(pvHitTimer);
      if (!pvHit || !cfg.value) return false;
      let a = null, instIdx, el = null;
      if (pvHit.key === "__inst") {
        a = cfg.value.field_anchors?.installment;
        instIdx = installmentRowIdx(pvHit.cardIdx, pvHit.pfield);
        // 事件条件、无日期列模式的日期：内容落在表格下方逐期条款行，优先抓条款段
        if (pvHit.pfield === "event" || (pvHit.pfield === "date" && !carDateInTable()))
          el = clauseTarget(pvHit.cardIdx, instIdx);
      } else {
        a = cfg.value.field_anchors?.[pvHit.key];
      }
      if (!el) el = a && resolveAnchor(a, instIdx);
      // 其他承诺：精确到她写的那一条（合同行为「N、文字。」，锚点只到块头）
      if (pvHit.key === "promise_other") {
        const v = promiseRows.value.map(s => s.trim()).find(Boolean);
        if (v) {
          const ps = [...sheetEl.value.querySelectorAll("p")];
          el = ps.find(p => (p.textContent || "").trim() === `${v}。`)
            || ps.find(p => (p.textContent || "").includes(v)) || el;
        }
      }
      if (!el) return false;   // 目标还没渲染出来（如刚勾选）：pending 保持，等内容出现的那次带滚动
      sheetEl.value?.querySelectorAll(".pv-hit").forEach(e => e.classList.remove("pv-hit"));   // 重贴前清旧标记
      el.classList.add("pv-hit");
      pinBeacon(el);
      if (scroll) pvScrollTo(el);
      pvHitScrollPending = false;   // 已定位：补定位任务完成
      return true;
    }

    // 定位滚动：目标中心一律对齐预览视口垂直中线（偏下的要滚到正中）；
    // 滚动条已到底时目标已顶到可视区最上，无从再居中，保持不动
    function pvScrollTo(el) {
      const c = pvScroll.value;
      if (!c) return;
      const cr = c.getBoundingClientRect(), tr = el.getBoundingClientRect();
      const maxTop = Math.max(0, c.scrollHeight - c.clientHeight);
      if (c.scrollTop >= maxTop - 2) return;
      const top = c.scrollTop + (tr.top + tr.height / 2 - cr.top) - c.clientHeight / 2;
      const clamped = Math.max(0, Math.min(top, maxTop));
      if (Math.abs(clamped - c.scrollTop) < 2) return;
      c.scrollTo({ top: clamped, behavior: REDUCED_MOTION.matches ? "auto" : "smooth" });
    }

    // 目标元素 → 联动字段：f-* 输入 / 签署日期条（含「今日」快捷钮）/ 付款卡片内子字段
    function hitFromTarget(t) {
      if (typeof t?.id === "string" && t.id.startsWith("f-"))
        return { key: t.id.slice(2) };
      if (t?.dataset?.fkey) return { key: t.dataset.fkey };   // 组内无 id 控件（承诺多行输入）带 data-fkey
      if (t?.closest?.(".pc-del")) return null;         // 删除按钮不是在编辑字段
      if (t?.closest?.(".sign-bar")) return { key: "sign_date" };
      const card = t?.closest?.(".pay-card");
      if (card) {
        const idx = Array.prototype.indexOf.call(card.parentElement.children, card);
        return { key: "__inst", cardIdx: idx, pfield: t.dataset?.pfield || "" };
      }
      return null;
    }

    const sameHit = (a, b) => !!a && !!b && a.key === b.key && a.cardIdx === b.cardIdx && a.pfield === b.pfield;

    function activateHit(hit, scroll = true) {
      clearTimeout(pvHitTimer);
      // 同一字段且高亮仍在贴：不重播动画、不再滚动
      if (sameHit(pvHit, hit) && sheetEl.value?.querySelector(".pv-hit")) return;
      pvHit = hit;
      applyPvHit(scroll);
    }

    function hideHit() {
      clearTimeout(pvHitTimer);
      pvHitTimer = setTimeout(() => { clearPvHit(); pvHit = null; }, PV_HIT_HIDE_MS);
    }

    function onPaneFocusin(e) {
      const hit = hitFromTarget(e.target);
      if (hit) activateHit(hit);
    }

    function onPaneFocusout(e) {
      if (!pvHit) return;
      if (e.relatedTarget && hitFromTarget(e.relatedTarget)) return;  // 字段间直切：交给 focusin 重定位
      hideHit();
    }

    // 日期框点日历图标、禁用输入等场景焦点未必落上：pointerdown 兜底激活
    function onPanePointerdown(e) {
      const hit = hitFromTarget(e.target);
      if (hit) activateHit(hit);
    }

    // 日历面板选定日期后，签署块与「签约当日」各期行可能移位：重新定位并滚动
    function onHitDateChange(e) {
      if (sameHit(pvHit, hitFromTarget(e.target))) {
        clearTimeout(pvHitTimer);
        applyPvHit(true);
      }
    }

    // 注意力移到预览区：立即撤联动
    function onPreviewPanePointerdown() {
      if (!pvHit) return;
      clearTimeout(pvHitTimer);
      clearPvHit();
      pvHit = null;
    }

    // 预览是流式排版（最宽 780px）：窗口缩放会让合同重排、锚点移位，重校准光环
    window.addEventListener("resize", () => { if (pvHit) applyPvHit(false); });

    /* ---------- 签署日期 ---------- */
    const isToday = computed(() => form.sign_date === todayISO());
    function setSignToday() { form.sign_date = todayISO(); }

    /* ---------- 生成 ---------- */
    const genBlock = ref(null);   // 必填齐了按钮就可点；点了若付款校验没过 → 弹窗列问题（人话），不发起实际生成
    function tryGenerate() {
      if (generating.value || extracting.value || parsing.value) return;
      const problems = [];
      if (missing.value.length) problems.push("必填信息还没填全：" + missing.value.map(m => m.label).join("、"));
      if (!payOk.value && payIssue.value) problems.push("付款计划还没对齐：" + payIssue.value.text);
      if (problems.length) { genBlock.value = problems; return; }
      generate();
    }
    async function generate() {
      generating.value = true;
      const myGen = reqGen;
      try {
        const rows = payment.rows.map(r => ({
          seq: r.seq,
          label: (r.label || "").trim(),
          amount: parseInt(r.amount),
          date: (r.lockDate ? (form.sign_date || null) : (r.date || null)),
          event: (r.event || "").trim(),
        }));
        const data = await postJSON("/api/generate", {
          type: selected.type,
          form: formForPost(),
          payment: { installments: rows, source_text: payment.customText || null },
          seal: sealOn.value,
        });
        if (myGen !== reqGen) return;
        result.value = data;
        if (data.ok) {
          toast(`合同 ${data.no} 生成完成`, "ok", 3500);
        } else {
          toast("生成完成，但核对未通过，请查看问题清单", "error", 4000);
          resultModal.value = true;
        }
      } catch (e) {
        if (e.name === "AbortError") return;
        toast(String(e.message || e), "error");
      } finally { if (myGen === reqGen) generating.value = false; }
    }
    function saveAs(url, name) {
      const a = document.createElement("a");
      a.href = url;
      if (name) a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    function download() { if (result.value?.download_url) saveAs(result.value.download_url, result.value.filename); }
    // PDF 下载：fetch 先探测（soffice 未就绪/转换失败时服务端回 JSON 503，直接另存会下到错误文件）；
    // 全程按钮转「生成中…」加载态，首次转换 3~10 秒，给用户明确反馈
    const pdfBusy = ref(false);
    async function downloadPdf(url, name) {
      if (pdfBusy.value) return;
      pdfBusy.value = true;
      try {
        const r = await fetch(url);
        const ct = r.headers.get("content-type") || "";
        if (!r.ok || ct.includes("json")) {
          const d = await r.json().catch(() => ({}));
          toast(d.detail || `PDF 生成失败（HTTP ${r.status}），可先下载 Word 版`, "error");
          return;
        }
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        saveAs(objUrl, name);
        setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
        toast("PDF 已开始下载");
      } catch (e) { toast("PDF 下载失败，可先下载 Word 版", "error"); }
      finally { pdfBusy.value = false; }
    }
    const pdfNameOf = f => String(f || "").replace(/\.docx$/i, ".pdf");
    function downloadPdfNow() {
      const r = result.value;
      if (r?.download_url) downloadPdf(r.download_url + "?format=pdf", pdfNameOf(r.filename));
    }
    // 下载空白模板：不取当前表单任何值，只按业务类型（+新办口岸）取只读模板原件。
    // 与预览/生成互不影响：不占编号、不写历史、不改当前录入内容。
    async function downloadBlank() {
      if (!cfg.value) return;
      const q = new URLSearchParams({ type: selected.type });
      const port = selected.type === "new_port" ? (selected.port || "") : "";
      if (port) q.set("port", port);
      const short = cfg.value.short || selected.type;
      const suffix = port ? port.replace("口岸", "").replace("大桥", "") : "";
      const name = `空白模板-${short}${suffix}.docx`;
      try {
        const r = await fetch(`/api/blank-template?${q.toString()}`);
        const ct = r.headers.get("content-type") || "";
        if (!r.ok || ct.includes("json")) {
          const d = await r.json().catch(() => ({}));
          toast(d.detail || `空模板下载失败（HTTP ${r.status}）`, "error");
          return;
        }
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        saveAs(objUrl, name);
        setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
        toast("空白模板已开始下载");
      } catch (e) { toast("空模板下载失败", "error"); }
    }
    function viewHistoryResult(h) { saveAs(`/api/download/${h.no}`, h.filename); }
    function viewHistoryPdf(h) { downloadPdf(`/api/download/${h.no}?format=pdf`, pdfNameOf(h.filename)); }

    async function openHistory() {
      historyOpen.value = true;
      try {
        const r = await fetch("/api/history");
        if (!r.ok) { toast(`加载历史失败（HTTP ${r.status}）`, "error"); return; }
        const d = await r.json();
        historyItems.value = d.items || [];
      } catch (e) { toast("加载历史失败", "error"); }
    }

    onMounted(async () => {
      // 数字输入框聚焦时滚轮会改数值：滚动页面即自动失焦，滚轮只滚页面不改数
      document.addEventListener("wheel", e => {
        const el = e.target;
        if (el && el.tagName === "INPUT" && el.type === "number" && document.activeElement === el) el.blur();
      }, { passive: true });
      try {
        const r = await fetch("/api/types?t=" + Date.now());   // 缓存戳：配置改动即时生效
        const d = await r.json();
        types.value = d.types;
        currencies.value = d.currencies;
        const first = menu.value[0]?.list[0];
        if (first) selectMenu(first);
      } catch (e) {
        toast("无法加载业务类型：" + (e.message || e), "error", 5000);
      }
    });

    const NL_PLACEHOLDERS = {
      car: "示例：客户张三（证件 H1234567，电话 91234567）买车牌 LN1234 的 2022 款丰田 Alphard，VIN WBA…，港币 50 万；当天付订金 10 万，过户完成付尾款。附赠与质保（客户提到才写）：送 4 个月牌费、包过户费、送全保，质保 1 年。",
      transfer_gx: "示例：客户鸿达投资有限公司（证件 91110000MA0000000X，联络人李四，电话 13800001234）委托高新过户车牌 LN1234，目标香港公司 XX 物流有限公司，通行莲塘口岸，服务总费用人民币 30 万；分三期支付，每期 10 万，第一期签约当日付，第二期提交资料后 3 日内付，尾款过户完成后付。",
      transfer_ns: "示例：客户鸿达投资有限公司（证件 91110000MA0000000X，联络人李四，电话 13800001234）委托纳税过户车牌 LN1234，目标香港公司 XX 物流有限公司、目标内地公司 XX 国际货运代理有限公司，通行深圳湾口岸，服务总费用人民币 30 万；分三期支付，每期 10 万。",
      new_port: "示例：客户王五（身份证 440000000000000000，电话 13800001234）通过莲塘口岸新办粤 Z 两地牌，服务总费用人民币 25 万；分三期支付，第一期签约当日付，第二期省厅获编号后 1 个工作日内付，第三期领取铁牌等通关资料时付。",
      immigration: "示例：客户赵六（身份证 440000000000000000，电话 13800001234，邮箱 zhaoliu@xx.com）办理香港高才计划，主申请人赵六，配偶钱七随行，未成年子女 1 人共计 3 人；服务费人民币 40 万分三期，定金 10 万签约后 3 个工作日内付，第二期 20 万公司过户后付，第三期 10 万获入境处批准函后付。",
    };
    function nlPlaceholder() { return NL_PLACEHOLDERS[selected.type] || NL_PLACEHOLDERS.car; }
    const TEMPLATE_NAMES = {
      car: "香港车辆买卖合约",
      transfer_gx: "高新两地牌现牌过户",
      transfer_ns: "纳税两地牌现牌过户（两家公司）",
      "莲塘口岸": "莲塘口岸粤Z新办协议",
      "深圳湾口岸": "深圳湾口岸粤Z新办协议",
      "港珠澳大桥口岸": "港珠澳大桥口岸粤Z新办协议",
      "沙头角口岸": "沙头角口岸粤Z新办协议",
      immigration: "高才移民服务合约",
    };
    const templateName = computed(() => {
      if (selected.type === "new_port") return TEMPLATE_NAMES[form.port] || "粤Z新办协议";
      return TEMPLATE_NAMES[selected.type] || "";
    });

    /* ---------- 收款结算单（账单式 v6：合同内双币矩阵 + 杂费清单） ----------
       模型：tRows/rRows/uRows（总价/已收/未收，每行双币）+ fees（杂费，赠/双币）+ paid（实收总收）。
       生成映射：两框都填 → 人民币为主、港币为等值（铁律：人民币列示为常态）；
       只填一边 → 该边为主币种。金额算术全部在确定性引擎，前端只搬运。 */
    const st = reactive({
      text: "", notes: [], rate: null, parsing: false, parseSec: 0, generating: false,
      result: null, preview: null,
      rateDay: "", rateBasis: "today", ratePicker: false, rateDates: [],
      rateFirst: "", rateView: "",   // 汇率日历：可选起点（最早快照日）/ 正在看的年月
      rateFailWarn: false, rateRetrying: false,   // 9:30 锁价失败提示弹窗（每天最多弹一次）与重试中
      biz: "两地牌", vehicle: "",
      group: "", customer: "", date: "", port: "深圳湾", settle_type: "收尾款",
      settle_custom: "",   // 解析出的结算类型不在快捷选项里时，原样存这里供回显
      renewType: "两地牌续期",   // 续期收费类型（2026-11-18）：两地牌续期 / 港车维护
      tRows: [], rRows: [], uRows: [], fees: [], deds: [], paid: [],
      /* 下次需付（2026-11-17）：收定金/第二期时顺带写明下一期金额，手填、纯展示，
         不进今日需付与任何合计；联动同普通行（先填边=主币种）。
         范围（2026-12-04）：两地牌 / 车辆 / 高才；续期收费没有「下次付款」这一说，不出现。
         label＝款项名称（2026-12-05）：默认「下次需付款」，可手改成「收尾款」等，纸面表格行照写。 */
      nextPay: { label: "下次需付款", cny: null, hkd: null, cnyAuto: false, hkdAuto: false, base: null },
    });
    const stSrcOpen = ref(false);   // 业务资料默认收起，点卡头展开/收回（同台账 AI 快速导入）
    let stInit = false;   // 结算单表单是否已铺过默认模板（见 stEnter）；不能拿「合同行为空」代替——续期本就没有合同行
    // 与抬头那 5 枚单选牌取值一一对应（模板里的 v-model 同源，改动需同步）
    /* 结算类型标签按业务定制（2026-11-16）：高才收款节点是 定金→第二期→第三期（批准函后），
       没有「收尾款」的说法；两地牌/车辆维持原五标签。 */
    const ST_PRESETS = {
      "两地牌": ["收定金", "收第二期款", "收尾款", "杂费结算", "其他"],
      "车辆":   ["收定金", "收第二期款", "收尾款", "杂费结算", "其他"],
      "高才":   ["收定金", "收第二期款", "收第三期款", "其他"],
      "续期":   ["杂费结算", "其他"],
    };
    const stPresets = computed(() => (ST_PRESETS[st.biz] || ST_PRESETS["两地牌"])
      .map(p => p === "收尾款" ? ST_TAIL_LABELS[st.biz] : p));   // 「收尾款」槽位＝该业务尾款文案（动态，与默认结算类型一致）
    const ST_PORTS = ["深圳湾", "莲塘", "沙头角", "港珠澳", "皇岗", "文锦渡"];   // 口岸下拉预置
    const stPorts = computed(() =>
      st.port && !ST_PORTS.includes(st.port) ? [...ST_PORTS, st.port] : ST_PORTS);
    const isSettlement = computed(() => selected.type === "settlement");

    /* ---------- 電子收據（A 版 · 原單 1:1 電子化） ----------
     * 與合同鏈路完全獨立：不讀 cfg、不調 /api/preview、不寫 gens 表、不碰付款與 AI 提取。
     * 紙面全部用繁體（公司註冊名、大寫金額、欄位標籤），符合香港交易文書可讀性要求。
     * 編號走後端獨立號段：開頁占號 pending → 保存轉 ok → 作廢轉 void（號不回收）。 */
    const isInvoice = computed(() => selected.type === "invoice");

    /* 付款方式：多選（同日可能又轉賬又收現金）。
     * 紙面只印四格（現金／支票／銀行轉賬／微信轉賬）＋右側一條補充線，
     * 所以「轉數快 FPS」這類不佔格的方式改由補充線文字承接，不另開第五格。 */
    const INV_METHODS = [
      { key: "cash", label: "現金" },
      { key: "cheque", label: "支票" },
      { key: "bank", label: "銀行轉賬" },
      { key: "wechat", label: "微信轉賬" },
    ];

    /* 幣種：默認港幣，可切人民幣。
     * 紙面「小寫」前綴與「大寫」右側幣別同源，避免兩處各寫死一份而不同步。 */
    const INV_CURRENCIES = [
      { key: "HKD", code: "HKD", sign: "HK$", cn: "港幣", label: "港幣 HKD" },
      { key: "CNY", code: "CNY", sign: "¥", cn: "人民幣", label: "人民幣 CNY" },
    ];

    /* 收款人預設值：公司固定經手人。可改（2026-11-26 業務回調），
     * 但新開一張／清空時必須回到這個人，避免殘留上一張的姓名。 */
    const INV_PAYEE = "陳煥明";

    const inv = reactive({
      no: "", date: todayISO(), currency: "HKD",
      payer: "", purpose: "", amount: null, note: "",
      payee: INV_PAYEE,
      methods: [],        // 付款方式多選（cash/cheque/bank/wechat），可同時轉賬＋現金
      methodNote: "",     // 付款方式右側補充線的文字（如：轉數快 FPS）
      sealed: true,
      reserving: false, exporting: false, revision: 0,
      error: "",          // 後端存檔/出圖失敗
      warn: "",           // 必填校驗未過的提示（與 error 分開：一個是沒填，一個是壞了）
      tried: false,       // 是否已按過下載：按過才標紅，避免一進頁滿屏紅
      copyUrl: "",        // 剪貼板不可用時的圖片預覽 blob URL
      copySize: "",       // 預覽圖片尺寸文案
    });

    /* 下載前的必填項：**除「備註」外全部必填**。
     * 收款人可改但不可空；幣種有默認值、只能二選一，不列項。 */
    const INV_REQ = [
      { key: "date", label: "日期" },
      { key: "amount", label: "實收金額" },
      { key: "payer", label: "付款方" },
      { key: "purpose", label: "款項說明" },
      { key: "method", label: "付款方式" },
      { key: "payee", label: "收款人" },
    ];
    /* 純函數式取缺項，模板/下載共用同一口徑（避免兩處各寫一套「算不算填了」）。 */
    function invMissing() {
      return INV_REQ.filter(f => {
        if (f.key === "amount") {
          const n = Number(inv.amount);
          return inv.amount === null || inv.amount === "" || !isFinite(n) || n <= 0;
        }
        // 付款方式是「多選框或補充線文字」二者有其一即算填了
        if (f.key === "method") return !inv.methods.length && !inv.methodNote.trim();
        return !String(inv[f.key] ?? "").trim();
      });
    }
    /* 紙面印法：勾選態用數組，避免滿天飛的 inv.method === 'x' 判斷各寫一份 */
    const invMethodOn = k => inv.methods.includes(k);
    /* 用戶開始改內容：撤掉「待補」紅標與提示，不讓上一次的報錯一直掛著。 */
    function invEdited() { inv.tried = false; inv.warn = ""; }

    /* 繁體大寫金額（紙面用「參」不用「叁」：香港票據繁體規範寫法）
     * 與合同 toCN 各自獨立，避免動到既有出單口徑。 */
    const CN_D_T = "零壹貳參肆伍陸柒捌玖";
    const CN_U_T = ["", "拾", "佰", "仟"];
    const CN_G_T = ["", "萬", "億", "兆"];
    function fourDigitsT(n) {
      if (!n) return "";
      let out = "", zero = false, started = false;
      for (let pos = 3; pos >= 0; pos--) {
        const d = Math.floor(n / 10 ** pos) % 10;
        if (!d) { if (started) zero = true; }
        else {
          if (zero) { out += "零"; zero = false; }
          out += CN_D_T[d] + CN_U_T[pos]; started = true;
        }
      }
      return out;
    }
    function toCNT(v) {
      const cents = Math.round(Number(v || 0) * 100);
      const yuan = Math.floor(cents / 100), rest = cents % 100;
      let s = "";
      if (yuan === 0) s = "零";
      else {
        const segs = []; let x = yuan;
        while (x > 0) { segs.push(x % 10000); x = Math.floor(x / 10000); }
        segs.reverse();
        const parts = []; let pending = false;
        segs.forEach((seg, i) => {
          if (!seg) { pending = true; return; }
          if (parts.length && (pending || seg < 1000)) parts.push("零");
          parts.push(fourDigitsT(seg) + CN_G_T[segs.length - 1 - i]);
          pending = false;
        });
        s = parts.join("");
      }
      s += "元";
      if (!rest) return s + "整";
      const jiao = Math.floor(rest / 10), fen = rest % 10;
      if (jiao) s += CN_D_T[jiao] + "角"; else if (fen) s += "零";
      if (fen) s += CN_D_T[fen] + "分"; else s += "整";
      return s;
    }

    /* 金額顯示保留小數（項目通用的 commas 走 parseInt，59369.5 會被截成 59,369） */
    const invCur = computed(() =>
      INV_CURRENCIES.find(c => c.key === inv.currency) || INV_CURRENCIES[0]);
    const invAmountText = computed(() => {
      if (inv.amount === null || inv.amount === "") return "";
      const n = Number(inv.amount);
      if (!isFinite(n)) return "";
      return n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    });
    const invCNText = computed(() =>
      inv.amount === null || inv.amount === "" || Number(inv.amount) === 0 ? "" : toCNT(inv.amount));
    const invDate = computed(() => {
      const [y, m, d] = String(inv.date || "").split("-");
      return { y: y || "", m: m ? String(Number(m)) : "", d: d ? String(Number(d)) : "" };
    });

    /* 印信：進入收據頁時取一次，轉 data URI 內嵌。
     * 好處：① 導出 PNG 時 SVG 完全自包含，不會因外部引用把 canvas 弄髒；
     *       ② 印章缺失時靜默留空，不阻斷開票。 */
    const invSign = ref("");
    const invSeal = ref("");
    async function invLoadSeals() {
      for (const [name, target] of [["sign", invSign], ["seal", invSeal]]) {
        if (target.value) continue;
        try {
          const r = await fetch(`/api/seals/${name}.png`);
          if (!r.ok) continue;
          const blob = await r.blob();
          target.value = await new Promise(res => {
            const fr = new FileReader();
            fr.onload = () => res(String(fr.result));
            fr.onerror = () => res("");
            fr.readAsDataURL(blob);
          });
        } catch { /* 印信未配置：留空 */ }
      }
    }

    /* 清空表單內容（不取號） */
    function invClear() {
      invCloseCopy();
      inv.no = ""; inv.date = todayISO(); inv.currency = "HKD";
      inv.payer = ""; inv.purpose = ""; inv.amount = null; inv.note = "";
      inv.payee = INV_PAYEE;
      inv.methods = []; inv.methodNote = ""; inv.sealed = true;
      inv.revision = 0; inv.error = ""; inv.warn = ""; inv.tried = false;
    }

    /* 新開一張：清空 + 取新號 */
    function invNew() {
      invClear();
      invReserve();
    }

    /* 離開收據頁：清空內容。
     * 未存檔的占號**不即時釋放**，交給後端 30 分鐘超時回收 ——
     * 一來即時釋放的號會被下一個重用，用戶會看到「切走再回來編號沒變」，像沒生效；
     * 二來編號單向遞增，跳一個號比號碼倒退更符合直覺（4／7 本來就在跳）。 */
    function invLeave() {
      invClear();
    }

    async function invReserve() {
      if (inv.reserving) return;
      inv.reserving = true; inv.error = "";
      try {
        const r = await fetch("/api/receipts/reserve", { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || `取號失敗（HTTP ${r.status}）`);
        inv.no = d.no;
      } catch (e) {
        inv.error = String(e.message || e);
      } finally {
        inv.reserving = false;
      }
    }

    /* 切進收據頁：清合同聯動殘留；離開時已清空，這裡直接取新號 */
    function invSwitchIn() {
      clearTimeout(pvHitTimer); clearPvHit(); pvHit = null;
      clearTimeout(invHitTimer); invClearHit(); invHitKey = "";
      invLoadSeals();
      if (!inv.no) invReserve();
    }

    /* 下載／複製圖片共用：必填校驗。缺項就地標紅 + 聚焦第一個缺項，
     * 避免只彈一句「請填寫」用戶卻找不到是哪個框。 */
    function invPassCheck() {
      inv.tried = true;                       // 按過才標紅，不干擾首次填寫
      const miss = invMissing();
      if (!miss.length) { inv.warn = ""; return true; }
      inv.warn = "請先填寫：" + miss.map(f => f.label).join("、");
      toast(inv.warn, "bad", 3600);
      const el = document.getElementById("inv-" + miss[0].key);
      el?.focus?.();
      el?.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return false;
    }

    /* 下載即存檔：先校驗必填 → UPSERT（同號覆蓋、revision 累加）→ 出圖。
     * 缺項**不存檔也不出圖**：空白收據一旦發出，號已消耗、客戶手上還有張沒金額的單。
     * 存檔失敗仍然出圖——客戶要拿到單子；錯誤在頁面標紅提示，不靜默吞掉。 */
    async function invDownload() {
      if (inv.exporting || inv.reserving) return;
      if (!invPassCheck()) return;
      if (!inv.no) { toast("編號生成中，請稍候重試", "bad"); return; }
      inv.exporting = true; inv.error = "";
      try {
        const r = await fetch("/api/receipts", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            no: inv.no,
            payer: inv.payer.trim(), purpose: inv.purpose.trim(),
            amount: Number(inv.amount || 0), currency: inv.currency,
            method: inv.methods.join(","), method_note: inv.methodNote.trim(),
            note: inv.note.trim(), payee: inv.payee.trim(),
            receipt_date: inv.date, sealed: inv.sealed,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || `存檔失敗（HTTP ${r.status}）`);
        inv.revision = Number(d.revision) || (inv.revision + 1);
      } catch (e) {
        inv.error = String(e.message || e);
        toast("存檔失敗：" + inv.error, "bad", 4200);
      } finally {
        inv.exporting = false;
      }
      invExportPng();   // 存檔成敗都出圖
    }

    /* 右鍵／按鈕複製圖片：與下載同一道必填校驗，但不存檔、不耗號。
     * 用途是貼到微信／Word 直接發客戶，不必先落一份文件再轉發。 */
    async function invCopyImage() {
      if (inv.exporting || inv.reserving) return;
      if (!invPassCheck()) return;
      await invExportPng("copy");
    }

    /* ---------- 收據聯動：字段聚焦 → 紙面對應位置高亮 ----------
     * 合同頁靠後端 field_anchors 做結構定位（docx 渲染的是格式化文本，值匹配必失敗）。
     * 收據是 SVG，每個字段自帶 data-field，直接命中——零配置、零歧義。
     * 視覺複用合同頁那套 .pv-hit + .pv-beacon 光環（同一種聯動語言，用戶不用重新學）。 */
    const invScroll = ref(null);
    const invSheet = ref(null);
    const INV_HIT_HIDE_MS = 1800;
    let invBeacon = null, invHitKey = "", invHitTimer = null;

    function invEls(key) {
      if (!key) return [];
      return Array.from(invSheet.value?.querySelectorAll(`[data-field="${key}"]`) || []);
    }
    function invEl(key) { return invEls(key)[0] || null; }
    function invPin(el) {
      const c = invScroll.value;
      if (!c || !el) return;
      if (!invBeacon) {
        invBeacon = document.createElement("div");
        invBeacon.className = "pv-beacon";
        c.appendChild(invBeacon);
      }
      const r = el.getBoundingClientRect(), cr = c.getBoundingClientRect();
      invBeacon.style.left = (r.left - cr.left + c.scrollLeft - 3) + "px";
      invBeacon.style.top = (r.top - cr.top + c.scrollTop - 3) + "px";
      invBeacon.style.width = (r.width + 6) + "px";
      invBeacon.style.height = (r.height + 6) + "px";
      invBeacon.classList.remove("off");
    }
    function invScrollTo(el) {
      const c = invScroll.value;
      if (!c || !el) return;
      const maxTop = Math.max(0, c.scrollHeight - c.clientHeight);
      if (maxTop < 8) return;   // 紙面整張可見，不必滾動
      const cr = c.getBoundingClientRect(), tr = el.getBoundingClientRect();
      const top = c.scrollTop + (tr.top + tr.height / 2 - cr.top) - c.clientHeight / 2;
      const clamped = Math.max(0, Math.min(top, maxTop));
      if (Math.abs(clamped - c.scrollTop) < 2) return;
      c.scrollTo({ top: clamped, behavior: "smooth" });
    }
    function invApplyHit(key, scroll) {
      const els = invEls(key);
      if (!els.length) return false;
      invSheet.value?.querySelectorAll(".pv-hit").forEach(e => e.classList.remove("pv-hit"));
      els.forEach(e => e.classList.add("pv-hit"));
      invPin(els[0]);
      if (scroll) invScrollTo(els[0]);
      return true;
    }
    function invClearHit() {
      invSheet.value?.querySelectorAll(".pv-hit").forEach(e => e.classList.remove("pv-hit"));
      invBeacon?.classList.add("off");
    }
    function invKeyFrom(t) {
      const id = typeof t?.id === "string" ? t.id : "";
      return id.startsWith("inv-") ? id.slice(4) : (t?.dataset?.invkey || "");
    }
    function invActivate(key) {
      if (!key) return;
      clearTimeout(invHitTimer);
      if (key === invHitKey && invSheet.value?.querySelector(".pv-hit")) { invPin(invEl(key)); return; }
      invHitKey = key;
      invApplyHit(key, true);
    }
    function invFocusin(e) { const k = invKeyFrom(e.target); if (k) invActivate(k); }
    function invPointerdown(e) { const k = invKeyFrom(e.target); if (k) invActivate(k); }
    function invFocusout() {
      if (!invHitKey) return;
      clearTimeout(invHitTimer);
      invHitTimer = setTimeout(() => { invClearHit(); invHitKey = ""; }, INV_HIT_HIDE_MS);
    }
    function invPreviewDown() {
      if (!invHitKey) return;
      clearTimeout(invHitTimer); invClearHit(); invHitKey = "";
    }

    /* 導出用：把收據相關 CSS 從當前樣式表裡抓出來，內嵌進克隆的 SVG。
     * 原因：SVG 序列化成獨立文件時不帶外部樣式表，class 全部丟失 ——
     * rect 默認黑色填充、text 默認黑色 16px，導出圖會整片變黑（2026-11-26 實測踩過）。
     * 只抓 .iv- / .inv- 前綴與 :root 變量，不影響其它樣式。 */
    function invSvgCss() {
      const parts = [];
      for (const sheet of document.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }   // 跨域樣式表讀不到，跳過
        if (!rules) continue;
        for (const r of rules) {
          const t = r.cssText || "";
          if (/\.(iv|inv)-/.test(t) || t.startsWith(":root")) parts.push(t);
        }
      }
      return parts.join("\n");
    }

    /* SVG → PNG Blob（3 倍圖）。印信已內嵌為 data URI，導出不受外部資源影響。
     * 下載與「複製圖片」共用同一條出圖管線，避免兩處各寫一份 canvas 邏輯。 */
    function invPngBlob() {
      return new Promise((resolve, reject) => {
        const svg = invSheet.value?.querySelector("svg");
        if (!svg) { reject(new Error("紙面尚未渲染")); return; }
        const vb = svg.viewBox.baseVal;
        const clone = svg.cloneNode(true);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", vb.width);
        clone.setAttribute("height", vb.height);
        // 導出的圖不該帶聯動高亮
        clone.querySelectorAll(".pv-hit").forEach(el => el.classList.remove("pv-hit"));
        // 樣式內嵌：否則 class 全丟，紙面大面積變黑
        const styleEl = document.createElementNS("http://www.w3.org/2000/svg", "style");
        styleEl.textContent = invSvgCss();
        clone.insertBefore(styleEl, clone.firstChild);
        const xml = new XMLSerializer().serializeToString(clone);
        const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
        const img = new Image();
        img.onload = () => {
          const scale = 3, w = Math.round(vb.width * scale), h = Math.round(vb.height * scale);
          const canvas = document.createElement("canvas");
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#FFFFFF"; ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          URL.revokeObjectURL(url);
          canvas.toBlob(b => b ? resolve({ blob: b, w, h }) : reject(new Error("PNG 生成失敗")), "image/png");
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("PNG 生成失敗，請換 Chrome／Edge 開啟")); };
        img.src = url;
      });
    }

    /* 出圖：download=存檔後下載；copy=只複製進剪貼板（不存檔、不耗號）。 */
    async function invExportPng(mode = "download") {
      let png;
      try { png = await invPngBlob(); }
      catch (e) { toast(String(e.message || e), "bad", 4200); return; }
      if (mode === "copy") { await invCopyBlob(png); return; }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(png.blob);
      a.download = `華星_電子收據_${inv.no || "未編號"}.png`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      toast(inv.error ? `已下載（${png.w} × ${png.h}）· 存檔失敗` : `已下載（${png.w} × ${png.h}）· 已存檔`,
            inv.error ? "bad" : "ok", 3600);
    }

    /* 寫入剪貼板：Clipboard API 只認安全上下文（https / localhost）。
     * 局域網 http 打開時必然 NotAllowedError —— 退回「頁內圖片預覽」，
     * 用戶在圖片上右鍵「複製圖片」照樣拿到圖，不必先落一份檔案再轉發。 */
    async function invCopyBlob({ blob, w, h }) {
      try {
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
          throw new Error("Clipboard API 不可用");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        toast(`已複製圖片（${w} × ${h}），可直接貼到微信／Word`, "ok", 3800);
        return;
      } catch { /* 落到下面的預覽兜底 */ }
      invCloseCopy();
      inv.copyUrl = URL.createObjectURL(blob);
      inv.copySize = `${w} × ${h}`;
      toast("此環境不支援直接寫剪貼板：已開圖片預覽，右鍵「複製圖片」即可", "warn", 5200);
    }

    function invCloseCopy() {
      if (inv.copyUrl) URL.revokeObjectURL(inv.copyUrl);
      inv.copyUrl = ""; inv.copySize = "";
    }



    /* ---------- 合同管理（卡片视图 + 签署人信息） ----------
     * 默认卡片：已签合同展示小程序回传的手写签名图、微信昵称、头像、手机号。
     * 这三样微信资料都可能没授权，签名只要签过就一定有 —— 一律「有什么显示什么」：
     *   昵称有 → 微信昵称；只有头像 → 仅授权头像；绑定了但都没授权 → 未授权微信资料；
     *   连账号都没绑定 → 未绑定微信用户。手机号独立降级，不牵连昵称/头像。
     * 列表视图保留作快速扫描，两视图共用同一份 ct.items。 */
    const isContracts = computed(() => selected.type === "contracts");
    const ct = reactive({
      from: "", to: "", client: "", type: "",
      status: "all",   // all / signed / wait / warn（前端过滤，不重新请求）
      channel: (() => { try { return localStorage.getItem("hx.ct.channel") === "offline" ? "offline" : "online"; } catch { return "online"; } })(),
      view: (() => { try { return localStorage.getItem("hx.ct.view") === "list" ? "list" : "card"; } catch { return "card"; } })(),
      loading: false, error: "", items: [], total: 0, fetched: false,
      moreNo: "",   // 「⋯」低频操作菜单展开中的合同编号（卡片内联展开，规避 .ct-card overflow:hidden 裁切）
    });
    // 在线/线下是主视图（2026-11-28）：线下＝未同步合同（打印后现场签署）。
    // 状态页签（全部/已签/待签）只在在线视图生效，线下视图单列展示。
    const ctIsSynced = h => (h.admin_sync_status || "unsynced") === "synced";
    const ctItems = computed(() => ct.items.filter(h => {
      if (ct.channel === "offline" ? ctIsSynced(h) : !ctIsSynced(h)) return false;
      if (ct.channel === "online") {
        if (ct.status === "signed") return !!h.signed;
        if (ct.status === "wait") return !h.signed;
      }
      return true;
    }));
    const ctCounts = computed(() => ({
      all: ct.items.length,
      signed: ct.items.filter(h => h.signed).length,
      wait: ct.items.filter(h => !h.signed).length,
    }));
    const ctChCounts = computed(() => {
      const online = ct.items.filter(ctIsSynced).length;
      return { online, offline: ct.items.length - online };
    });
    const ctEmpty = computed(() => ct.fetched && !ct.loading && !ct.error && !ctItems.value.length);
    async function ctFetch() {
      ct.loading = true; ct.error = ""; ct.moreNo = "";
      const q = new URLSearchParams();
      if (ct.from) q.set("date_from", ct.from);
      if (ct.to) q.set("date_to", ct.to);
      if (String(ct.client).trim()) q.set("client", String(ct.client).trim());
      if (ct.type) q.set("type", ct.type);
      q.set("limit", "300");
      try {
        const r = await fetch("/api/contracts?" + q.toString());
        if (!r.ok) throw new Error("HTTP " + r.status);
        const d = await r.json();
        // _sigErr/_avErr：图片 404 时降级成文字，不让卡片出现破图
        ct.items = (d.items || []).map(x => ({ ...x, _sigErr: false, _avErr: false }));
        ct.total = d.total || 0;
      } catch (e) {
        ct.items = []; ct.total = 0;
        ct.error = "查询失败：" + (e.message || e);
      } finally {
        ct.loading = false; ct.fetched = true;
      }
    }
    function ctSetView(v) {
      ct.view = v === "list" ? "list" : "card";
      try { localStorage.setItem("hx.ct.view", ct.view); } catch {}
    }
    function ctSetStatus(s) { ct.status = s; ct.moreNo = ""; }
    function ctSetChannel(v) {
      ct.channel = v === "offline" ? "offline" : "online";
      ct.moreNo = "";
      try { localStorage.setItem("hx.ct.channel", ct.channel); } catch {}
    }
    // 卡片左缘色条：线下=灰 / 待签=琥珀 / 已签=绿 / 需补正=红——先于文字传达状态
    // 業務識別（2026-12-03）：圖標芯片 + 色帶，與小程序列表卡同一套配色
    const BIZ_META = {
      car: { ic: "🚗", band: "#0e9f6e" }, car_buy: { ic: "🚙", band: "#0f766e" },
      transfer_gx: { ic: "🔄", band: "#2f7fd6" }, transfer_ns: { ic: "🔄", band: "#2f7fd6" },
      new_port: { ic: "🛂", band: "#8b5cf6" }, immigration: { ic: "🎓", band: "#d97706" },
    };
    function bizBand(h) { return (BIZ_META[h.type] || {}).band || "#b98f3e"; }
    function bizIc(h) { return (BIZ_META[h.type] || {}).ic || "📄"; }
    function ctSpine(h) {
      if (!ctIsSynced(h)) return "st-offline";
      if (h.doc_status === "correction") return "st-correct";
      return h.signed ? "st-signed" : "st-wait";
    }
    // 办理资料状态（doc_status 由 /api/contracts 附带）
    const CT_DOC = {
      none: { t: "资料未开始", c: "off" }, draft: { t: "资料待提交", c: "off" },
      reviewing: { t: "资料审核中", c: "info" }, correction: { t: "资料需补正", c: "bad" },
      done: { t: "资料已齐全", c: "ok" },
    };
    function ctDoc(h) { return CT_DOC[h.doc_status] || CT_DOC.none; }

    /* ---------- 卡片生命周期 stepper（2026-12-04 重设计）----------
     * 生成 → 同步 → 签署 → 资料，四段固定。全部字段接口现成，不需后端补：
     *   created_at / admin_synced_at / signed_at / doc_status。
     * 「签署」节点用 signed_at（客户实际签约时间），不是 form.sign_date（纸面日期）。
     * 线下合同永不进小程序 → 同步/签署/资料三节点恒为待办。 */
    function ctLife(h) {
      const synced = ctIsSynced(h);
      const doc = h.doc_status || "none";
      const steps = [
        { key: "gen", label: "生成", state: "done", sub: ctShortDate(h.created_at) },
        synced
          ? { key: "sync", label: "同步", state: "done", sub: ctShortDate(h.admin_synced_at) }
          : { key: "sync", label: "同步", state: "now", sub: "待处理" },
        h.signed
          ? { key: "sign", label: "签署", state: "done", sub: ctShortDate(h.signed_at) }
          : { key: "sign", label: "签署", state: synced ? "now" : "todo", sub: synced ? "等待中" : "" },
        { key: "doc", label: "资料", state: ctDocStep(doc, synced), sub: ctDocStepSub(doc, synced) },
      ];
      // 当前环节序号（1 起）：用于「合同进度 · 第 N / 4 步」
      let cur = 1;
      for (let i = 1; i < steps.length; i++) if (steps[i].state !== "done") { cur = i + 1; break; }
      if (steps.every(s => s.state === "done")) cur = 4;
      return { steps, cur, done: steps.every(s => s.state === "done") };
    }
    // 资料节点：未同步=待办；已同步按 doc_status 映射
    function ctDocStep(doc, synced) {
      if (!synced) return "todo";
      if (doc === "correction") return "err";
      if (doc === "done") return "done";
      if (doc === "reviewing") return "now";
      return "todo";   // none / draft：还没开始
    }
    function ctDocStepSub(doc, synced) {
      if (!synced) return "";
      return ({ none: "未开始", draft: "待提交", reviewing: "审核中",
                correction: "需补正", done: "已齐全" })[doc] || "";
    }
    // 2026-11-25 → 11-25（stepper 节点只到日，不带时分）
    function ctShortDate(s) { return String(s || "").slice(5, 10); }
    // 右上状态徽章：与左缘色条、stepper 末端节点三重编码同一状态
    function ctBadge(h) {
      if (!ctIsSynced(h)) return { t: "线下 · 未同步", c: "off" };
      if (h.doc_status === "correction") return { t: "资料需补正", c: "bad" };
      return h.signed ? { t: "已签署", c: "ok" } : { t: "待签署", c: "wait" };
    }
    // 金额口径标签：按业务走 fee_total_label，不能一律写「合同金额」
    const BIZ_AMT_LAB = {
      car: "车辆总售价", car_buy: "车辆购买总价",
      transfer_gx: "服务总费用", transfer_ns: "服务总费用",
      new_port: "服务总费用", immigration: "服务费",
    };
    function ctAmtLab(h) { return BIZ_AMT_LAB[h.type] || "合同金额"; }
    // 「⋯」菜单：同一时间只开一张；再点收起。切页签/查询时自动收起。
    function ctToggleMore(no) { ct.moreNo = ct.moreNo === no ? "" : no; }
    function ctCloseMore() { if (ct.moreNo) ct.moreNo = ""; }

    // 签名图 URL 带签署时间版本：重置后重新签署会生成新图，避免浏览器命中旧缓存
    function ctSigUrl(no, v) {
      const ver = String(v || "").replace(/\D/g, "");
      return "/api/contracts/" + encodeURIComponent(no) + "/signature" + (ver ? "?v=" + ver : "");
    }
    // 2026-11-25 14:30:00 → 11-25 14:30（卡片签名栏右侧）
    function ctShortTime(s) { return String(s || "").slice(5, 16); }
    function ctPhone(p) {
      const v = String(p || "").replace(/\D/g, "");
      return v.length === 11 ? `${v.slice(0, 3)} ${v.slice(3, 7)} ${v.slice(7)}` : String(p || "");
    }
    function ctNickFallback(h) {
      if (h.signer_nickname) return h.signer_nickname;
      if (h.signer_bound) return (h.signer_avatar_url && !h._avErr) ? "仅授权头像" : "未授权微信资料";
      return "未绑定微信用户";
    }
    async function ctCopyPhone(p) {
      if (!p) return;
      const text = String(p);
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        let ok = true;
        try { document.execCommand("copy"); } catch { ok = false; }
        ta.remove();
        if (!ok) { toast("请手动复制手机号", "warn"); return; }
      }
      toast("手机号已复制：" + text);
    }
    const ctSig = ref(null);
    function ctOpenSig(h) {
      if (!h || !h.signed) return;
      ctSig.value = {
        no: h.no, err: false, avErr: false,
        title: h.signer_nickname ? h.signer_nickname + " · 手写签名" : "手写签名",
        name: h.signer_nickname || (h.signer_bound ? "未授权昵称" : "未绑定微信用户"),
        phone: h.signer_phone ? ctPhone(h.signer_phone) : "—",
        at: h.signed_at || "—",
        v: h.signed_at || "",
        avatar: (h.signer_avatar_url && !h._avErr) ? h.signer_avatar_url : "",
        initial: String(h.signer_nickname || h.client || "签").slice(0, 1),
      };
    }
    function ctCloseSig() { ctSig.value = null; }

    /* 撤销签署（签错了 / 要重签）：后端一次做四件事——清空办理资料（照片直接删、不备份）、
       关掉转发窗口、已签 docx 与签名图移到 OUT_DIR/_signed_reset/<no>/ 留档、清签署状态并解绑。
       撤销后合同回到待签署，必须在小程序重新转发客户才看得到。前端只做二次确认。 */
    const ctResetTarget = ref(null);
    const ctResetting = ref(false);
    function ctAskReset(h) {
      if (!h || !h.signed) return;
      ctResetTarget.value = h;
    }
    function ctAskResetByNo(no) {
      ctAskReset(ct.items.find(x => x.no === no));
    }
    function ctCancelReset() { if (!ctResetting.value) ctResetTarget.value = null; }
    async function ctConfirmReset() {
      const h = ctResetTarget.value;
      if (!h || ctResetting.value) return;
      ctResetting.value = true;
      try {
        const r = await fetch("/api/contracts/" + encodeURIComponent(h.no) + "/reset-signature",
                              { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        const no = h.no;
        ctSig.value = null;
        ctResetTarget.value = null;
        toast("已撤销签署 · " + no + " 恢复待签署，需重新转发");
        await ctFetch();
      } catch (e) {
        toast("撤销签署失败：" + (e.message || e), "error");
      } finally {
        ctResetting.value = false;
      }
    }
    /* ---------- 转发有效期（2026-12-04）：管理员转发合同后，客户在小程序可读可签的时长 ----------
       在线合同只有管理员在小程序转发过才对客户可见；从第一次转发起算，过期需重新转发。
       值存服务端（所有管理员共用），改完即存；已开的窗口按新时长实时计算。 */
    const fwTtl = ref(2);
    const fwSaved = ref(2);
    const fwLoaded = ref(false);
    const fwSaving = ref(false);
    async function fwLoad() {
      try {
        const r = await fetch("/api/settings");
        const d = await r.json().catch(() => ({}));
        if (r.ok) { fwTtl.value = fwSaved.value = d.forward_ttl_hours; fwLoaded.value = true; }
      } catch { /* 读不到就不开放编辑，不影响合同管理本身 */ }
    }
    async function fwSave() {
      if (!fwLoaded.value || fwSaving.value) return;
      const v = Number(fwTtl.value);
      if (!Number.isFinite(v) || v <= 0) {
        toast("转发有效期须为大于 0 的数字（小时）", "error");
        fwTtl.value = fwSaved.value;
        return;
      }
      if (v === fwSaved.value) return;
      fwSaving.value = true;
      try {
        const r = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
                                               body: JSON.stringify({ forward_ttl_hours: v }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          const detail = Array.isArray(d.detail) ? d.detail.map(x => x.msg).join("；") : d.detail;
          throw new Error(detail || ("HTTP " + r.status));
        }
        fwTtl.value = fwSaved.value = d.forward_ttl_hours;
        toast("转发有效期已设为 " + d.forward_ttl_hours + " 小时");
      } catch (e) {
        fwTtl.value = fwSaved.value;
        toast("保存失败：" + (e.message || e), "error");
      } finally {
        fwSaving.value = false;
      }
    }
    // 本地自然日加减（不走 UTC，避免东八区凌晨算成前一天）
    function ctDayShift(n) {
      const [y, m, d] = todayISO().split("-").map(Number);
      const t = new Date(y, m - 1, d + n);
      return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    }
    function ctQuick(kind) {
      const today = todayISO();
      if (kind === "today") { ct.from = today; ct.to = today; }
      else if (kind === "7") { ct.from = ctDayShift(-6); ct.to = today; }
      else if (kind === "30") { ct.from = ctDayShift(-29); ct.to = today; }
      else if (kind === "month") { ct.from = today.slice(0, 8) + "01"; ct.to = today; }
      else { ct.from = ""; ct.to = ""; }
      ctFetch();
    }
    function ctReset() { ct.from = ""; ct.to = ""; ct.client = ""; ct.type = ""; ct.status = "all"; ctFetch(); }

    /* ---------- 同步给管理员（2026-11-28） ----------
       生成成功区与线下合同卡片共用一个确认弹层（ctSyncTarget）。
       同步幂等：重复调用后端返回首次同步时间；同步成功后
       - 列表刷新（卡片迁移到在线视图）
       - 生成页当前 result 打上 _synced 标记，按钮变「已同步」。 */
    const ctSyncTarget = ref(null);
    const ctSyncing = ref(false);
    function ctAskSync(h) { if (h && h.no) ctSyncTarget.value = h; }
    function gbAskSync() {
      const r = result.value;
      if (r && r.no && !r._synced) ctAskSync({ no: r.no, client: "" });
    }
    function ctCancelSync() { if (!ctSyncing.value) ctSyncTarget.value = null; }
    async function ctConfirmSync() {
      const h = ctSyncTarget.value;
      if (!h || ctSyncing.value) return;
      ctSyncing.value = true;
      try {
        const r = await fetch("/api/contracts/" + encodeURIComponent(h.no) + "/sync-to-admin",
                              { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        ctSyncTarget.value = null;
        if (result.value && result.value.no === h.no) {
          result.value._synced = true;
          result.value._syncedAt = d.admin_synced_at || "";
        }
        toast("已同步给管理员 · " + h.no + " 可在小程序查询/转发");
        // 线下视图里点同步：同步后该单已属在线，切过去让用户看到它归位
        if (isContracts.value && ct.channel === "offline") ctSetChannel("online");
        if (isContracts.value) await ctFetch();
      } catch (e) {
        toast("同步失败：" + (e.message || e), "error");
      } finally {
        ctSyncing.value = false;
      }
    }

    /* ---------- 资料审核 / 员工代录抽屉（2026-11-28） ----------
       dwOpen(h, record)：record=true 为线下合同的「员工代录」模式，
       显示代录上传按钮（现场纸质客户由经办同事登记，客户无需操作）。 */
    const dw = reactive({
      show: false, no: "", client: "", biz: "", record: false,
      loading: false, error: "", configured: true,
      docStatus: "none", docSubmittedAt: "", notes: [], items: [],
      rjId: 0, rjText: "", busy: false,
      selItem: 0, selIdx: -1,   // 圖級退回：當前選中的縮略圖（2026-12-03）
    });
    const DW_RJ_TPLS = ["相片模糊，請重新拍攝清晰原件", "反光遮擋，請避開燈光重拍", "邊角缺失，請拍全四邊"];
    const DW_ROLE_TITLES = { contract: "合同与车辆", customer: "本人资料",
                             main_driver: "主司机资料", sub_driver: "副司机资料" };
    const DW_ROLE_ORDER = ["contract", "customer", "main_driver", "sub_driver"];
    const DW_ST = { missing: ["未上传", "off"], uploaded: ["未提交", "warn"],
                    pending: ["待核验", "info"], approved: ["已核验", "ok"],
                    rejected: ["需补正", "bad"] };
    const dwGroups = computed(() => {
      const groups = [];
      DW_ROLE_ORDER.forEach(role => {
        const list = dw.items.filter(x => (x.person_role || "customer") === role);
        if (list.length) groups.push({ role, title: DW_ROLE_TITLES[role] || role, items: list });
      });
      // 未知角色兜底归入「本人资料」，条目不消失
      dw.items.filter(x => !DW_ROLE_ORDER.includes(x.person_role || "customer")).forEach(x => {
        let g = groups.find(g => g.role === "customer");
        if (!g) { g = { role: "customer", title: "本人资料", items: [] }; groups.push(g); }
        g.items.push(x);
      });
      return groups;
    });
    const DW_DOC = {
      none: { t: "资料未开始", c: "wait" }, draft: { t: "资料待提交", c: "wait" },
      reviewing: { t: "审核中", c: "ok" }, correction: { t: "需补正", c: "warn" },
      done: { t: "已齐全", c: "ok" },
    };
    const dwDoc = computed(() => DW_DOC[dw.docStatus] || DW_DOC.none);
    function dwStText(it) { return (DW_ST[it.status] || [it.status, "off"])[0]; }
    function dwStCls(it) { return (DW_ST[it.status] || ["", "off"])[1]; }
    function dwFileUrl(it, i) {
      return `/api/contracts/${encodeURIComponent(dw.no)}/materials/${it.id}/file?i=${i}`;
    }
    async function dwOpen(h, record) {
      if (!h || !h.no) return;
      dw.show = true; dw.no = h.no; dw.client = h.client || ""; dw.biz = h.type_label || "";
      dw.record = !!record;
      dw.selItem = 0; dw.selIdx = -1;   // 換單清選中
      dw.loading = true; dw.error = ""; dw.rjId = 0; dw.rjText = "";
      try {
        const r = await fetch("/api/contracts/" + encodeURIComponent(h.no) + "/materials");
        if (!r.ok) throw new Error("HTTP " + r.status);
        const d = await r.json();
        dw.configured = d.configured !== false;
        dw.docStatus = d.doc_status || "none";
        dw.docSubmittedAt = d.doc_submitted_at || "";
        dw.notes = d.notes || [];
        dw.items = (d.items || []).map(x => ({ ...x, _edit: x.value || "" }));
      } catch (e) {
        dw.error = "加载失败：" + (e.message || e);
      } finally {
        dw.loading = false;
      }
    }
    function dwClose() { if (!dw.busy) dw.show = false; }
    function dwReplace(item) {
      const i = dw.items.findIndex(x => x.id === item.id);
      if (i >= 0) dw.items.splice(i, 1, { ...item, _edit: item.value || "" });
    }
    async function dwReview(it, action) {
      if (dw.busy) return;
      dw.busy = true;
      try {
        const r = await fetch(`/api/contracts/${encodeURIComponent(dw.no)}/materials/${it.id}/review`,
          { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        dw.selItem = 0; dw.selIdx = -1;   // 整項通過後取消選中
        if (d.item) dwReplace(d.item);
        if (typeof d.doc_status === "string") dw.docStatus = d.doc_status;
        toast("已核验通过 · " + it.name);
      } catch (e) {
        toast("操作失败：" + (e.message || e), "error");
      } finally { dw.busy = false; }
    }
    /* ---------- 圖級退回（2026-12-03）：點縮略圖選中 → 標記哪張需重拍 ---------- */
    function dwMarked(it, fi) {
      const m = (it.file_marks || [])[fi];
      return !!(m && m.status === "rejected");
    }
    function dwSel(it, fi) {
      return dw.selItem === it.id && dw.selIdx === fi;
    }
    function dwPickPhoto(it, fi) {
      // 綠圖（已核驗）與已標記的圖不可動；點已選中的取消選中
      if (it.status === "approved" || dwMarked(it, fi)) return;
      if (dwSel(it, fi)) { dw.selItem = 0; dw.selIdx = -1; dw.rjId = 0; return }
      dw.selItem = it.id; dw.selIdx = fi; dw.rjId = 0; dw.rjText = "";
    }
    function dwMarkStart(it) {
      dw.rjId = it.id; dw.rjText = "";
    }
    function dwMarkTargetName(it) {
      return it.name + " · 第 " + (dw.selIdx + 1) + " 張";
    }
    async function dwMarkConfirm(it) {
      const reason = String(dw.rjText || "").trim();
      if (!reason || dw.busy || dw.selItem !== it.id) return;
      dw.busy = true;
      try {
        const r = await fetch(`/api/contracts/${encodeURIComponent(dw.no)}/materials/${it.id}/review`,
          { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "reject", file_idx: dw.selIdx, reason }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        dw.rjId = 0; dw.rjText = ""; dw.selItem = 0; dw.selIdx = -1;
        if (d.item) dwReplace(d.item);
        if (typeof d.doc_status === "string") dw.docStatus = d.doc_status;
        toast("已標記需重拍 · 客戶端將生成替換待辦");
      } catch (e) {
        toast("操作失败：" + (e.message || e), "error");
      } finally { dw.busy = false; }
    }
    // 代录上传：隐藏 file input，按项触发
    const dwFileInput = ref(null);
    let dwUploadTarget = 0;
    function dwPickUpload(it) {
      if (dw.busy || it.status === "approved") return;
      dwUploadTarget = it.id;
      const el = dwFileInput.value;
      if (el) { el.value = ""; el.click(); }
    }
    async function dwOnFile(e) {
      const f = e.target.files && e.target.files[0];
      const target = dwUploadTarget;
      dwUploadTarget = 0;
      if (!f || !target) return;
      dw.busy = true;
      try {
        const fd = new FormData();
        fd.append("file", f);
        const r = await fetch(`/api/contracts/${encodeURIComponent(dw.no)}/materials/${target}/upload`,
          { method: "POST", body: fd });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        if (d.item) dwReplace(d.item);
        toast("已代录上传，待核验");
      } catch (err) {
        toast("上传失败：" + (err.message || err), "error");
      } finally { dw.busy = false; e.target.value = ""; }
    }
    async function dwSaveInfo(it) {
      const val = String(it._edit || "").trim();
      if (!val) { toast("请先填写内容", "warn"); return; }
      if (dw.busy || it.status === "approved") return;
      dw.busy = true;
      try {
        const r = await fetch(`/api/contracts/${encodeURIComponent(dw.no)}/materials/${it.id}`,
          { method: "PUT", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: val }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        if (d.item) dwReplace(d.item);
        toast("已保存，待核验");
      } catch (e) {
        toast("保存失败：" + (e.message || e), "error");
      } finally { dw.busy = false; }
    }
    const CT_TABS = [
      { key: "all", label: "全部" }, { key: "signed", label: "已签署" },
      { key: "wait", label: "待签署" },
    ];
    function ctWord(h) { saveAs(`/api/download/${h.no}`, h.filename); }
    function ctPdf(h) { downloadPdf(`/api/download/${h.no}?format=pdf`, pdfNameOf(h.filename)); }

    /* ---------- 用户管理（小程序登录用户，只读） ----------
     * 数据来自 users 表：小程序每登录一次就 upsert 落库（首登建户、复登刷新登录时间），
     * 昵称/手机号/头像由用户端接口写入，这里只展示，不提供任何编辑动作。
     * 账号＝系统用户编号；openid 已由后端脱敏，仅作对账参考。 */
    const isUsers = computed(() => selected.type === "users");
    const isExtSeal = computed(() => selected.type === "ext_seal");
    const isFullPage = computed(() => isContracts.value || isUsers.value || isExtSeal.value);
    const um = reactive({ keyword: "", loading: false, error: "", items: [], total: 0, fetched: false,
                          roles: { user: "普通用户", admin: "管理员", super: "超级管理员" } });
    const umEmpty = computed(() => um.fetched && !um.loading && !um.error && !um.items.length);
    async function umFetch() {
      um.loading = true; um.error = "";
      const q = new URLSearchParams();
      if (String(um.keyword).trim()) q.set("keyword", String(um.keyword).trim());
      q.set("limit", "500");
      try {
        const r = await fetch("/api/users?" + q.toString());
        if (!r.ok) throw new Error("HTTP " + r.status);
        const d = await r.json();
        um.items = d.items || []; um.total = d.total || 0;
        if (d.roles && Object.keys(d.roles).length) um.roles = d.roles;
      } catch (e) {
        um.items = []; um.total = 0;
        um.error = "查询失败：" + (e.message || e);
      } finally {
        um.loading = false; um.fetched = true;
      }
    }
    function umReset() { um.keyword = ""; umFetch(); }
    // 改角色：三档 user/admin/super，乐观更新，失败回滚并提示
    async function umSetRole(u, role) {
      if (!role || role === u.role) return;
      const prev = u.role, prevLabel = u.role_label;
      u.role = role;
      try {
        const r = await fetch(`/api/users/${u.id}/role`, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        u.role = (d.user && d.user.role) || role;
        u.role_label = (d.user && d.user.role_label) || um.roles[u.role] || role;
        toast(`已将 ${u.nickname || u.account} 设为「${u.role_label}」`);
      } catch (e) {
        u.role = prev; u.role_label = prevLabel;
        toast("改角色失败：" + (e.message || e), "error");
      }
    }
    // 无头像时用昵称首字占位
    function umInitial(u) { return String(u.nickname || u.account || "?").slice(0, 1); }
    /* 微信标识（2026-11-23）：列表正文默认只显示脱敏 openid（前6…后4），
       点一下展开完整值并复制到剪贴板，再点收回——后台主要用来跟微信侧对账。 */
    async function umRevealOpenid(u) {
      const full = String(u.openid_full || "");
      if (!full) return;
      u._reveal = !u._reveal;
      if (!u._reveal) return;
      try {
        await navigator.clipboard.writeText(full);
        toast("完整 openid 已复制");
      } catch {
        const ta = document.createElement("textarea");
        ta.value = full;
        ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
          toast("完整 openid 已复制");
        } catch {
          toast("已展开，请手动选中复制", "warn");
        }
        ta.remove();
      }
    }

    /* ================= 外部盖章：上传 → 识别确认 → 落章下载 =================
       服务端 /api/ext-seal/*；docx 预览走 docx-preview，pdf 预览用服务端 PNG+锚点框。
       落章前必经确认（她拍板）；签名绝不压字、尺寸不缩由引擎保证。 */
    const ex = reactive({ name: "", busy: false, res: null, previewUrl: "",
                          manualXY: null, applyBusy: false, doneName: "", downloadUrl: "", error: "" });
    let exFile = null;
    let exSeq = 0;
    function exReset() {
      exSeq++;
      ex.name = ""; ex.busy = false; ex.res = null; ex.previewUrl = "";
      ex.manualXY = null; ex.applyBusy = false; ex.doneName = ""; ex.error = "";
      if (ex.downloadUrl) URL.revokeObjectURL(ex.downloadUrl);
      ex.downloadUrl = ""; exFile = null;
    }
    function exMarkDocxAnchor(root) {              // docx 预览里找到预计落章区并描边
      if (!root) return;
      const NAME_RE = /华星资源开发有限公司|華星資源開發有限公司/;
      const SIGN_RE = /签字|簽字|盖章|蓋章|签章|簽章|签署|簽署|授权代表|授權代表/;
      let target = null;
      const cells = root.querySelectorAll("td, th");
      for (const c of cells) {
        const t = c.textContent || "";
        if (NAME_RE.test(t) && SIGN_RE.test(t) && /日期|日\s*期/.test(t)) { target = c; break; }
      }
      if (!target) {
        for (const p of root.querySelectorAll("p")) {
          const t = p.textContent || "";
          if (NAME_RE.test(t) && SIGN_RE.test(t)) { target = p; break; }
        }
      }
      if (!target) {
        for (const c of cells) if (NAME_RE.test(c.textContent || "")) { target = c; break; }
      }
      if (!target) return;
      target.style.outline = "2px dashed #16a34a";
      target.style.outlineOffset = "4px";
      target.title = "预计落章区（自动定位）";
    }
    async function exPick(ev) {
      const f = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      if (!f) return;
      exReset();
      ex.name = f.name;
      if (!/\.(docx|pdf)$/i.test(f.name || "")) { ex.error = "仅支持 .docx / .pdf 文件"; return; }
      exFile = f; ex.busy = true;
      const mySeq = exSeq;
      try {
        const fd = new FormData(); fd.append("file", f);
        const r = await fetch("/api/ext-seal/analyze", { method: "POST", body: fd });
        const j = await r.json().catch(() => ({}));
        if (mySeq !== exSeq) return;
        if (!r.ok) { ex.error = (j.detail && (j.detail.error || j.detail)) || `识别失败（${r.status}）`; return; }
        if (j.verdict === "reject" || j.verdict === "reject-format") {
          ex.error = j.error || "未命中我方任何信号，判定非我方合同"; return;
        }
        if (j.verdict === "scan") { ex.error = j.error || "扫描件无法处理，请上传可编辑文件"; return; }
        if (j.verdict === "corrupt") { ex.error = j.error || "文件损坏或无法解析"; return; }
        ex.res = j;
        if (j.preview_png_b64) ex.previewUrl = "data:image/png;base64," + j.preview_png_b64;
        if (j.kind === "docx" && exFile) {         // docx：docx-preview 渲染原件预览
          await nextTick();
          if (mySeq !== exSeq) return;
          const el = document.querySelector(".ext-docx");
          if (el) {
            const host = document.createElement("div");
            el.innerHTML = ""; el.appendChild(host);
            try {
              const buf = new Uint8Array(await exFile.arrayBuffer());
              if (mySeq !== exSeq || !host.isConnected) { host.remove(); return; }
              await window.docx.renderAsync(buf, host, null, { inWrapper: true, breakPages: true });
              if (mySeq !== exSeq || !host.isConnected) { host.remove(); return; }
              exMarkDocxAnchor(host);
            } catch (re) {                         // 预览失败不挡确认：给出明确提示，仍可落章
              if (mySeq !== exSeq || !host.isConnected) { host.remove(); return; }
              host.innerHTML = "";
              const d = document.createElement("div");
              d.className = "ext-banner warn";
              d.textContent = "预览渲染失败（仍可确认盖章）：" + re;
              host.appendChild(d);
            }
          }
        }
      } catch (e) {
        if (mySeq !== exSeq) return;
        ex.error = "网络错误：" + e;
      } finally { if (mySeq === exSeq) ex.busy = false; }
    }
    function exPt(ev) {                            // pdf 手动点选：仅定位失败时允许，点击点=签左上
      if (!ex.previewUrl || !ex.res || !ex.res.anchor || ex.res.anchor.mode !== "manual") return;
      const img = ev.currentTarget.querySelector("img");
      if (!img) return;
      const r = img.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const ptW = ex.res.preview_pt || [595, 842];
      const px = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      const py = Math.max(0, Math.min(r.height, ev.clientY - r.top));
      ex.manualXY = { x: +(px / r.width * ptW[0]).toFixed(1),
                      y: +(py / r.height * ptW[1]).toFixed(1) };
    }
    function exHlStyle() {                         // 锚点框：按预览图实际比例换算百分比
      const a = ex.res && ex.res.anchor && ex.res.anchor.anchor;
      const pt = (ex.res && ex.res.preview_pt) || [595, 842];
      if (!a || !a.bbox) return { display: "none" };
      return {
        left: ((a.bbox[0] - 8) / pt[0] * 100).toFixed(2) + "%",
        top: ((a.bbox[1] - 50) / pt[1] * 100).toFixed(2) + "%",
        width: ((a.bbox[2] - a.bbox[0] + 200) / pt[0] * 100).toFixed(2) + "%",
        height: (76 / pt[1] * 100).toFixed(2) + "%",
      };
    }
    function exManualStyle() {                     // 手动落点框：按点击坐标换算百分比
      const xy = ex.manualXY;
      const pt = (ex.res && ex.res.preview_pt) || [595, 842];
      if (!xy) return { display: "none" };
      const left = Math.max(0, xy.x - 8);
      const top = Math.max(0, xy.y - 46);
      const w = Math.min(200, Math.max(0, pt[0] - left));
      const h = Math.min(78, Math.max(0, pt[1] - top));
      return {
        left: (left / pt[0] * 100).toFixed(2) + "%",
        top: (top / pt[1] * 100).toFixed(2) + "%",
        width: (w / pt[0] * 100).toFixed(2) + "%",
        height: (h / pt[1] * 100).toFixed(2) + "%",
      };
    }
    async function exConfirm() {
      if (!ex.res || ex.applyBusy) return;
      ex.applyBusy = true; ex.error = "";
      const mySeq = exSeq;
      try {
        const fd = new FormData(); fd.append("file", exFile);
        const adj = {};
        if (ex.res.kind === "pdf" && ex.res.anchor) {
          if (ex.res.anchor.anchor) adj.anchor = ex.res.anchor.anchor;
          if (ex.res.anchor.page_idx != null) adj.page_idx = ex.res.anchor.page_idx;
        }
        if (ex.manualXY) adj.pt = ex.manualXY;
        fd.append("adjust", JSON.stringify(adj));
        const r = await fetch("/api/ext-seal/apply", { method: "POST", body: fd });
        if (mySeq !== exSeq) return;
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          if (mySeq !== exSeq) return;
          ex.error = (j.detail && (j.detail.error || j.detail)) || `落章失败（${r.status}）`;
          return;
        }
        const blob = await r.blob();
        if (mySeq !== exSeq) return;
        const m = ex.name.match(/\.(docx|pdf)$/i);
        ex.doneName = ex.name.replace(/\.(docx|pdf)$/i, "") + "-已盖章" + (m ? m[0] : "");
        ex.downloadUrl = URL.createObjectURL(blob);
      } catch (e) {
        if (mySeq !== exSeq) return;
        ex.error = "网络错误：" + e;
      } finally { if (mySeq === exSeq) ex.applyBusy = false; }
    }
    const stPlaceholder = `业务类型：现牌结算单
群名：0908许兰坛深圳湾现牌粤ZLT27港
客户：许兰坛
日期：2026年10月9日
口岸：深圳湾口岸
结算类型：收尾款

合同内总费用。
总价：228000人民币

合同内已收费用。
合同内已收明细：
定金：50000人民币（已收）

合同内未收。
车牌尾款：178000人民币；人民币、港币等值金额：¥178000/$210044（应收）

合同外杂费明细。
换车费（赠送）：5000人民币（赠送）（不计入应收）
批文卡（赠送）：260港币（赠送）（不计入应收）
禁区纸（赠送）：744港币（赠送）（不计入应收）
核证本（赠送）：300港币（赠送）（不计入应收）
港币现金：5000港币（减免）
合同外杂费实收。
合同外杂费已收：0`;

    function stBlankRow(label) { return { label, cny: null, hkd: null, cnyAuto: false, hkdAuto: false, base: null }; }
    /* 标准费用包默认金额（2026-10-21 业务反馈）：打开即显示，特殊客户直接改数；
       解析后杂费段按客户数据整体覆盖，核算不受预置影响。中检验车/大陆保险每单不一，留空。
       车辆业务（2026-11-15）：过户费 $1,500 固定收（计入），牌费/保险每单不一留空；
       客户要做留牌/套牌等手续时在杂费区自己加行。 */
    const ST_FEE_PRESETS = {
      "两地牌": { "换车费": { cny: 5000 }, "批文卡": { hkd: 260 },
                  "禁区纸": { hkd: 744 }, "核证本": { hkd: 300 },
                  "中检验车": {}, "大陆保险": {} },
      "车辆":   { "过户费": { hkd: 1500 }, "牌费": {}, "保险": {} },
      "高才":   {},   /* 高才移民几乎无杂费：默认全空，特殊客户在杂费区手动加行 */
    };
    /* 续期收费固定费用清单（2026-11-18）：全部展示、勾选制（勾=本单收取），单港币。
       牌费金额每单不一留空手填；勾选但未填金额 → 预览出留白行、正式生成拦截提示。 */
    const ST_RENEW_FEES = [
      { name: "批文卡续期", hkd: 1000 }, { name: "海关备案", hkd: 500 },
      { name: "禁区纸续期", hkd: 2000 }, { name: "变更司机", hkd: 800 },
      { name: "过户", hkd: 1500 }, { name: "牌费", hkd: null },
    ];
    /* 未收行默认名随业务类型（2026-11-15 业务反馈）：两地牌最后一步是装卡+通关，
       车辆业务则是提车，高才最后一笔是第三期款（批准函后）——纸面「結算類型」与行名照显示。
       尾款文案必须与该业务标签组里的选项逐字一致（含「收」字），否则重命名落到不存在的
       选项上→整组无选中（2026-11-17 用户实测踩到）。 */
    const ST_TAIL_LABELS = { "两地牌": "装卡通关收尾款", "车辆": "提车收尾款", "高才": "收第三期款" };
    /* 各业务进入时的默认结算类型：高才最常见的收款节点是第二期（公司过户后），续期只有杂费结算 */
    const ST_DEFAULT_SETTLE = { "两地牌": "装卡通关收尾款", "车辆": "提车收尾款", "高才": "收第二期款", "续期": "杂费结算" };
    const ST_TAIL_NAMES = Object.values(ST_TAIL_LABELS);
    const stFeeNames = computed(() => Object.keys(ST_FEE_PRESETS[st.biz] || {}));
    function stFeePresetRows(biz) {
      return Object.entries(ST_FEE_PRESETS[biz] || {})
        .map(([name, d]) => ({ name, cny: d.cny ?? null, hkd: d.hkd ?? null,
                               gift: false, cnyAuto: false, hkdAuto: false, base: null }));
    }
    function stRenewPresetRows() {
      // 预置行人民币侧随建随折（有汇率时），让固定费用打开即见折算值；
      // base 锁 hkd（预置金额是港币），之后与普通行完全同款走通用联动
      const rate = parseFloat(st.rate);
      return ST_RENEW_FEES.map(f => {
        const hkd = f.hkd ?? null;
        const cny = hkd !== null && Number.isFinite(rate) && rate > 0
          ? Math.round(hkd / rate * 1.01 * 100) / 100 : null;
        return { name: f.name, cny, hkd, mark: "",
                 cnyAuto: cny !== null, hkdAuto: false, base: "hkd", on: false };
      });
    }
    function stAddRenew() {
      // 手动加一项（2026-11-18）：自定义费用同样走勾选逻辑；加即勾（加=要收），不想要就去勾或删行
      st.fees.push({ name: "", cny: null, hkd: null, mark: "", cnyAuto: false, hkdAuto: false,
                     base: null, on: true, manual: true });
    }
    /* 续期标记（2026-11-22 / 2026-11-27）：一行只可能无标记、赠送、已付三态之一。
       赠送＝公司承担，已付＝客户已付；二者都只上单展示金额，不进任何合计，
       所以用单一 mark 字段从数据结构上保证互斥，禁止出现两个独立布尔同时为真。 */
    function stFeeMark(f) { return f.mark === "gift" || f.mark === "paid" ? f.mark : ""; }
    function stSetRenewMark(f, mark) {
      const next = stFeeMark(f) === mark ? "" : mark;
      f.mark = next;
      if (next) f.on = true;   // 标记隐含要上单展示
    }
    /* 取消勾选＝这单根本不提这一项，赠送/已付标记一并清掉 */
    function stRenewOn(f) {
      f.on = !f.on;
      if (!f.on) f.mark = "";
    }
    function stRenewGift(f) { stSetRenewMark(f, "gift"); }
    function stRenewPaid(f) { stSetRenewMark(f, "paid"); }
    /* 切业务（2026-12-03 业务定稿）：金额区整体回到该业务默认态，四个方向一条规则。
       跟业务走的（结算类型 + 金额区，含杂费/实收/减免/下次需付）一律走 stBodyDefaults 这一份清单；
       跟客户走的抬头（群名/客户/日期/口岸/车辆信息/续期类型）不动，只有「清空」才清。
       此前「三家互切保留金额、只换杂费」与实际用法（切了业务＝新的一张）对不上，9362e2c 漏清也出在这。
       已选中的业务再点＝无操作：解析会直接改 st.biz，按钮已是选中态，再点不能清掉刚回填的数据。 */
    function stSetBiz(biz) {
      if (st.biz === biz) return;
      st.biz = biz;
      stBodyDefaults();
      const bizName = { "两地牌": "两地牌", "车辆": "车辆", "高才": "高才移民", "续期": "续期收费" }[biz] || biz;
      toast(`已切换到${bizName}业务，金额已清空`, "ok");
      stSchedulePreview();
    }
    /* 「本次收款」行名跟随选中的结算类型标签（2026-11-15 业务定稿）：
       切标签即重置为标签文案；用户手改行名仍被尊重，直到下次切标签。 */
    function stFollowTail() {
      if (st.uRows.length && String(st.settle_type || "").trim()) {
        st.uRows[0].label = st.settle_type;
      }
    }
    /* 表单复位分两段（2026-12-03）：跟客户走的抬头只有「清空」才动，跟业务走的「清空」与切业务共用。
       stBodyDefaults 是金额区复位的唯一清单——新增金额字段写进这里，切业务就自动清掉，
       不必（也不许）在别处再手写一份「要清哪几样」（9362e2c 漏清实收的病根）。 */
    function stHeadDefaults() {
      const d = new Date();
      st.group = ""; st.customer = ""; st.port = "深圳湾";
      st.vehicle = "";
      st.renewType = "两地牌续期";
      st.date = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    }
    function stBodyDefaults() {
      st.settle_type = ST_DEFAULT_SETTLE[st.biz];
      st.settle_custom = "";
      st.deds = [];   // 减免区：解析到才显示，空则整区隐藏
      st.paid = [{ name: "", amount: null, currency: "HKD" }];
      st.nextPay = { label: "下次需付款", cny: null, hkd: null, cnyAuto: false, hkdAuto: false, base: null };
      if (st.biz === "续期") {
        // 续期收费：无合同内款项，费用=固定清单（默认全不勾）
        st.tRows = []; st.rRows = []; st.uRows = [];
        st.fees = stRenewPresetRows();
        return;
      }
      st.tRows = [stBlankRow("总价")];
      st.rRows = [stBlankRow("定金")];
      st.uRows = [stBlankRow(ST_DEFAULT_SETTLE[st.biz])];
      st.fees = stFeePresetRows(st.biz);
    }
    function stDefaults() { stHeadDefaults(); stBodyDefaults(); }
    /* 进结算单页（selectMenu 调用）：首次进才铺默认模板，之后离开再回来保留已填内容——四个业务一致。
       以前拿「合同行为空」当还没初始化，续期本就没有合同行，每次回到本页都被整表清空（2026-12-04 修）。 */
    function stEnter() {
      if (!stInit) { stInit = true; stDefaults(); }
      stFetchRate();
      stSchedulePreview();                     // 右侧立即出模板稿
      stRateLockCheck();                       // 9:30 锁价失败才提示（当天一次），平时静默
    }

    /* 每日固定汇率（2026-12-09 定稿）：每天 9:30 服务端锁一个价，全天结算都用它。
       锁价失败时出单不受影响（自动沿用最近锁定价），但要让经办知道今天不是今天的价——
       过 9:40 仍未锁定才弹，且当天只弹一次（localStorage 记弹过哪天），重试中/9:30 前不弹。 */
    async function stRateLockCheck() {
      try {
        const r = await fetch("/api/settlement/rate/status");
        if (!r.ok) return;
        const d = await r.json();
        const shown = localStorage.getItem("fxLockWarnDay") === todayISO();
        st.rateFailWarn = !!d.warn && !shown;
        if (st.rateFailWarn) localStorage.setItem("fxLockWarnDay", todayISO());
      } catch { /* 状态接口挂了就当没事，出单走服务端自己的取价 */ }
    }

    async function stRateRetry() {
      st.rateRetrying = true;
      try {
        const d = await postJSON("/api/settlement/rate/refresh", {});
        if (d.status === "locked") {
          st.rateFailWarn = false;
          localStorage.removeItem("fxLockWarnDay");
          await stFetchRate();                 // 弹窗期间可能一直显示着沿用的旧价，刷新回当天锁定价
          toast("已锁定今天汇率 1¥＝" + st.rate, "ok");
        } else {
          toast("还是没拉到，后台每 30 分钟自动重试", "error", 3500);
        }
      } catch { toast("重试失败，稍后再试", "error", 3000); }
      st.rateRetrying = false;
    }

    async function stFetchRate(day) {
      /* day 为空＝当天实时；带日期＝历史快照（≤该日最近一条，返回实际生效日）。 */
      try {
        const q = day ? `?date=${encodeURIComponent(day)}` : "";
        const r = await fetch("/api/settlement/rate" + q);
        if (!r.ok) {
          const ex = await r.json().catch(() => null);
          toast(ex?.detail || "该日期暂无汇率记录", "error", 4500);
          return;
        }
        const d = await r.json();
        st.rate = String(d.cny_to_hkd);
        st.rateDay = d.date || "";
        st.rateBasis = d.basis || "today";
        if (d.basis === "history") toast(`已切到 ${d.date} 汇率，仅影响本次结算单计算`, "ok", 3500);
      } catch { /* 取不到就留空，生成时服务端再取 */ }
    }

    /* 历史汇率日历（2026-12-05 定稿，取代原「最近 10 天」下拉）：
       快照永久保留，可选范围＝[现存最早一条快照, 今天]，再往前没有记录、不可选；
       没有自己快照的日子（周末/节假日）沿用 ≤该日最近一条快照——主流做法，与服务端取值同口径。
       只改交互外观：选日后的取值（stFetchRate）、出单数据（stRatePayload）、×1.01 加成全部未动。 */
    const stRateGrid = computed(() => {
      const view = st.rateView;
      if (!view) return [];
      const [y, m] = view.split("-").map(Number);                // rateView＝正在看的年月 YYYY-MM
      const today = todayISO();
      const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;     // 当月 1 号前的空位（周一起排）
      const days = new Date(y, m, 0).getDate();
      // 沿用取值按日期升序扫：这里排一次，服务端乱序返回也不会取错（条数很小，开销可忽略）
      const list = st.rateDates.slice().sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      const snap = new Map(list.map(e => [e.day, e.cny_to_hkd]));
      const fixedSet = new Set(list.filter(e => e.fixed).map(e => e.day));   // 该日值为 9:30 锁定价
      const out = [];
      for (let i = 0; i < lead; i++) out.push(null);
      for (let d = 1; d <= days; d++) {
        const day = y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
        const wd = new Date(y, m - 1, d).getDay();
        const isToday = day === today, future = day > today;
        const own = snap.has(day);                               // 当天有自己的快照
        let from = null;                                         // ≤该日最近一条快照
        if (!own) for (const e of list) { if (e.day > day) break; from = e; }
        const carried = !own && !isToday && !future && from ? from : null;   // 休市日沿用
        const rate = future ? null : own ? snap.get(day) : carried ? carried.cny_to_hkd : null;   // 未来日期一律不显示汇率
        const text = rate === null ? (isToday ? (from ? "沿用" : "实时") : "") : Number(rate).toFixed(5);
        const when = m + "月" + d + "日 周" + "日一二三四五六"[wd];
        out.push({
          day,
          num: d,
          text,
          today: isToday,
          carry: !!carried,
          disabled: future || (!isToday && rate === null),        // 未来 / 没有任何汇率可用
          on: st.rateBasis === "today" ? isToday : st.rateDay === day,   // 当前生效的是哪一天（锁定价沿用时也如实指）
          tip: isToday ? (own ? (fixedSet.has(day) ? "今天 · 9:30 锁定价" : "今天 · 实时汇率")
               : from ? "今天 · 沿用锁定价" : "今天 · 实时汇率")
             : rate === null ? (future ? "未到日期，不可选" : "无汇率记录，不可选")
             : carried ? when + " · 休市日，沿用 " + carried.day.slice(5).replace("-", "/") + " 汇率 1¥＝" + text
             : when + " · 1¥＝" + text + " HK$",
        });
      }
      return out;
    });
    const stRateLabel = computed(() =>
      st.rateBasis === "history" || (st.rateBasis === "fixed" && st.rateDay !== todayISO())
        ? (st.rateDay || "").slice(5).replace("-", "/") + " 汇率"   // 选了历史 / 沿用之前某天的锁定价
        : "今天");                                                   // 当天锁定价就是今天的价，照常写「今天」
    /* 打开日历：视图落在当前生效日所在月（没选过＝当月）；每次打开都重取快照表与可选起点
       （永久保留后快照只增不减，今天的汇值也可能已刷新）。 */
    async function stToggleRatePicker() {
      if (st.ratePicker) { st.ratePicker = false; return; }
      st.rateView = ((st.rateBasis === "history" || st.rateBasis === "fixed") && st.rateDay
        ? st.rateDay : todayISO()).slice(0, 7);
      st.ratePicker = true;
      try {
        const r = await fetch("/api/settlement/rate/dates");
        if (r.ok) {
          const d = await r.json();
          st.rateDates = d.days || [];
          st.rateFirst = d.first_day || "";
        }
      } catch { /* 拉不到就按「只有今天可选」展示 */ }
    }
    /* 翻月：只能在 [起点所在月, 本月] 之间翻，到头的按钮禁用；没有快照时只有当月可看。 */
    const stRateMonth = computed(() => st.rateView
      ? st.rateView.slice(0, 4) + " 年 " + Number(st.rateView.slice(5)) + " 月" : "");
    const stRateCanPrev = computed(() => st.rateFirst !== "" && st.rateView > st.rateFirst.slice(0, 7));
    const stRateCanNext = computed(() => st.rateView < todayISO().slice(0, 7));
    function stRateShift(delta) {           // delta = -1 / +1 个月
      if (!st.rateView) return;             // 视图还没落定（浮层未开）：翻月不做任何事，不会算出 NaN
      const [y, m] = st.rateView.split("-").map(Number);
      const dt = new Date(y, m - 1 + delta, 1);
      st.rateView = dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0");
    }
    /* 关浮层的时机：焦点整个离开汇率控件才算——胶囊 ↔ 浮层内部是同一次停留，
       键盘 Tab 进日历不能被关掉（relatedTarget 是浮层里的按钮）。 */
    function stRateBlur(e) {
      const to = e.relatedTarget;
      if (!(to && e.currentTarget.contains(to))) st.ratePicker = false;
    }
    /* 选日入口：键盘在日历格里按回车选完，焦点先还给胶囊（格子会随浮层一起移除，否则焦点丢到页面上）。 */
    async function stRatePick(day) {
      const a = document.activeElement;
      if (a && a.closest && a.closest(".st-rate-pop")) document.querySelector(".st-rate-day").focus();
      await stPickRateDay(day);
    }

    async function stPickRateDay(day) {
      st.ratePicker = false;
      await stFetchRate(day === todayISO() ? "" : day);
    }

    /* 选了历史汇率时，预览/生成都要带上该汇率与生效日（纸面括号注随单留痕）。 */
    function stRatePayload() {
      return st.rateBasis === "history" && st.rate
        ? { rate: parseFloat(st.rate), rate_date: st.rateDay } : {};
    }

    /* 双币联动：改一边，另一边为空或仍是自动值时按抬头汇率补齐。
       双向折算一律 ×1.01（与引擎同口径，只做不说）。 */
    function stSync(row, which) {
      row[which + "Auto"] = false;
      const other = which === "cny" ? "hkd" : "cny";
      // 先手填的哪边就是这笔钱的币种（2026-10-21 业务定稿"输什么展示什么"）；本边清空则由对面接棒
      if (!row.base) {
        if (Number.isFinite(parseFloat(row[which]))) row.base = which;
      } else if (row.base === which && !Number.isFinite(parseFloat(row[which]))
                 && Number.isFinite(parseFloat(row[other]))) {
        row.base = other;
      }
      const rate = parseFloat(st.rate);
      if (!Number.isFinite(rate) || rate <= 0) return;
      const v = parseFloat(row[which]);
      if (!Number.isFinite(v)) return;
      if (row[other] !== null && row[other] !== "" && !row[other + "Auto"]) return;   // 对面手填过，不动
      row[other] = Math.round((which === "cny" ? v * rate * 1.01 : v / rate * 1.01) * 100) / 100;
      row[other + "Auto"] = true;
    }

    /* UI 模型 → 引擎表结构。draft=true 时空金额行保留为留白行（模板稿用）。 */
    function stToEngine(draft) {
      const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
      const pair = (label, cny, hkd, extra, base) => {
        if (!String(label || "").trim()) return null;
        const c = num(cny), h = num(hkd);
        if (c === null && h === null) return draft ? { item: label.trim(), amount: 0, blank: true } : null;
        // 主币种=先手填边（2026-10-21 业务定稿"输什么展示什么"）；base 缺省人民币
        if (c !== null && h !== null && base === "hkd")
          return { item: label.trim(), amount: h, currency: "HKD",
                   ...(c !== 0 ? { cny_equiv: c } : {}), ...extra };
        if (c !== null) return { item: label.trim(), amount: c, currency: "CNY",
                                 ...(h !== null && h !== 0 ? { hkd_equiv: h } : {}), ...extra };
        return { item: label.trim(), amount: h, currency: "HKD", ...extra };
      };
      const fee = f => {
        const name = String(f.name || "").trim();
        if (!name) return null;
        // 续期勾选制（2026-11-18 定稿）：未勾的项不落单不参与计算，纸面只展示勾中的
        if (isRenew && !f.on) return null;
        // 续期用单一 mark（gift/paid 互斥）；其他业务沿用原 gift 布尔
        const mark = isRenew ? stFeeMark(f) : (f.gift ? "gift" : "");
        const markFlag = mark === "gift" ? { gift: true }
                       : mark === "paid" ? { paid: true } : {};
        const c = num(f.cny), h = num(f.hkd);
        if (c === null && h === null)
          return draft ? { item: name, amount: 0, blank: true, ...markFlag } : null;
        if (c !== null && h !== null && f.base === "hkd")   // 先手填港币的杂费记港币
          return { item: name, amount: h, currency: "HKD", ...markFlag };
        return { item: name, amount: c !== null ? c : h, currency: c !== null ? "CNY" : "HKD",
                 ...markFlag };
      };
      // 实收/减免：什么币种就在哪个汇总里直接减，不做任何换算（也无第二框可填）
      const paid = p => {
        const name = String(p.name || "").trim();
        const a = num(p.amount);
        if (!name && a === null) return null;
        if (draft && a === null) return { item: name || "实收", amount: 0, blank: true };
        return { item: name || "实收", amount: a, currency: p.currency === "CNY" ? "CNY" : "HKD" };
      };
      const isRenew = st.biz === "续期";
      // 减免行与实收行同落 extra_paid（引擎同一个扣减口径），只是编辑区分开展示
      const ded = d => {
        const name = String(d.name || "").trim();
        const a = num(d.amount);
        if (!name && a === null) return null;
        return { item: name || "减免", amount: a, currency: d.currency === "CNY" ? "CNY" : "HKD" };
      };
      const data = { group: st.group, customer: st.customer, date: st.date,
                     settle_type: st.settle_type,
                     business: st.biz === "车辆" ? "港车买卖结算单"
                             : st.biz === "高才" ? "高才移民结算单"
                             : st.biz === "续期" ? "续期收费结算单" : "现牌结算单" };
      if (isRenew) {
        // 续期收费：纸面「結算類型」=所选类型；无合同内款项，费用全在 extra_fees（勾选项、单港币）
        data.renew_type = st.renewType;
        data.contract_total = []; data.contract_paid = []; data.contract_unpaid = [];
      } else {
        if (st.biz === "车辆") data.vehicle = st.vehicle;   // 引擎纸面自動顯示「購買車輛」行
        else data.port = st.port;
        data.contract_total  = st.tRows.map(r => pair(r.label, r.cny, r.hkd, null, r.base)).filter(Boolean);
        data.contract_paid   = st.rRows.map(r => pair(r.label, r.cny, r.hkd, null, r.base)).filter(Boolean);
        data.contract_unpaid = st.uRows.map(r => pair(r.label, r.cny, r.hkd, { status: "today" }, r.base)).filter(Boolean);
      }
      data.extra_fees      = st.fees.map(fee).filter(Boolean);
      data.extra_paid      = [...st.deds.map(ded), ...st.paid.map(paid)].filter(Boolean);
      // 下次需付：两地牌/车辆/高才（续期收费没有下次付款）；填了金额才随单走，纸面表格行展示，不进任何核算。
      // 款项名称清空时回落默认，不许因为名称空就把这行丢掉
      if (st.biz !== "续期" && st.nextPay && (num(st.nextPay.cny) !== null || num(st.nextPay.hkd) !== null))
        data.next_pay = pair(String(st.nextPay.label || "").trim() || "下次需付款",
                             st.nextPay.cny, st.nextPay.hkd, null, st.nextPay.base);
      return data;
    }

    /* 底栏实时合计（与引擎今日需付同源口径） */
    const stTotals = computed(() => {
      const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
      let inC = 0, inH = 0, outC = 0, outH = 0;
      st.rRows.forEach(r => { inC += num(r.cny); inH += num(r.hkd); });
      st.uRows.forEach(r => { outC += num(r.cny); outH += num(r.hkd); });
      // 续期勾选制：未勾项不计；赠送/已付只展示、同样不计（2026-11-18 / 11-27 定稿）
      st.fees.forEach(f => {
        const mark = st.biz === "续期" ? stFeeMark(f) : (f.gift ? "gift" : "");
        if (mark !== "gift" && mark !== "paid" && !(st.biz === "续期" && !f.on)) {
          outC += num(f.cny); outH += num(f.hkd);
        }
      });
      st.paid.forEach(p => { if (p.currency === "CNY") inC += num(p.amount); else inH += num(p.amount); });
      // 减免不是收到的现金，不计入「已收」；真正数字以引擎生成为准
      const f2 = n => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return `已收 ¥${f2(inC)} / HK$${f2(inH)} · 应收 ¥${f2(outC)} / HK$${f2(outH)}`;
    });

    /* 解析结果（引擎表结构）→ UI 模型回填 */
    function stFromParsed(p) {
      const pair = e => {
        const amt = Number(e?.amount) || null;
        // base=解析出的原币种（输什么记什么），等值一侧仅作参考
        if (e?.currency === "HKD") return { base: "hkd", cny: Number(e.cny_equiv) || null, hkd: amt };
        return { base: "cny", cny: amt, hkd: Number(e.hkd_equiv) || null };
      };
      const mk = (label, e) => ({ label: (e?.item || label || "").trim() || label,
                                  ...pair(e), cnyAuto: false, hkdAuto: false });
      const fill = (arr, cur, def) => {
        if ((arr || []).length) return arr.map(e => mk(def, e));
        const kept = cur.filter(r => Number.isFinite(parseFloat(r.cny)) || Number.isFinite(parseFloat(r.hkd)) || String(r.label || "").trim());
        return kept.length ? kept : [stBlankRow(def)];
      };
      // 抬头：规则解析逐字优先（routes.py），AI 只补口语串联没标签的情况，这里只管接收。
      // 结算类型存原文不归一成 5 个选项——纯显示字段（2026-11-15 起不参与核算）。
      st.group = String(p.group || st.group || "").trim();
      st.customer = String(p.customer || st.customer || "").trim();
      st.port = String(p.port || st.port || "").trim();
      // 业务类型：解析原文带「高才/移民」切高才业务；带「买卖/车辆」或给出购买车辆/车牌切车辆业务
      if (/高才|移民|批准函|入境事务处/.test(String(p.business || ""))) {
        st.biz = "高才";
      } else if (/买卖|车辆/.test(String(p.business || "")) || String(p.vehicle || p.plate || "").trim()) {
        st.biz = "车辆";
        st.vehicle = String(p.vehicle || p.plate || "").trim();
      } else if (String(p.business || "").trim()) {
        st.biz = "两地牌";
      }
      st.date = String(p.date || st.date || "").trim();
      const stType = String(p.settle_type || "").trim();
      if (stType) {
        st.settle_type = stType;
        st.settle_custom = stPresets.value.includes(stType) ? "" : stType;
        if (stType === "收尾款" || stType === "第三期款" || ST_TAIL_NAMES.includes(stType)) {
          st.settle_type = ST_TAIL_LABELS[st.biz];   // 尾款类结算类型按业务显示新名（纯显示）
          st.settle_custom = "";
        }
      }
      st.tRows = fill(p.contract_total, st.tRows, "总价");
      st.rRows = fill(p.contract_paid, st.rRows, "定金");
      st.uRows = fill(p.contract_unpaid, st.uRows, "尾款").map(r => ({ ...r, status: "today" }));
      st.fees = (p.extra_fees || []).map(e => ({
        name: e.item || "", ...pair(e), gift: !!e.gift, cnyAuto: false, hkdAuto: false,
      }));
      // 解析出的 extra_paid 全进「减免」区（最常见来源）；真收到的杂费现金在实收区手填。
      // 两区生成时都落回引擎 extra_paid，数字不受分区影响。
      st.deds = (p.extra_paid || []).map(e => ({ name: e.item || "", amount: Number(e.amount) || null,
        currency: e.currency === "CNY" ? "CNY" : "HKD" }));
      st.paid = [];
      st.nextPay = { label: "下次需付款", cny: null, hkd: null, cnyAuto: false, hkdAuto: false, base: null };   // 解析不识别这项，手填
      if (!st.fees.length) st.fees = [{ name: "", cny: null, hkd: null, gift: false, cnyAuto: false, hkdAuto: false, base: null }];
      if (!st.paid.length) st.paid = [{ name: "", amount: null, currency: "HKD" }];
    }

    let stParseTimer = null;
    async function stParse() {
      st.parsing = true; st.parseSec = 0; st.notes = [];
      clearInterval(stParseTimer);
      const t0 = Date.now();
      stParseTimer = setInterval(() => { st.parseSec = Math.floor((Date.now() - t0) / 1000); }, 1000);
      try {
        const d = await postJSON("/api/settlement/parse", { text: st.text });
        stFromParsed(d.data);
        st.notes = d.notes || [];
        st.result = null;
        stSchedulePreview();
        toast(d.source === "llm" ? "已按 AI 整理出明细，请逐行核对" : "解析完成，请核对金额与币种", "ok");
      } catch (e) {
        toast(e.message || "解析失败", "error", 6000);
      } finally { clearInterval(stParseTimer); st.parsing = false; }
    }

    let stPvTimer = null;
    function stSchedulePreview() {
      if (!isSettlement.value) return;
      // 生成后再改表单：撤下过时成品、回到实时预览，重新点「生成结算单」即出新单（2026-10-21 业务反馈）
      if (st.result) st.result = null;
      clearTimeout(stPvTimer);
      stPvTimer = setTimeout(stPreview, 350);
    }
    watch(() => [st.tRows, st.rRows, st.uRows, st.fees, st.deds, st.paid, st.nextPay,
                 st.group, st.customer, st.date, st.port, st.settle_type, st.renewType],
          stSchedulePreview, { deep: true });
    // 续期固定项：汇率异步到达/切换时，把空着的 ¥ 侧补上折算值（只补空、不碰手填值和手动项）
    watch(() => st.rate, () => {
      if (st.biz !== "续期") return;
      const rate = parseFloat(st.rate);
      if (!(rate > 0)) return;
      st.fees.forEach(f => {
        if (!f.manual && !Number.isFinite(parseFloat(f.cny)) && Number.isFinite(parseFloat(f.hkd))) {
          f.cny = Math.round(parseFloat(f.hkd) / rate * 1.01 * 100) / 100;
        }
      });
    });
    let stPvSeq = 0;
    async function stPreview() {
      const seq = ++stPvSeq;
      const draftPayload = stToEngine(true);
      // 续期全不勾：没有可出单的内容，右栏不展示成品、提示勾选后出单（2026-11-18 定稿）
      if (st.biz === "续期" && !(draftPayload.extra_fees || []).length) {
        if (st.preview) st.preview = null;
        return;
      }
      try {
        const d = await postJSON("/api/settlement/preview", { data: draftPayload, ...stRatePayload() });
        if (seq !== stPvSeq) return;   // 迟到的旧响应丢弃，别盖住新图
        const t = Date.now();
        // 幕后把新图加载完再原地换 src：img 元素不销毁重建（去掉 :key 后 Vue 原地 patch），
        // 无空白无淡入重跑，观感是"纸面那个字段原地变了"而不是整页刷新
        const url = d.png_url + "?t=" + t;
        const probe = new Image();
        probe.onload = () => {
          if (seq !== stPvSeq) return;
          if (st.preview) { st.preview.url = d.png_url; st.preview.t = t; }
          else st.preview = { url: d.png_url, t };
        };
        probe.src = url;
      } catch { /* 预览失败静默：右栏保留上一张或占位 */ }
    }
    async function stGenerate() {
      const missing = [["群名", st.group], ["客户", st.customer]]
        .filter(([, v]) => !String(v || "").trim());
      if (missing.length) {
        toast(`「${missing.map(m => m[0]).join("」「")}」还没填，填一下才能出单`, "error", 4500);
        const inputs = [...document.querySelectorAll('.st-head-row input:not([type="radio"])')];
        const first = missing[0][0] === "群名" ? inputs[0] : inputs[1];
        first?.focus();
        first?.classList.add("st-miss");
        setTimeout(() => first?.classList.remove("st-miss"), 2500);
        return;
      }
      const payload = stToEngine(false);
      // 续期：实收区有数但一个费用项都没勾 → 会生成只有负数抵扣行的废单，先拦
      if (st.biz === "续期" && !(payload.extra_fees || []).length) {
        toast(st.paid.some(p => Number.isFinite(parseFloat(p.amount)))
          ? "还没勾续期费用项——实收要抵的是勾选项的钱，先去勾" : "先勾选要收的续期费用项", "warn", 4500);
        return;
      }
      if (!["contract_total", "contract_paid", "contract_unpaid", "extra_fees", "extra_paid"]
            .some(k => (payload[k] || []).length)) {
        toast("请先填金额，或粘贴资料点「解析」", "warn");
        return;
      }
      st.generating = true;
      try {
        st.result = await postJSON("/api/settlement/generate", { data: payload, ...stRatePayload() });
        st.result.t = Date.now();
        const n = (st.result.warnings || []).length;
        toast(n ? `已出单，有 ${n} 项请核对（见右侧）` : "结算单已生成", n ? "warn" : "ok");
      } catch (e) {
        toast(e.message || "生成失败", "error", 6000);
      } finally { st.generating = false; }
    }
    function stAddFee() { st.fees.push({ name: "", cny: null, hkd: null, gift: false, cnyAuto: false, hkdAuto: false, base: null }); }
    function stAddPaid() { st.paid.push({ name: "", amount: null, currency: "HKD" }); }
    /* 续期实收双框（2026-11-18）：方向格=真正入账的币种（载荷/抵扣口径与旧版完全一致），
       另一格=足额折算展示（实收足额抵扣，不加 1%——1% 只属于"要收的钱"）。
       清空方向格=两框重置解锁换方向。仅续期收费使用，其他业务实收区原样。 */
    const paidHasAmt = p => Number.isFinite(parseFloat(p.amount));
    function paidHkdOf(p) {
      const a = parseFloat(p.amount);
      const rate = parseFloat(st.rate);
      if (!Number.isFinite(a) || !Number.isFinite(rate) || rate <= 0) return null;
      return p.currency === "HKD" ? a : Math.round(a * rate * 100) / 100;
    }
    function paidCnyOf(p) {
      const a = parseFloat(p.amount);
      const rate = parseFloat(st.rate);
      if (!Number.isFinite(a) || !Number.isFinite(rate) || rate <= 0) return null;
      return p.currency === "CNY" ? a : Math.round(a / rate * 100) / 100;
    }
    function paidOnHkd(p, ev) {
      const v = ev.target.value.trim();
      if (v === "") { p.amount = null; p.currency = "HKD"; return; }   // 清空=两框重置
      const n = parseFloat(v);
      if (Number.isFinite(n)) { p.currency = "HKD"; p.amount = n; }
    }
    function paidOnCny(p, ev) {
      const v = ev.target.value.trim();
      if (v === "") { p.amount = null; return; }   // 清空=两框重置
      const n = parseFloat(v);
      if (Number.isFinite(n)) { p.currency = "CNY"; p.amount = n; }
    }
    /* 合同内已收支持多笔（定金+二期款…）：引擎/备注/纸面本就按列表处理，这里只补个入口 */
    function stAddRecv() { st.rRows.push(stBlankRow("已收")); }
    function stReset() {
      st.text = ""; st.notes = []; st.result = null; st.preview = null;
      if (st.rateBasis === "history") { st.rateBasis = "today"; st.rateDay = ""; stFetchRate(""); }
      stDefaults();
    }

    return {
      toasts,
      types, currencies, selected, form, aiFilled, nlText, extractNotes, warnNotes, payNotes, notesModal,
      checkGroup, ckRows, ckGroupEn, ckRowFacts, ckOn, ckToggle, ckFactClass, ckRowIssue, binaryCheck, ckOptions,
      promiseRows, onPromiseRow, addPromiseRow, delPromiseRow,
      extracting, parsing, generating, result, resultModal, historyOpen, historyItems, elapsed, pipe,
      cfg, currencyLabel, totalKey, total, payment, menu, isActive, paneKey,
      selectMenu, runExtract, addRow, delRow, resetPayRows, onAmount, paySum, payOk,
      missing, missingTotal, canGenerate, jumpMissing,
      fieldState, onFieldInput, confirmAI,
      onlyIssue, openPay, ledgerMode, ledgerSections, sealOn,
      shortLabel, inpSize, rowIssue, rowIcon, stepIssue, condText, togglePay, eventPlaceholder, aiOpen,
      feeMain, feeRest, payDone, overall, payIssue, fixDiffToLast, genBlock, tryGenerate,
      pvState, pvError, pvIssues, pvIssuesOpen, pvHasContent, sheetEl, pvScroll, renderPreview,
      onPaneFocusin, onPaneFocusout, onPanePointerdown, onPreviewPanePointerdown, onHitDateChange,
      isToday, setSignToday,
      generate, download, downloadPdfNow, downloadBlank, viewHistoryResult, viewHistoryPdf, pdfBusy,
      toCN, commas, SEQ_CN, todayISO, nlPlaceholder, templateName, fxAbout, fxNotice,
      isSettlement, st, stPlaceholder, stTotals, stSrcOpen,
      isInvoice, inv, INV_METHODS, INV_CURRENCIES, INV_PAYEE, invCur, invAmountText, invCNText, invDate, invSign, invSeal,
      invScroll, invSheet, invDownload, invExportPng, invNew, invReserve, invEdited, invCopyImage, invCloseCopy, invMethodOn,
      invFocusin, invFocusout, invPointerdown, invPreviewDown,
      stRateGrid, stRateLabel, stRateMonth, stRateCanPrev, stRateCanNext, stRateShift,
      stToggleRatePicker, stPickRateDay, stRateBlur, stRatePick, stPorts, stSetBiz, stFeeNames, stFollowTail, stPresets,
      stParse, stGenerate, stSync, stAddFee, stAddPaid, stAddRecv, stAddRenew, stRenewOn, stRenewGift, stRenewPaid, paidHasAmt, paidHkdOf, paidCnyOf, paidOnHkd, paidOnCny, stReset, stFetchRate, stRateRetry, saveAs, icon,
      isContracts, ct, ctEmpty, ctFetch, ctReset, ctQuick, ctWord, ctPdf,
      ctItems, ctCounts, ctSetView, ctSetStatus, ctSigUrl, ctShortTime, ctPhone,
      ctNickFallback, ctCopyPhone, ctSig, ctOpenSig, ctCloseSig, CT_TABS,
      ctResetTarget, ctResetting, ctAskReset, ctAskResetByNo, ctCancelReset, ctConfirmReset,
      fwTtl, fwLoaded, fwSaving, fwLoad, fwSave,
      ctIsSynced, ctSetChannel, ctChCounts, ctSpine, ctDoc, ctAskSync, gbAskSync, ctCancelSync,
      ctLife, ctBadge, ctAmtLab, ctToggleMore, ctCloseMore,
      bizBand, bizIc,
      ctConfirmSync, ctSyncTarget, ctSyncing, dw, dwGroups, dwDoc, dwOpen, dwClose, dwFileUrl,
      dwReview, dwPickUpload, dwOnFile, dwSaveInfo, dwStText, dwStCls, dwFileInput,
      DW_RJ_TPLS, dwMarked, dwSel, dwPickPhoto, dwMarkStart, dwMarkTargetName, dwMarkConfirm,
      isUsers, isFullPage, um, umEmpty, umFetch, umReset, umInitial, umSetRole, umRevealOpenid,
      isExtSeal, ex, exPick, exReset, exConfirm, exPt, exHlStyle, exManualStyle,
    };
  },

  template: /* html */ `
  <div class="app" :class="{ 'full-page': isFullPage }">
    <!-- ================= 顶部导航条 ================= -->
    <header class="topbar">
      <div class="brand">
        <div class="logo">華星</div>
        <div class="sub">CONTRACT · AGENT</div>
      </div>
      <nav class="nav">
        <template v-for="g in menu" :key="g.title">
          <div class="nav-item" :class="{active: g.list.some(it => isActive(it))}"
               @click="g.list.some(it => isActive(it)) || selectMenu(g.list[0])">
            <span>{{ g.title }}</span>
            <template v-if="g.list.length > 1">
              <span class="caret">▾</span>
              <div class="dropdown">
                <div v-for="(it, ii) in g.list" :key="it.key + it.port"
                     class="dd-item" :class="{active: isActive(it)}" :title="it.label"
                     @click.stop="selectMenu(it)">
                  <span class="num">{{ String(ii + 1).padStart(2, '0') }}</span>
                  <span>{{ it.label }}</span>
                </div>
              </div>
            </template>
          </div>
        </template>
      </nav>
      <div class="top-right">
        <div class="today-dot"><i></i>{{ todayISO() }}</div>
        <button class="side-btn" @click="openHistory">生成历史</button>
      </div>
    </header>

    <!-- ================= 合同管理：卡片视图（全宽，占满两栏） ================= -->
    <section class="pane ct-pane" v-if="isContracts">
      <div class="pane-top ct-top">
        <h2>合同管理</h2>
        <span class="tpl-name">已生成并落库的合同 · 签署信息由小程序签章回传</span>
        <span class="spacer"></span>
        <div class="ct-viewseg">
          <button :class="{ on: ct.view === 'card' }" @click="ctSetView('card')"
                  title="卡片视图"><span v-html="icon('grid', 'ct-seg-ic')"></span>卡片</button>
          <button :class="{ on: ct.view === 'list' }" @click="ctSetView('list')"
                  title="列表视图"><span v-html="icon('list', 'ct-seg-ic')"></span>列表</button>
        </div>
      </div>
      <div class="ct-filters">
        <div class="ct-range">
          <span class="ct-lab">生成日期</span>
          <input class="f-inp" type="date" v-model="ct.from" title="起始日期（含当天）">
          <span class="ct-tilde">至</span>
          <input class="f-inp" type="date" v-model="ct.to" title="结束日期（含当天）">
        </div>
        <div class="ct-quick">
          <button class="chip" @click="ctQuick('7')">近7天</button>
          <button class="chip" @click="ctQuick('30')">近30天</button>
          <button class="chip" @click="ctQuick('month')">本月</button>
        </div>
        <input class="f-inp ct-search" v-model.trim="ct.client"
               placeholder="客户 / 签署人 / 手机号 / 编号" @keyup.enter="ctFetch">
        <select class="f-inp ct-type" v-model="ct.type" @change="ctFetch">
          <option value="">全部业务</option>
          <option v-for="t in types" :key="t.key" :value="t.key">{{ t.label }}</option>
        </select>
        <button class="btn primary" @click="ctFetch">查询</button>
        <button class="btn ghost" @click="ctReset">重置</button>
        <span class="spacer"></span>
        <span class="ct-count" v-if="ct.fetched && !ct.loading">
          共 {{ ct.status === 'all' ? ct.total : ctItems.length }} 份<template v-if="ct.status !== 'all'"> · 已筛选（查询结果 {{ ct.items.length }} 份）</template><template v-else-if="ct.items.length < ct.total">（显示最近 {{ ct.items.length }} 份）</template>
        </span>
      </div>
      <div class="ct-statusbar">
        <div class="ct-channel">
          <button class="ct-chbtn" :class="{ on: ct.channel === 'online' }" @click="ctSetChannel('online')"
                  title="已同步给管理员，可转发客户在线签署">在线合同 <i>{{ ctChCounts.online }}</i></button>
          <button class="ct-chbtn" :class="{ on: ct.channel === 'offline' }" @click="ctSetChannel('offline')"
                  title="未同步合同：打印后客户在公司现场签署">线下合同 <i>{{ ctChCounts.offline }}</i></button>
        </div>
        <div class="ct-stabs" v-if="ct.channel === 'online'">
          <button v-for="t in CT_TABS" :key="t.key" class="ct-stab"
                  :class="{ on: ct.status === t.key }" @click="ctSetStatus(t.key)">
            {{ t.label }}<i>{{ ctCounts[t.key] }}</i>
          </button>
          <label class="ct-ttl" title="管理员转发合同后，客户在小程序可读可签的时长；从第一次转发起算，过期需重新转发">转发有效期
            <input type="number" min="0.01" step="0.5" v-model.number="fwTtl" :disabled="!fwLoaded || fwSaving"
                   @change="fwSave" @keyup.enter="$event.target.blur()"> 小时
          </label>
        </div>
        <span class="ct-sort" v-else>线下合同 · 打印后现场签署，系统不记录纸面签署状态</span>
      </div>
      <div class="pane-body ct-body">
        <div class="ct-err" v-if="ct.error">⚠ {{ ct.error }}</div>
        <div class="ct-loading" v-else-if="ct.loading"><span class="spin dark"></span> 查询中…</div>
        <div class="ct-grid" v-else-if="ctItems.length && ct.view === 'card'">
          <article class="ct-card" :class="ctSpine(h)" v-for="h in ctItems" :key="h.no">
            <span class="c-bizband" :style="{ background: bizBand(h) }"></span>

            <!-- ① Header：身份 + 状态徽章（位置恒定，扫视靠位置定位） -->
            <div class="c-row1">
              <span class="c-bizic" :style="{ background: bizBand(h) + '1f' }">{{ bizIc(h) }}</span>
              <div class="c-hgroup">
                <div class="c-title">{{ (h.type_label || '—').split('（')[0] }}</div>
                <div class="c-facts" v-if="h.key_facts && h.key_facts.length">
                  <span class="c-fact" v-for="(f, i) in h.key_facts" :key="i">{{ f }}</span>
                </div>
              </div>
              <span class="c-badge" :class="'b-' + ctBadge(h).c">{{ ctBadge(h).t }}</span>
            </div>

            <!-- ② Body：金额是唯一视觉焦点（只放总金额，不挂订金/分期/签署日） -->
            <div class="c-amtrow">
              <div class="c-amount" :class="{ empty: !h.amount }">
                <div class="c-amt-num" v-if="h.amount"><small>{{ h.currency === 'CNY' ? '¥' : 'HK$' }}</small>{{ commas(h.amount) }}</div>
                <div class="c-amt-num" v-else>—</div>
                <div class="c-amt-lab">{{ ctAmtLab(h) }}</div>
              </div>
              <div class="c-who">
                <div class="c-who-lab">客户</div>
                <div class="c-who-nm">{{ h.client || '—' }}</div>
              </div>
            </div>

            <!-- ③ 生命周期 stepper：生成 → 同步 → 签署 → 资料 -->
            <div class="c-life">
              <div class="c-life-h">
                <span class="c-life-t">合同进度</span>
                <span class="c-life-n" v-if="ctLife(h).done">已走完</span>
                <span class="c-life-n" v-else>第 {{ ctLife(h).cur }} / 4 步</span>
              </div>
              <div class="c-steps">
                <div class="c-step" v-for="s in ctLife(h).steps" :key="s.key" :class="'s-' + s.state">
                  {{ s.label }}<small v-if="s.sub">{{ s.sub }}</small>
                </div>
              </div>
            </div>

            <!-- 已签：签名缩略图 + 签署人（核对信息，次要层级）。签名图 404 时整块不渲染，不留空框 -->
            <div class="c-sigrow" v-if="h.signed">
              <span class="c-sig" v-if="!h._sigErr" @click="ctOpenSig(h)" title="点击查看签名大图">
                <img :src="ctSigUrl(h.no, h.signed_at)" loading="lazy" draggable="false" alt=""
                     @error="h._sigErr = true"></span>
              <div class="c-sigmeta" :class="{ alone: h._sigErr }">
                <b>{{ ctNickFallback(h) }}</b><span v-if="h.signer_phone"> · <span class="mono">{{ ctPhone(h.signer_phone) }}</span></span><br>
                签署于 {{ ctShortTime(h.signed_at) }}
              </div>
            </div>

            <!-- 提示条：只在该状态出现，一句话 -->
            <div class="c-hint wait" v-if="!h.signed && ctIsSynced(h)">
              <span class="c-hint-ic" v-html="icon('pen', 'ct-pen-ic')"></span>
              <span>已同步给管理员，<b>转发给客户后签署即回传</b></span>
            </div>
            <div class="c-hint off" v-else-if="!ctIsSynced(h)">
              <span class="c-hint-ic">🖨</span>
              <span>打印后现场签署，<b>系统不记录纸面签署状态</b></span>
            </div>
            <div class="c-hint err" v-else-if="h.doc_status === 'correction'">
              <span class="c-hint-ic">⚠</span>
              <span><b>办理资料需补正</b>，点击「处理补正」逐张查看退回项</span>
            </div>

            <!-- ④ Footer：操作分级——1 主 + 2 次要 + ⋯ 收纳低频/危险 -->
            <div class="c-row4">
              <span class="c-no" :title="'NO.' + h.no">{{ h.no }}</span>
              <span class="spacer"></span>
              <button class="btn sm ghost" @click="ctWord(h)">Word</button>
              <button class="btn sm ghost" :disabled="pdfBusy" @click="ctPdf(h)">{{ pdfBusy ? '…' : 'PDF' }}</button>
              <button v-if="!ctIsSynced(h)" class="btn sm gold" @click="ctAskSync(h)"
                      title="同步给管理员，由管理员在小程序转发给客户签署">同步 ↗</button>
              <button v-if="ctIsSynced(h) && h.signed" class="btn sm"
                      :class="h.doc_status === 'correction' ? 'gold' : 'primary'"
                      @click="dwOpen(h)">{{ h.doc_status === 'correction' ? '处理补正' : '资料审核' }}</button>
              <button v-if="ctIsSynced(h) || h.signed" class="btn sm ghost c-more-btn"
                      :class="{ on: ct.moreNo === h.no }" @click="ctToggleMore(h.no)"
                      title="更多操作">⋯</button>
            </div>

            <!-- 低频操作：卡片内联展开（不用 absolute，避免被 .ct-card overflow:hidden 裁掉） -->
            <div class="c-more" v-if="ct.moreNo === h.no">
              <a v-if="h.signed" @click="ctOpenSig(h); ctCloseMore()">查看签名大图</a>
              <a v-if="h.signed" class="warn" @click="ctAskReset(h); ctCloseMore()"
                 title="签错或需重签：清空办理资料、关掉转发窗口，合同回到待签署">撤销签署</a>
            </div>
          </article>
        </div>
        <table class="ct-table" v-else-if="ctItems.length">
          <thead><tr>
            <th>合同编号</th><th>业务</th><th>客户 / 签约方</th><th>金额</th>
            <th class="ct-col-opt">生成时间</th><th>状态</th><th>渠道 / 资料</th><th>签署人与手机号</th><th class="ct-act">操作</th>
          </tr></thead>
          <tbody>
            <tr v-for="h in ctItems" :key="h.no">
              <td class="mono">{{ h.no }}</td>
              <td>{{ h.type_label }}</td>
              <td class="ct-name">{{ h.client || '—' }}</td>
              <td class="mono" :class="{ dim: !h.amount }">
                {{ h.amount ? (h.currency === 'CNY' ? '¥' : 'HK$') + commas(h.amount) : '—' }}
              </td>
              <td class="dim ct-col-opt">{{ h.created_at }}</td>
              <td>
                <span class="ct-tag" :class="h.signed ? 'sign' : 'wait'">{{ h.signed ? '已签' : '待签' }}</span>
              </td>
              <td>
                <span class="ct-tag" :class="ctIsSynced(h) ? 'ok' : 'wait'">{{ ctIsSynced(h) ? '在线' : '线下' }}</span>
                <span v-if="ctIsSynced(h) && h.signed" class="c-docpill t" :class="'p-' + ctDoc(h).c"
                      title="点击审核办理资料" @click="dwOpen(h)">{{ ctDoc(h).t }}</span>
              </td>
              <td>
                <div class="ct-signer-cell" v-if="h.signed">
                  <img v-if="!h._sigErr" class="ct-sigthumb" :src="ctSigUrl(h.no, h.signed_at)" loading="lazy"
                       alt="签名" title="点击查看签名大图" @click="ctOpenSig(h)" @error="h._sigErr = true">
                  <span v-else class="ct-sigthumb ph">图缺失</span>
                  <span class="ct-who">
                    <b>
                      <img v-if="h.signer_avatar_url && !h._avErr" class="ct-avmini"
                           :src="h.signer_avatar_url" loading="lazy" alt="" @error="h._avErr = true">
                      {{ ctNickFallback(h) }}
                    </b>
                    <span>{{ h.signer_phone ? ctPhone(h.signer_phone) : '未授权手机号' }}</span>
                  </span>
                </div>
                <span v-else class="dim">未签</span>
              </td>
              <td class="ct-act">
                <button v-if="!ctIsSynced(h)" class="btn sm gold" @click="ctAskSync(h)">同步</button>
                <button v-if="ctIsSynced(h) && h.signed" class="btn sm" @click="dwOpen(h)">资料</button>
                <button class="btn sm" @click="ctWord(h)">Word</button>
                <button class="btn sm ghost" :disabled="pdfBusy" @click="ctPdf(h)">{{ pdfBusy ? '…' : 'PDF' }}</button>
                <button v-if="h.signed" class="btn sm ghost ct-row-reset" @click="ctAskReset(h)"
                        title="撤销签署：清空办理资料并关掉转发窗口，合同回到待签署">撤销签署</button>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="ct-empty" v-else-if="ctEmpty">
          <div class="ct-empty-mark">卷</div>
          <div>{{ (ct.client || ct.type || ct.from || ct.to || ct.status !== 'all') ? '没有符合条件的合同' : '还没有生成过合同' }}</div>
        </div>
      </div>
    </section>

    <!-- ================= 用户管理：小程序登录用户（只读，版式复用合同管理的列表骨架） ================= -->
    <section class="pane ct-pane" v-if="isUsers">
      <div class="pane-top ct-top">
        <h2>用户管理</h2>
        <span class="tpl-name">小程序登录用户 · 按最近登录倒序 · 仅角色可编辑</span>
      </div>
      <div class="ct-filters">
        <input class="f-inp ct-client" v-model.trim="um.keyword"
               placeholder="昵称 / 手机号（模糊）" @keyup.enter="umFetch">
        <button class="btn primary" @click="umFetch">查询</button>
        <button class="btn ghost" @click="umReset">重置</button>
        <span class="spacer"></span>
        <span class="ct-count" v-if="um.fetched && !um.loading">共 {{ um.total }} 位用户</span>
      </div>
      <div class="pane-body ct-body">
        <div class="ct-err" v-if="um.error">⚠ {{ um.error }}</div>
        <div class="ct-loading" v-else-if="um.loading"><span class="spin dark"></span> 查询中…</div>
        <table class="ct-table" v-else-if="um.items.length">
          <thead><tr>
            <th>账号</th><th>微信标识</th><th>昵称</th><th>头像</th><th>授权手机号</th><th>角色</th><th>最近登录</th><th>注册时间</th>
          </tr></thead>
          <tbody>
            <tr v-for="u in um.items" :key="u.id">
              <td class="mono">{{ u.account }}</td>
              <td class="mono um-oid" :class="{ open: u._reveal }"
                  :title="u.openid_full ? '完整 openid：' + u.openid_full + '（点击复制）' : '未记录 openid'"
                  @click="umRevealOpenid(u)">{{ u._reveal ? (u.openid_full || '—') : (u.openid || '—') }}</td>
              <td class="ct-name">{{ u.nickname || '—' }}</td>
              <td>
                <img v-if="u.avatar_url" class="um-av" :src="u.avatar_url" :alt="u.nickname || u.account">
                <span v-else class="um-av ph">{{ umInitial(u) }}</span>
              </td>
              <td class="mono">{{ u.phone || '未授权' }}</td>
              <td>
                <select class="f-inp um-role" :class="'r-' + (u.role || 'user')" :value="u.role || 'user'"
                        :title="'当前角色：' + (u.role_label || '普通用户')"
                        @change="umSetRole(u, $event.target.value)">
                  <option v-for="(label, key) in um.roles" :key="key" :value="key">{{ label }}</option>
                </select>
              </td>
              <td class="dim">{{ u.last_login_at || '—' }}</td>
              <td class="dim">{{ u.created_at || '—' }}</td>
            </tr>
          </tbody>
        </table>
        <div class="ct-empty" v-else-if="umEmpty">
          <div class="ct-empty-mark">户</div>
          <div>{{ um.keyword ? '没有匹配的用户' : '还没有小程序用户登录' }}</div>
        </div>
      </div>
    </section>

    <!-- ================= 外部盖章：上传 → 识别确认 → 落章下载 ================= -->
    <section class="pane ext-pane" v-if="isExtSeal">
      <div class="pane-top">
        <h2>外部盖章</h2>
        <span class="tpl-name">需要公司签章的外部合同 · .docx / .pdf · 落章前确认</span>
        <span class="spacer"></span>
      </div>
      <div class="pane-body ext-body">

        <div v-if="!ex.res && !ex.error" class="ext-up" :class="{ busy: ex.busy }"
             @dragover.prevent @drop.prevent="exPick({ target: { files: [$event.dataTransfer.files[0]], value: '' } })">
          <label class="ext-drop">
            <input type="file" accept=".docx,.pdf" @change="exPick">
            <div class="ic">{{ ex.busy ? "⏳" : "📄" }}</div>
            <h3>{{ ex.busy ? "正在识别…" : "选择需要盖章的合同" }}</h3>
            <p v-if="!ex.busy">.docx / .pdf · 可编辑文本（扫描件无法处理）</p>
          </label>
        </div>

        <div v-else-if="ex.error" class="ext-plain">
          <div class="ext-banner bad">✕ {{ ex.error }}</div>
          <button class="btn ghost" @click="exReset">重新上传</button>
        </div>

        <div v-else-if="ex.doneName" class="ext-plain">
          <div class="ext-banner ok">✓ 盖章完成</div>
          <div class="ext-fn">{{ ex.doneName }}</div>
          <div class="ext-actions">
            <a class="btn green" :href="ex.downloadUrl" :download="ex.doneName">下载文件</a>
            <button class="btn ghost" @click="exReset">继续下一份</button>
          </div>
        </div>

        <div v-else class="ext-review">
          <div class="ext-left">
            <div class="card"><div class="bd">
              <div class="ext-banner" :class="ex.res.verdict === 'ok' ? 'ok' : 'warn'">
                <span><b>{{ ex.res.verdict === 'ok' ? '已识别为我方合同' : '公司名未出现 · 已按辅助信号放行' }}</b><br>{{ (ex.res.signals || []).filter(s => s.hit).map(s => s.nm).join('、') }} 命中</span>
              </div>
              <div class="sig-list">
                <div v-for="s in ex.res.signals" :key="s.nm" class="sig" :class="s.hit ? 'hit' : 'miss'">
                  <span class="mk">{{ s.hit ? '✓' : '✗' }}</span><span class="nm">{{ s.nm }}</span><span class="dt">{{ s.dt }}</span>
                </div>
              </div>
            </div></div>
            <div class="card"><div class="bd">
              <div class="kv"><span class="k">公司角色</span><span class="v"><b class="who">{{ ex.res.role.role }}</b></span></div>
              <div class="kv"><span class="k">判定依据</span><span class="v">{{ ex.res.role.how }}</span></div>
              <div class="kv"><span class="k">定位方式</span><span class="v">{{ ex.res.anchor.how }}</span></div>
              <div class="kv"><span class="k">签章尺寸</span><span class="v">签名 1.6in · 公章 1.3in（与系统生成一致）</span></div>
            </div></div>
          </div>
          <div class="ext-right">
            <div v-if="ex.res.kind === 'pdf' && ex.previewUrl" class="ext-preview"
                 :class="{ clickable: ex.res.anchor.mode === 'manual' }" @click="exPt">
              <img :src="ex.previewUrl">
              <div v-if="ex.res.anchor.mode === 'auto'" class="hl-box"
                   :style="exHlStyle()">{{ ex.res.anchor.anchor && ex.res.anchor.anchor.line_y ? '自动定位 · 签署行 + 签名线' : '自动定位 · 签署行' }}</div>
              <div v-if="ex.manualXY" class="hl-box manual" :style="exManualStyle()">手动落点 · 可再点其他位置调整</div>
            </div>
            <div v-else-if="ex.res.kind === 'docx'" class="ext-docx"></div>
            <div class="ext-actions">
              <span class="tiny">{{ ex.res.anchor.mode === 'manual' ? (ex.res.kind === 'docx' ? '该 Word 未能自动定位签署区，暂不支持手动落点，请调整文件后重试' : '签署区未自动定位：在预览上点击落章位置后确认') : '' }}</span>
              <span class="spacer"></span>
              <button class="btn ghost" @click="exReset">重新上传</button>
              <button class="btn green" :disabled="ex.applyBusy || (ex.res.anchor.mode === 'manual' && (ex.res.kind === 'docx' || !ex.manualXY))"
                      @click="exConfirm">{{ ex.applyBusy ? '盖章中…' : '确认盖章并下载' }}</button>
            </div>
          </div>
        </div>

      </div>
    </section>

    <!-- ================= 录入核对栏 ================= -->
    <section class="pane" v-if="!isFullPage"
             @focusin="onPaneFocusin" @focusout="onPaneFocusout" @pointerdown="onPanePointerdown">
      <div class="pane-top">
        <h2>{{ isSettlement ? '收款结算单' : isInvoice ? '电子收据' : (cfg?.label || '华星智能合同') }}</h2>
        <span class="tpl-name" v-if="isInvoice">A 版 · 原單 1:1 電子化 · 全繁體</span>
        <span class="tpl-name" v-else-if="cfg">{{ templateName }}</span>
        <span class="spacer" v-if="!isSettlement && !isInvoice"></span>
        <button class="chip" v-if="ledgerMode" :class="{on: onlyIssue}" @click="onlyIssue = !onlyIssue">只看待补</button>
        <label class="seal-ck" v-if="!isSettlement && !isInvoice" title="勾选：合同带公司签字与公章">
          <input type="checkbox" v-model="sealOn"><span>电子签章</span></label>
      </div>
      <div class="overall" v-if="ledgerMode">
        <div class="overall-bar"><i :style="{width: overall.pct + '%'}"></i></div>
        <span>合同完成度 {{ overall.done }}/{{ overall.total }}</span>
      </div>
      <transition name="pfade" mode="out-in">
      <!-- ================ 電子收據：手填 → 紙面即時聯動 ================ -->
      <div class="pane-body inv-pane" v-if="isInvoice" key="invoice"
           @focusin="invFocusin" @focusout="invFocusout" @pointerdown="invPointerdown">

        <div class="inv-nobar">
          <div class="inv-no">
            <span class="inv-no-k">收據編號 No.</span>
            <b class="inv-no-v">{{ inv.no || (inv.reserving ? '生成中…' : '—') }}</b>
            <span class="inv-no-st" v-if="inv.revision > 0">已存檔 · 第 {{ inv.revision }} 版</span>
            <span class="inv-no-st wait" v-else-if="inv.no">自動生成</span>
          </div>
          <span class="spacer"></span>
          <span class="inv-no-hint">下載即自動存檔；改完再下載覆蓋同一編號</span>
        </div>
        <div class="inv-err" v-if="inv.error">⚠ {{ inv.error }}</div>
        <div class="inv-warn" v-if="inv.warn && !inv.error">✎ {{ inv.warn }}</div>

        <div class="sec">
          <div class="sec-head"><span class="dot"></span>收款資料<span class="sec-hint">除「備註」外均為必填 · 輸入即時映射到右側紙面，聚焦會高亮對應位置</span></div>
          <div class="sec-body inv-grid" @input="invEdited">
            <div class="inv-f" :class="{ miss: inv.tried && !inv.date }">
              <span class="inv-lab">日期 <i>Date</i></span>
              <input class="f-inp" id="inv-date" type="date" v-model="inv.date">
            </div>
            <div class="inv-f" :class="{ miss: inv.tried && !(Number(inv.amount) > 0) }">
              <div class="inv-lab-row">
                <span class="inv-lab">實收金額 <i>Amount</i></span>
                <span class="inv-cur" role="group" aria-label="幣種">
                  <button type="button" v-for="c in INV_CURRENCIES" :key="c.key"
                          :class="{ on: inv.currency === c.key }" :title="c.label"
                          :aria-pressed="inv.currency === c.key"
                          @click="inv.currency = c.key">{{ c.code }}</button>
                </span>
              </div>
              <input class="f-inp" id="inv-amount" type="number" step="0.01" inputmode="decimal"
                     v-model.number="inv.amount" placeholder="0.00">
            </div>
            <div class="inv-f span2" :class="{ miss: inv.tried && !inv.payer.trim() }">
              <span class="inv-lab">付款方 <i>Received from</i></span>
              <input class="f-inp" id="inv-payer" v-model.trim="inv.payer" placeholder="客戶名稱／公司全稱">
            </div>
            <div class="inv-f span2" :class="{ miss: inv.tried && !inv.purpose.trim() }">
              <span class="inv-lab">款項說明 <i>Description</i></span>
              <input class="f-inp" id="inv-purpose" v-model.trim="inv.purpose" placeholder="該款項係付：">
            </div>
            <div class="inv-f span2" :class="{ miss: inv.tried && !inv.methods.length && !inv.methodNote.trim() }">
              <span class="inv-lab">付款方式 <i>Method</i><b class="inv-opt">可多選</b></span>
              <div class="inv-methods">
                <label v-for="m in INV_METHODS" :key="m.key" class="inv-mck">
                  <input type="checkbox" :id="m.key === 'cash' ? 'inv-method' : null"
                         :value="m.key" v-model="inv.methods"><span>{{ m.label }}</span>
                </label>
                <input class="f-inp inv-mnote" id="inv-methodNote" v-model.trim="inv.methodNote"
                       placeholder="其他方式，如：轉數快 FPS">
              </div>
            </div>
            <div class="inv-f" :class="{ miss: inv.tried && !inv.payee.trim() }">
              <span class="inv-lab">收款人 <i>Received by</i></span>
              <input class="f-inp" id="inv-payee" v-model.trim="inv.payee" placeholder="預設陳煥明">
            </div>
            <div class="inv-f">
              <span class="inv-lab">備註 <i>Remarks</i><b class="inv-opt">選填</b></span>
              <input class="f-inp" id="inv-note" v-model.trim="inv.note" placeholder="選填，如：總價 230000RMB">
            </div>
            <div class="inv-f span2 inv-ck">
              <label class="seal-ck" title="取消勾選：紙面不顯示簽名與公司章">
                <input type="checkbox" id="inv-sealed" v-model="inv.sealed"><span>電子簽署及公司印章</span>
              </label>
            </div>
          </div>
        </div>

        <div class="inv-tip">
          香港無「稅務發票」制度，本單為<strong>正式收據 Official Receipt</strong>；
          公司名稱按<strong>註冊名稱</strong>印繁體（Cap. 622B 對交易文書的要求）。
        </div>
      </div>

      <!-- ================ 收款结算单：粘贴 → 解析 → 可改 → 生成 ================ -->
      <!-- ================ 收款结算单：账单式 v6 ================ -->
      <div class="pane-body st-pane" v-else-if="isSettlement" key="settlement">
        <div class="card st-src" v-if="st.biz !== '续期'" :class="{ closed: !stSrcOpen }">
          <div class="card-head st-src-head" @click="stSrcOpen = !stSrcOpen">
            <span class="dot"></span><h3>业务资料</h3>
            <span class="st-src-hint" v-if="!stSrcOpen">{{ st.text.trim() ? '已粘贴原文 · 点开查看/重新解析' : '粘贴客户原文，AI 解析填表' }}</span>
            <span class="st-src-btn" v-if="!stSrcOpen">展开录入<i>▾</i></span>
            <span class="st-src-caret" v-else>▾</span>
          </div>
          <div class="card-body" v-show="stSrcOpen">
            <div class="st-paste-wrap">
              <textarea class="paste" :class="{ dim: st.parsing }" v-model="st.text" spellcheck="false" :placeholder="stPlaceholder"></textarea>
              <div class="st-parse-mask" v-if="st.parsing">
                <span class="spin dark lg"></span>
                <b>AI 整理中 · {{ st.parseSec }}s</b>
                <i class="bar"></i>
              </div>
            </div>
            <div class="row-btns">
              <button class="btn" :disabled="st.parsing || !st.text.trim()" @click="stParse">
                <span v-if="st.parsing" class="spin dark"></span><span v-else v-html="icon('sparkles','st-ic sm')"></span>{{ st.parsing ? '解析中' : '解析' }}
              </button>
              <button class="btn ghost" @click="stReset">
                <span v-html="icon('eraser','st-ic sm')"></span>清空
              </button>
            </div>
            <div class="note-strip" v-if="st.notes.length">
              <div v-for="(n, i) in st.notes" :key="i">{{ n }}</div>
            </div>
          </div>
        </div>

        <div class="card st-head-card">
          <div class="card-head"><span class="dot" style="background:var(--gold)"></span><h3>抬头与汇率</h3></div>
          <div class="card-body st-head-compact">
            <div class="st-head-row">
              <span class="hl" title="业务类型：决定口岸/车辆信息与默认杂费"><span v-html="icon('tag','st-ic')" style="color:#8b5cf6"></span></span>
              <span class="st-biz-group" title="切换业务类型：金额清空，抬头保留">
                <button type="button" :class="{ on: st.biz === '两地牌' }" @click="stSetBiz('两地牌')">两地牌</button>
                <button type="button" :class="{ on: st.biz === '车辆' }" @click="stSetBiz('车辆')">车辆</button>
                <button type="button" :class="{ on: st.biz === '高才' }" @click="stSetBiz('高才')">高才移民</button>
                <button type="button" :class="{ on: st.biz === '续期' }" @click="stSetBiz('续期')">续期收费</button>
              </span>
            </div>
            <div class="st-head-row">
              <div class="st-chips" @change="stFollowTail">
                <span class="st-chip" v-for="(p, pi) in stPresets" :key="p"><input type="radio" :value="p" v-model="st.settle_type" :id="'st-t' + (pi + 1)"><label :for="'st-t' + (pi + 1)">{{ p }}</label></span>
                <span class="st-chip" v-if="st.settle_custom && st.settle_type === st.settle_custom" title="解析出的结算类型，按原文显示"><input type="radio" :value="st.settle_custom" v-model="st.settle_type" id="st-t0"><label for="st-t0">{{ st.settle_custom }}</label></span>
              </div>
            </div>
            <div class="st-head-row st-rate-row">
              <span class="hl" title="每天 9:30 锁定当日汇率，与百度同口径"><span v-html="icon('exchange','st-ic')" style="color:#d97706"></span></span>
              <span class="st-rate">1¥＝<b>{{ st.rate || '…' }}</b> HK$</span>
              <span class="st-rate-wrap" @focusout="stRateBlur" @keydown.esc="st.ratePicker = false">
                <button type="button" class="st-rate-day" :class="{ hist: st.rateBasis === 'history' || (st.rateBasis === 'fixed' && st.rateDay !== todayISO()) }"
                        :title="st.rateBasis === 'history' || (st.rateBasis === 'fixed' && st.rateDay !== todayISO()) ? '当前用 ' + st.rateDay + ' 的汇率，点击换日或改回今天' : '每天 9:30 锁定的当日汇率，点击可改用之前某天的汇率'"
                        @click="stToggleRatePicker">
                  {{ stRateLabel }}<i>▾</i>
                </button>
                <!-- 日历浮层挂在汇率行上（左缘对齐表单内容区）。@mousedown.prevent：点浮层内不挪焦点，
                     浮层不会被自己的 focusout 提前关掉（否则日期按钮的 click 会丢）。
                     不可用的格子/箭头不用原生 disabled：浏览器对禁用态按钮「吞掉事件、却照样挪焦点」，
                     点到灰日期日历会直接消失——改用 aria-disabled + 点击保护，事件照常冒泡、提示也还在 -->
                <div class="st-rate-pop" v-if="st.ratePicker" @mousedown.prevent>
                  <div class="st-cal-head">
                    <button type="button" class="st-cal-nav" :class="{ off: !stRateCanPrev }"
                            :aria-disabled="stRateCanPrev ? null : 'true'" title="上个月" @click="stRateCanPrev && stRateShift(-1)">‹</button>
                    <b>{{ stRateMonth }}</b>
                    <button type="button" class="st-cal-nav" :class="{ off: !stRateCanNext }"
                            :aria-disabled="stRateCanNext ? null : 'true'" title="下个月" @click="stRateCanNext && stRateShift(1)">›</button>
                  </div>
                  <div class="st-cal-week"><span v-for="w in ['一', '二', '三', '四', '五', '六', '日']" :key="w">{{ w }}</span></div>
                  <div class="st-cal-grid">
                    <template v-for="(d, i) in stRateGrid" :key="i">
                      <span v-if="!d"></span>
                      <button v-else type="button" class="st-cal-day"
                              :class="{ today: d.today, on: d.on, carry: d.carry, off: d.disabled }"
                              :aria-disabled="d.disabled ? 'true' : null" :title="d.tip"
                              @click="!d.disabled && stRatePick(d.day)">
                        <i>{{ d.num }}</i><em>{{ d.text }}</em>
                      </button>
                    </template>
                  </div>
                  <div class="st-rate-tip">数字＝当日 1¥ 兑 HK$；浅色＝休市日，沿用上一交易日汇率</div>
                </div>
              </span>
            </div>
            <div class="st-head-row">
              <span class="hl" title="微信群名"><span v-html="icon('wechat','st-ic')" style="color:#07c160"></span></span><input v-model.trim="st.group" style="flex:1" placeholder="微信群名">
            </div>
            <div class="st-head-row">
              <span class="hl" title="客户"><span v-html="icon('user','st-ic')" style="color:#3b82f6"></span></span><input v-model.trim="st.customer" style="flex:0.6" placeholder="客户">
              <span class="hl" title="日期"><span v-html="icon('calendar','st-ic')" style="color:#f59e0b"></span></span><input v-model.trim="st.date" style="flex:1" placeholder="日期">
              <template v-if="st.biz === '续期'">
                <span class="hl" title="续期类型"><span v-html="icon('anchor','st-ic')" style="color:#0e9aa7"></span></span><select v-model="st.renewType" style="flex:1.2" title="续期类型"><option>两地牌续期</option><option>港车维护</option></select>
              </template>
              <template v-else-if="st.biz === '两地牌'">
                <span class="hl" title="口岸"><span v-html="icon('anchor','st-ic')" style="color:#0e9aa7"></span></span><select v-model="st.port" style="flex:1.2" title="口岸"><option v-for="p in stPorts" :key="p" :value="p">{{ p }}</option></select>
              </template>
              <template v-else-if="st.biz === '车辆'">
                <span class="hl" title="车辆信息（车型或车架号）"><span v-html="icon('car','st-ic')" style="color:#0e9aa7"></span></span><input v-model.trim="st.vehicle" style="flex:1.6" placeholder="车型 / 车架号">
              </template>
            </div>
          </div>
        </div>

        <div class="card" v-if="st.biz !== '续期'">
          <div class="card-head"><span class="dot" style="background:var(--ink-2)"></span><h3>合同内款项</h3></div>
          <div class="card-body">
            <div class="st-ct">
              <span class="col-h">项目</span><span class="col-h">人民币</span><span class="col-h">港币</span>
              <template v-for="(r, i) in st.tRows" :key="'t' + i">
                <span class="row-label"><span class="sdot" style="background:var(--ink-2)"></span><input v-model.trim="r.label"></span>
                <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="r.cny" @input="stSync(r, 'cny')" placeholder="金额"></span>
                <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="r.hkd" @input="stSync(r, 'hkd')" placeholder="金额"></span>
              </template>
              <div class="st-sec-head"><span class="tag">已收</span><span class="sec-hint">之前收过的，纸面红減行展示，不计入今日需付</span></div>
              <template v-for="(r, i) in st.rRows" :key="'r' + i">
                <span class="row-label in"><span class="sdot" style="background:var(--green)"></span><input v-model.trim="r.label"></span>
                <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="r.cny" @input="stSync(r, 'cny')" placeholder="金额"></span>
                <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="r.hkd" @input="stSync(r, 'hkd')" placeholder="金额"></span>
              </template>
              <button class="add-row" @click="stAddRecv"><span v-html="icon('plus','st-ic sm')"></span>加一笔已收</button>
              <div class="st-sec-head"><span class="tag red">本次收款</span><span class="sec-hint">填的就是今天要收的，计入下方今日需付</span></div>
              <template v-for="(r, i) in st.uRows" :key="'u' + i">
                <span class="row-label out"><span class="sdot" style="background:var(--red)"></span><input v-model.trim="r.label"></span>
                <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="r.cny" @input="stSync(r, 'cny')" placeholder="金额"></span>
                <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="r.hkd" @input="stSync(r, 'hkd')" placeholder="金额"></span>
              </template>
              <!-- 下次需付：两地牌/车辆/高才（2026-12-04）；续期收费没有下次付款，且本卡对续期不显示。
                   行名＝款项名称，可改（2026-12-05）：纸面表格里照写，默认「下次需付款」 -->
              <template v-if="st.biz !== '续期'">
                <div class="st-sec-head"><span class="tag gray">下次需付</span><span class="sec-hint">下一期要收的，不计入今日需付</span></div>
                <span class="row-label next"><span class="sdot" style="background:var(--muted)"></span><input v-model.trim="st.nextPay.label" placeholder="下次需付款"></span>
                <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="st.nextPay.cny" @input="stSync(st.nextPay, 'cny')" placeholder="金额"></span>
                <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="st.nextPay.hkd" @input="stSync(st.nextPay, 'hkd')" placeholder="金额"></span>
              </template>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><span class="dot" :style="{ background: st.biz !== '续期' && st.fees.length && st.fees.every(f => f.gift) ? 'var(--green)' : '#4a6e8f' }"></span><h3>{{ st.biz === '续期' ? '续期费用' : '合同外杂费' }}</h3></div>
          <div class="card-body">
            <template v-if="st.biz === '续期'">
              <!-- 续期费用清单（2026-11-18）：固定项全展示、勾选制（勾=本单收取），单港币；
                   手动加一项同走勾选，可删行。全不勾时右栏不展示成品、提示勾选后出单；
                   2026-11-22：行尾加「赠」——勾=上单展示但不计入应收（同车辆业务）；
                   2026-11-27：加「已付」标记（客户已付过该项），与赠送严格互斥，二者都只展示不计 -->
              <div class="st-fee renew-head"><span></span><span class="col-h" style="text-align:left">续期项目</span><span class="col-h">港币</span><span class="col-h">人民币</span><span class="col-h">赠送</span><span class="col-h">已付</span><span></span></div>
              <div v-for="(f, i) in st.fees" :key="'rf' + i" class="st-fee renew" :class="{ off: !f.on, gifted: f.mark === 'gift', settled: f.mark === 'paid' }">
                <button type="button" class="st-renew-ck" :class="{ on: f.on }" title="勾选＝本单收取" @click="stRenewOn(f)"><i class="ck"><span v-html="icon('check','st-ic')"></span></i></button>
                <input class="name" v-model.trim="f.name" :placeholder="f.manual ? '自定义项目' : ''">
                <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="f.hkd" @input="stSync(f, 'hkd')" placeholder="金额"></span>
                <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="f.cny" @input="stSync(f, 'cny')" placeholder="折算"></span>
                <button type="button" class="st-gift st-status-badge" :class="{ on: f.mark === 'gift' }" :aria-pressed="f.mark === 'gift'" aria-label="赠送" title="赠送：公司承担，单据照显示，不计入应收" @click="stRenewGift(f)"><span class="st-status-ic"><span v-html="icon('gift','st-ic')"></span></span><span class="st-status-check"><span v-html="icon('check','st-ic')"></span></span></button>
                <button type="button" class="st-paidmark st-status-badge" :class="{ on: f.mark === 'paid' }" :aria-pressed="f.mark === 'paid'" aria-label="已付" title="已付：客户已付过该项目，单据照显示，不计入应收" @click="stRenewPaid(f)"><span class="st-status-ic"><span v-html="icon('circle-check','st-ic')"></span></span><span class="st-status-check"><span v-html="icon('check','st-ic')"></span></span></button>
                <button v-if="f.manual" class="st-row-x" title="删这一行" @click="st.fees.splice(i, 1)"><span v-html="icon('x','st-ic')"></span></button>
                <span v-else></span>
              </div>
              <button class="add-row" @click="stAddRenew"><span v-html="icon('plus','st-ic sm')"></span>手动加一项</button>
            </template>
            <template v-else>
            <div class="st-fee">
              <span class="col-h" style="text-align:left">杂费项目</span><span class="col-h">人民币</span><span class="col-h">港币</span><span></span><span></span>
            </div>
            <div v-for="(f, i) in st.fees" :key="'f' + i" class="st-fee" :class="{ gifted: f.gift }">
              <input class="name" list="fee-names" v-model.trim="f.name" placeholder="杂费名称">
              <span class="st-amt"><span class="pfx">¥</span><input type="number" v-model.number="f.cny" @input="stSync(f, 'cny')" placeholder="—"></span>
              <span class="st-amt"><span class="pfx">HK$</span><input type="number" v-model.number="f.hkd" @input="stSync(f, 'hkd')" placeholder="—"></span>
              <button class="st-gift" :class="{ on: f.gift }" title="赠送：单据照显示，不计入应收" @click="f.gift = !f.gift"><i class="ck"><span v-html="icon('check','st-ic')"></span></i><span class="tx">赠</span></button>
              <button class="st-row-x" title="删这一行" @click="st.fees.splice(i, 1)"><span v-html="icon('x','st-ic')"></span></button>
            </div>
            <datalist id="fee-names"><option v-for="n in stFeeNames" :key="n" :value="n"></option></datalist>
            <button class="add-row" @click="stAddFee"><span v-html="icon('plus','st-ic sm')"></span>加一项杂费</button>
            </template>

            <div class="st-ded-sec" v-if="st.deds.length">
              <div class="st-ded-head"><span class="sdot"></span>减免</div>
              <div v-for="(d, i) in st.deds" :key="'d' + i" class="st-fee">
                <input class="name" v-model.trim="d.name" placeholder="减免项目">
                <span class="st-amt st-amt-wide"><span class="pfx st-cur-pfx" title="点此切换币种：减免在对应币种的汇总里直接扣" @click="d.currency = d.currency === 'HKD' ? 'CNY' : 'HKD'">{{ d.currency === 'HKD' ? 'HK$' : '¥' }}</span><input type="number" v-model.number="d.amount" placeholder="金额"></span>
                <span></span>
                <button class="st-row-x" title="删这一行" @click="st.deds.splice(i, 1)"><span v-html="icon('x','st-ic')"></span></button>
              </div>
              <button class="add-row" @click="st.deds.push({ name: '', amount: null, currency: 'HKD' })"><span v-html="icon('plus','st-ic sm')"></span>加一项减免</button>
            </div>

            <div class="st-paid-sec">
              <div class="st-paid-head"><span class="sdot"></span>杂费实收<span class="note">只记总收，不逐项对应杂费</span></div>
              <template v-if="st.biz === '续期'">
                <!-- 续期实收双框（2026-11-18）：先填哪格哪格是方向，另一格自动折算并禁用；
                     清空方向格=两框重置解锁换方向。抵扣口径不变：填什么币种走什么口径直减 -->
                <div v-for="(p, i) in st.paid" :key="'rp' + i" class="st-fee paid">
                  <input class="name" v-model.trim="p.name" placeholder="收款方式">
                  <span class="st-amt"><span class="pfx">HK$</span><input type="number" :value="paidHkdOf(p)" :disabled="p.currency === 'CNY' && paidHasAmt(p)" @input="paidOnHkd(p, $event)" placeholder="金额"></span>
                  <span class="st-amt"><span class="pfx">¥</span><input type="number" :value="paidCnyOf(p)" :disabled="p.currency === 'HKD' && paidHasAmt(p)" @input="paidOnCny(p, $event)"></span>
                  <span></span>
                  <button class="st-row-x" title="删这一行" @click="st.paid.splice(i, 1)"><span v-html="icon('x','st-ic')"></span></button>
                </div>
              </template>
              <template v-else>
                <div v-for="(p, i) in st.paid" :key="'p' + i" class="st-fee paid">
                  <input class="name" v-model.trim="p.name" placeholder="收款方式">
                  <span class="st-amt st-amt-wide"><span class="pfx st-cur-pfx" title="点此切换币种：减免在对应币种的汇总里直接扣" @click="p.currency = p.currency === 'HKD' ? 'CNY' : 'HKD'">{{ p.currency === 'HKD' ? 'HK$' : '¥' }}</span><input type="number" v-model.number="p.amount" placeholder="金额"></span>
                  <span></span>
                  <button class="st-row-x" title="删这一行" @click="st.paid.splice(i, 1)"><span v-html="icon('x','st-ic')"></span></button>
                </div>
              </template>
              <button class="add-row" @click="stAddPaid"><span v-html="icon('plus','st-ic sm')"></span>加一笔实收</button>
            </div>
          </div>
        </div>
      </div>
      <!-- 合同录入栏：只属于合同业务页。规约见 docs/ui-pages.md——共享栏分支一律显式点名，禁裸 v-else（右栏曾因此错挂） -->
      <div class="pane-body" v-if="!isSettlement && !isInvoice" :key="paneKey">
        <div v-if="fxNotice" class="fx-warn"><span class="fx-warn-ic">⚠</span>{{ fxNotice }}</div>

        <!-- 智能录入：台账模式＝默认收起的金色细条，点开才是输入区；常规模式＝原卡片 -->
        <div v-if="ledgerMode" class="ai-bar" :class="{open: aiOpen}">
          <button v-if="!aiOpen" type="button" class="ai-toggle" @click="aiOpen = true">
            <span class="ai-toggle-star">✦</span>AI 快速导入<span class="ai-toggle-hint">粘贴客户原文，自动填表</span>
          </button>
          <template v-else>
            <div class="ai-row">
              <textarea class="nl" v-model="nlText" rows="2" :placeholder="nlPlaceholder()"></textarea>
              <button class="btn primary" :disabled="extracting || parsing" @click="runExtract">
                <span v-if="extracting || parsing" class="spin"></span>{{ extracting ? '提取中…' : parsing ? '解析付款中…' : 'AI 提取' }}
              </button>
              <button class="ai-collapse" title="收起" @click="aiOpen = false">▾</button>
            </div>
            <div class="pipeline" :class="{show: extracting || parsing || pipe.extract || pipe.pay}">
              <div class="stage" :class="pipe.extract">{{ {run:'提取字段中…',done:'✓ 字段提取',fail:'✗ 提取失败'}[pipe.extract] || '待提取' }}</div>
              <div class="stage" :class="pipe.pay">{{ {run:'解析付款中…',done:'✓ 付款解析',fail:'✗ 付款解析'}[pipe.pay] || '跳过' }}</div>
            </div>
          </template>
        </div>
        <div v-else class="sec">
          <div class="sec-head"><span class="dot"></span>智能录入<span class="sec-hint">粘贴客户沟通原文，AI 自动回填，金色字段需核对</span></div>
          <div class="sec-body">
            <textarea class="nl" v-model="nlText" rows="3" :placeholder="nlPlaceholder()"></textarea>
            <div class="extract-row">
              <button class="btn primary" :disabled="extracting || parsing" @click="runExtract">
                <span v-if="extracting || parsing" class="spin"></span>{{ extracting ? '提取中…' : parsing ? '解析付款中…' : 'AI 提取' }}
              </button>
              <div class="pipeline" :class="{show: extracting || parsing || pipe.extract || pipe.pay}">
                <div class="stage" :class="pipe.extract">{{ {run:'提取字段中…',done:'✓ 字段提取',fail:'✗ 提取失败'}[pipe.extract] || '待提取' }}</div>
                <div class="stage" :class="pipe.pay">{{ {run:'解析付款中…',done:'✓ 付款解析',fail:'✗ 付款解析'}[pipe.pay] || '跳过' }}</div>
              </div>
            </div>
          </div>
        </div>

        <!-- ================= 事实台账（ledger 布局 · 试点：高新现牌） ================= -->
        <template v-if="ledgerMode">
        <div class="ledger" :class="{'only-issue': onlyIssue}">
          <div class="ledger-sheet">

            <section class="led-sec" v-for="(s, si) in ledgerSections" :key="s.title" :class="'sec-' + (si + 1)">
              <div class="led-sec-head">
                <span class="led-no">{{ s.no }}</span>
                <div class="led-sec-title"><h3>{{ s.title }}</h3><div class="led-en" v-if="s.en">{{ s.en }}</div></div>
                <span class="led-count" :class="s.done === s.total ? 'ok' : 'warn'">
                  <span class="track"><i :style="{width: s.pct + '%'}"></i></span><b class="cnt">{{ s.done }}/{{ s.total }}</b>
                </span>
              </div>
              <div class="led-body">
                <div class="led-row" v-for="(r, ri) in s.rows" :key="ri"
                     :class="rowIssue(r) ? 'has-' + rowIssue(r) : ''">
                  <div class="led-row-label"><span class="led-ico" v-html="rowIcon(r.label)" :title="r.label"></span></div>
                  <div class="led-facts">
                    <span class="led-fact" v-for="f in r.facts" :key="f.key"
                          :class="fieldState(f)" :title="f.label">
                      <span class="lf-label">{{ shortLabel(f.label) }}<em v-if="f.required && !f.auto">*</em></span>
                      <span class="lf-auto" v-if="f.auto">{{ form[f.key] }}</span>
                      <select v-else-if="f.type === 'select'" :id="'f-' + f.key" class="lf-in lf-sel"
                              v-model="form[f.key]" @change="onFieldInput(f.key)">
                        <option value="" disabled>请选择</option>
                        <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                      </select>
                      <input v-else-if="f.type === 'date'" :id="'f-' + f.key" class="lf-in lf-date" type="date"
                             v-model="form[f.key]" @change="onFieldInput(f.key)"/>
                      <input v-else :id="'f-' + f.key" class="lf-in" v-model="form[f.key]"
                             :size="inpSize(form[f.key])"
                             :placeholder="fieldState(f) === 'miss' ? '必填 · 待填' : (f.hint || '待填')"
                             @input="onFieldInput(f.key)"/>
                      <button v-if="aiFilled[f.key] && !f.auto" class="lf-badge" title="AI 回填、尚未核对，点此确认"
                              @click="confirmAI(f.key)">AI·未核</button>
                    </span>
                  </div>
                  <i class="led-badge"></i>
                </div>
              </div>
            </section>

            <!-- 勾选式组（附赠与售后）：字段常驻，勾=写入合同，不勾=置灰；页面无显隐无搬家 -->
            <section class="led-sec sec-2" v-if="checkGroup" :key="'ck-section'">
              <div class="led-sec-head">
                <span class="led-no">+</span>
                <div class="led-sec-title"><h3>{{ shortLabel(checkGroup.title) }}</h3><div class="led-en" v-if="ckGroupEn">{{ ckGroupEn }}</div></div>
              </div>
              <div class="led-body">
                <div class="led-row" v-for="(r, ri) in ckRows" :key="r.label"
                     :class="ckRowIssue(r) ? 'has-' + ckRowIssue(r) : ''">
                  <div class="led-row-label"><span class="led-ico" v-html="rowIcon(r.label)" :title="r.label"></span></div>
                  <div class="led-facts">
                    <span class="led-fact ck-fact" v-for="g in ckRowFacts(r.facts)" :key="g.lead?.key || g.fields[0].key"
                          :class="ckFactClass(g)" :title="g.lead?.label">
                      <template v-for="f in g.fields" :key="f.key">
                        <label class="ck" v-if="f.check"><input type="checkbox" class="lf-ck" :id="binaryCheck(f) ? 'f-' + f.key : null" :checked="ckOn(f.key)" @change="ckToggle(f)"></label>
                        <span class="lf-label">{{ shortLabel(f.label) }}<em v-if="f.required && !f.auto">*</em></span>
                        <select v-if="f.type === 'select' && !binaryCheck(f)" :id="'f-' + f.key" class="lf-in lf-sel"
                                v-model="form[f.key]" :disabled="!ckOn(g.lead?.key)" @change="onFieldInput(f.key)">
                          <option v-for="o in ckOptions(f)" :key="o" :value="o">{{ o }}</option>
                        </select>
                        <template v-else-if="f.multiline">
                          <span class="ck-rows">
                            <span class="ck-row" v-for="(row, ri) in promiseRows" :key="ri">
                              <input class="lf-in ck-row-in" :value="row" placeholder="待填" :data-fkey="f.key"
                                     :disabled="!ckOn(g.lead?.key)" @input="onPromiseRow(ri, $event, f)"/>
                              <button type="button" class="ck-row-del" v-if="promiseRows.length > 1 && ckOn(g.lead?.key)"
                                      title="删除此行" @click="delPromiseRow(ri, f)">✕</button>
                            </span>
                            <button type="button" class="ck-row-add" v-if="ckOn(g.lead?.key)" @click="addPromiseRow(f)">＋ 加一行</button>
                          </span>
                        </template>
                        <input v-else-if="f.type !== 'select'" :id="'f-' + f.key" class="lf-in" v-model="form[f.key]"
                               :size="inpSize(form[f.key])" placeholder="待填"
                               :disabled="!ckOn(g.lead?.key)" @input="onFieldInput(f.key)"/>
                      </template>
                      <button v-if="g.lead && aiFilled[g.lead.key] && ckOn(g.lead.key)" class="lf-badge" title="AI 回填、尚未核对，点此确认"
                              @click="confirmAI(g.lead.key)">AI·未核</button>
                    </span>
                  </div>
                  <i class="led-badge"></i>
                </div>
              </div>
            </section>

            <section class="led-sec" :class="'sec-' + (ledgerSections.length + 1)">
              <div class="led-sec-head">
                <span class="led-no">{{ String(ledgerSections.length + 1).padStart(2, '0') }}</span>
                <div class="led-sec-title"><h3>价款与付款</h3><div class="led-en">Fees &amp; Payment</div></div>
                <span class="led-count" :class="payDone === payment.rows.length ? 'ok' : 'warn'">
                  <span class="track"><i :style="{width: (payment.rows.length ? Math.round(payDone / payment.rows.length * 100) : 0) + '%'}"></i></span><b class="cnt">{{ payDone }}/{{ payment.rows.length }}</b>
                </span>
              </div>

              <!-- 价款条：总费用 + 币种切换 -->
              <div class="led-price" v-if="feeMain">
                <div class="lp-main">
                  <span class="lf-label">{{ shortLabel(feeMain.label) }}<em>*</em></span>
                  <select v-if="!cfg.currency_locked" id="f-currency" class="lf-in lf-sel lp-cur" v-model="form.currency"
                          @change="onFieldInput('currency')" title="币种">
                    <option v-for="c in currencies" :key="c.value" :value="c.value">{{ c.label }}</option>
                  </select>
                  <span v-else class="lf-auto">{{ currencyLabel(form.currency) }}</span>
                  <input :id="'f-' + feeMain.key" class="lf-in lp-money" :class="{miss: !form[feeMain.key]}" type="number" min="0" step="1000"
                         v-model.number="form[feeMain.key]" placeholder="待填" @input="onFieldInput(feeMain.key)"/>
                </div>
                <div class="fee-cn lp-cn" v-if="form[feeMain.key] > 0">{{ currencyLabel(form.currency).split(' ')[0] }}{{ toCN(form[feeMain.key]) }}{{ fxAbout(form[feeMain.key]) }}</div>
              </div>

              <div class="led-body" v-if="feeRest.length">
                <div class="led-row" :class="rowIssue({ facts: feeRest }) ? 'has-' + rowIssue({ facts: feeRest }) : ''">
                  <div class="led-row-label"><span class="led-ico" v-html="rowIcon('其他费用')" title="其他费用"></span></div>
                  <div class="led-facts">
                    <span class="led-fact" v-for="f in feeRest" :key="f.key"
                          :class="fieldState({ key: f.key, required: f.required, auto: false })" :title="f.label">
                      <span class="lf-label">{{ shortLabel(f.label) }}<em v-if="f.required">*</em></span>
                      <select v-if="f.type === 'select'" :id="'f-' + f.key" class="lf-in lf-sel"
                              v-model="form[f.key]" @change="onFieldInput(f.key)">
                        <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                      </select>
                      <input v-else :id="'f-' + f.key" class="lf-in lp-money" type="number" min="0" step="1000"
                             v-model.number="form[f.key]" placeholder="待填" @input="onFieldInput(f.key)"/>
                      <button v-if="aiFilled[f.key]" class="lf-badge" title="AI 回填、尚未核对，点此确认"
                              @click="confirmAI(f.key)">AI·未核</button>
                    </span>
                  </div>
                  <i class="led-badge"></i>
                </div>
              </div>

              <div class="led-pay-hint">
                <span>{{ cfg.prose_money ? '首期款 + 余款 = 购买总价；时点按模板条款固定' : '付款顺序＝实际履约顺序，点某一期展开编辑' }}</span>
                <span class="spacer"></span>
                <button v-if="!cfg.prose_money" class="text-act edit-only" @click="addRow">＋ 加一期</button>
                <button class="text-act edit-only" @click="resetPayRows">恢复模板预设</button>
              </div>
              <div class="led-timeline">
                <div class="pay-card led-step" v-for="(it, idx) in payment.rows" :key="idx"
                     :class="{open: openPay === idx, 'step-issue': stepIssue(it)}" :data-n="idx + 1">
                  <div class="led-step-main" @click="togglePay(idx)">
                    <input class="led-step-name" v-model="it.label" maxlength="6" placeholder="款项名"
                           data-pfield="label" @focus="openPay = idx" @click.stop/>
                    <input class="led-step-amount" type="number" min="0" step="1000" v-model.number="it.amount"
                           placeholder="金额" data-pfield="amount" @input="onAmount(idx)" @focus="openPay = idx" @click.stop/>
                    <span class="led-step-cond" :title="condText(it)">{{ condText(it) }}</span>
                    <button v-if="!cfg.prose_money" class="led-step-x edit-only" title="删除这一期" @click.stop="delRow(idx)">✕</button>
                    <span class="led-chev">⌄</span>
                  </div>
                  <div class="led-step-detail">
                    <!-- 收车式散文条款：付款时点为模板固定句式，只读展示（金额合计须=总价） -->
                    <template v-if="cfg.prose_money">
                      <div class="lsd-row">
                        <label>付款时点（模板固定）</label>
                        <span class="lsd-fixed">{{ it.event || '按模板条款执行' }}</span>
                      </div>
                    </template>
                    <template v-else>
                    <div class="lsd-row">
                      <label>付款日期{{ it.lockDate ? '（锁定签约当日）' : '' }}</label>
                      <input v-if="it.lockDate" type="date" :value="form.sign_date" disabled/>
                      <input v-else type="date" v-model="it.date" data-pfield="date" @change="onHitDateChange"/>
                    </div>
                    <div class="lsd-row">
                      <label>付款事件条件</label>
                      <textarea v-model="it.event" :placeholder="eventPlaceholder(it, idx)" data-pfield="event" rows="2"></textarea>
                    </div>
                    </template>
                  </div>
                </div>
              </div>
              <div class="total-line" :class="payOk ? 'ok' : (total > 0 ? 'bad' : '')">
                <template v-if="total === 0">先在上方填写服务总{{ totalKey === 'total_price' ? '售价' : '费用' }}</template>
                <template v-else-if="payOk">✓ 分期合计 {{ currencyLabel(form.currency) }} {{ commas(paySum) }} ＝ 总{{ totalKey === 'total_price' ? '售价' : '费用' }} · 两讫（共 {{ payment.rows.length }} 期）</template>
                <template v-else>
                  <span>{{ payIssue.text }}</span>
                  <button v-if="payIssue.fixDiff > 0" class="text-act edit-only" @click="fixDiffToLast">差额 {{ commas(payIssue.fixDiff) }} 一键补进尾款</button>
                </template>
              </div>
              <div class="note-strip" v-if="payNotes.length || extractNotes.length">
                <div v-for="(n, i) in [...payNotes, ...extractNotes]" :key="i">{{ n }}</div>
              </div>
            </section>

            <div class="sign-bar led-sign">
              <span class="sb-label">签署日期</span>
              <input id="f-sign_date" class="f-inp date" type="date" v-model="form.sign_date" @change="onHitDateChange"/>
              <button class="chip edit-only" :class="{on: isToday}" @click="setSignToday">今日</button>
              <span class="sb-hint">合同顶部、签署块双方日期、"签约当日"各期均以此为准</span>
            </div>
          </div>
        </div>
        </template>

        <template v-else>
        <!-- 合同信息 -->
        <div class="sec" v-if="cfg">
          <div class="sec-head"><span class="dot"></span>合同信息
            <span class="sec-hint">币种 {{ currencyLabel(form.currency) }}</span>
          </div>
          <div class="sec-body">
            <template v-for="g in cfg.groups" :key="g.title">
              <div class="group-label">{{ g.title }}</div>
              <div class="fields">
                <div class="field" v-for="f in g.fields" :key="f.key" :class="fieldState(f)">
                  <label>{{ f.label }}<em v-if="f.required && !f.auto">*</em></label>
                  <input v-if="f.auto" :id="'f-' + f.key" class="f-inp" :value="f.auto" disabled/>
                  <select v-else-if="f.type==='select'" :id="'f-' + f.key" class="f-inp"
                          v-model="form[f.key]" @change="onFieldInput(f.key)">
                    <option value="" disabled>请选择</option>
                    <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                  </select>
                  <input v-else :id="'f-' + f.key" class="f-inp" v-model="form[f.key]"
                         :placeholder="fieldState(f)==='miss' ? '必填 · 待填' : (f.hint || '待填')"
                         @input="onFieldInput(f.key)"/>
                  <button v-if="aiFilled[f.key] && !f.auto" class="badge ai" title="AI 回填、尚未核对，点此确认"
                          @click="confirmAI(f.key)">AI · 未核</button>
                  <span v-else-if="fieldState(f)==='done' && f.required" class="badge ok">✓</span>
                </div>
              </div>
            </template>

            <!-- 签署日期条 -->
            <div class="sign-bar">
              <span class="sb-label">签署日期</span>
              <input id="f-sign_date" class="f-inp date" type="date" v-model="form.sign_date" @change="onHitDateChange"/>
              <button class="chip" :class="{on: isToday}" @click="setSignToday">今日</button>
              <span class="sb-hint">合同顶部、签署块双方日期、"签约当日"各期均以此为准</span>
            </div>
          </div>
        </div>

        <!-- 付款计划（总价与币种并入此处：编辑总价/切币种时与各期、合计校验同屏对照） -->
        <div class="sec" v-if="cfg">
          <div class="sec-head"><span class="dot"></span>价款与付款
            <span class="sec-hint">各期合计须＝{{ totalKey === 'total_price' ? '总售价' : '总费用' }}</span>
            <span class="spacer"></span>
            <button class="btn sm" @click="addRow">＋ 加一期</button>
            <button class="btn sm ghost" @click="resetPayRows">恢复模板预设</button>
          </div>
          <div class="sec-body">
            <div class="group-label">价款与币种</div>
            <div class="fields">
              <div class="field" v-if="!cfg.currency_locked">
                <label>币种<em>*</em></label>
                <select id="f-currency" class="f-inp" v-model="form.currency" @change="onFieldInput('currency')">
                  <option v-for="c in currencies" :key="c.value" :value="c.value">{{ c.label }}</option>
                </select>
                <button v-if="aiFilled.currency" class="badge ai" @click="confirmAI('currency')">AI · 未核</button>
              </div>
              <div class="field" v-else>
                <label>币种</label>
                <input class="f-inp" :value="currencyLabel(form.currency) + '（随模板固定）'" disabled/>
              </div>
              <div class="field" v-for="f in cfg.fee_fields" :key="f.key"
                   :class="fieldState({key: f.key, required: f.required, auto: false})">
                <label>{{ f.label }}<em v-if="f.required">*</em></label>
                <select v-if="f.type==='select'" :id="'f-' + f.key" class="f-inp"
                        v-model="form[f.key]" @change="onFieldInput(f.key)">
                  <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                </select>
                <input v-else :id="'f-' + f.key" class="f-inp" type="number" min="0" step="1000"
                       v-model.number="form[f.key]" placeholder="待填" @input="onFieldInput(f.key)"/>
                <button v-if="aiFilled[f.key]" class="badge ai" @click="confirmAI(f.key)">AI · 未核</button>
                <div class="fee-cn" v-if="form[f.key] > 0">{{ currencyLabel(form.currency).split(' ')[0] }}{{ toCN(form[f.key]) }}{{ fxAbout(form[f.key]) }}</div>
              </div>
            </div>

            <div class="pay-cards">
              <div class="pay-card" v-for="(it, idx) in payment.rows" :key="idx">
                <div class="pc-seq">
                  <b>第{{ SEQ_CN(idx + 1) }}期</b>
                  <input class="pc-name" v-model="it.label" maxlength="6" placeholder="款项名" data-pfield="label"/>
                  <button class="pc-del" @click="delRow(idx)">删除</button>
                </div>
                <div class="pc-grid">
                  <div class="pc-cell">
                    <label>金额 *</label>
                    <input type="number" min="1" step="1000" v-model.number="it.amount" @input="onAmount(idx)" data-pfield="amount"/>
                    <span class="pc-cn" v-if="it.amount > 0">{{ toCN(it.amount) }}</span>
                  </div>
                  <div class="pc-cell">
                    <label>付款日期{{ it.lockDate ? '（锁定签约当日）' : '' }}</label>
                    <input v-if="it.lockDate" type="date" :value="form.sign_date" disabled/>
                    <input v-else type="date" v-model="it.date" data-pfield="date" @change="onHitDateChange"/>
                  </div>
                </div>
                <div class="pc-cell wide pc-event">
                  <label>付款事件条件</label>
                  <textarea v-model="it.event" placeholder="如：过户完成后 3 日内" data-pfield="event" rows="2"></textarea>
                </div>
              </div>
            </div>
            <div class="total-line" :class="payOk ? 'ok' : (total > 0 ? 'bad' : '')">
              <template v-if="total === 0">请先在「价款与币种」填写总{{ totalKey === 'total_price' ? '售价' : '费用' }}</template>
              <template v-else-if="payOk">✓ 分期合计 {{ currencyLabel(form.currency) }} {{ commas(paySum) }} ＝ 总价 · 两讫（共 {{ payment.rows.length }} 期）</template>
              <template v-else>各期需：金额＞0、有日期或事件、合计＝总价 ｜ 当前 {{ commas(paySum) }} / 需 {{ commas(total) }}</template>
            </div>
            <div class="note-strip" v-if="payNotes.length || extractNotes.length">
              <div v-for="(n, i) in [...payNotes, ...extractNotes]" :key="i">{{ n }}</div>
            </div>
          </div>
        </div>
        </template>

      </div>
      </transition>
    </section>

    <!-- ================= 成品栏：结算单成品 / 合同实时预览 ================= -->
    <section class="pane preview-pane" v-if="!isFullPage" @pointerdown="onPreviewPanePointerdown">
      <div class="pv-head">
        <b>{{ isSettlement ? '结算单成品' : isInvoice ? '收據實時預覽' : '合同实时预览' }}</b>
        <span class="pv-sub" v-if="isInvoice">紙面全繁體 · 7:4 橫版 210 × 120 mm · 紙面右鍵可複製圖片</span>
        <span class="pv-sub" v-else-if="!isSettlement">与下载文件 1:1 同源</span>
        <span class="spacer"></span>
        <span v-if="!isSettlement && !isInvoice && pvState==='loading'" class="pv-status">渲染中…</span>
        <span v-else-if="!isSettlement && !isInvoice && pvState==='ready'" class="pv-status ok">✓ 已同步</span>
        <button v-if="!isSettlement && !isInvoice && pvIssues.length" class="chip ai" @click="pvIssuesOpen=!pvIssuesOpen">
          预览提示 {{ pvIssues.length }}
        </button>
        <button v-if="!isSettlement && !isInvoice" class="btn sm ghost" @click="downloadBlank">下载空模板</button>
        <button v-if="!isSettlement && !isInvoice" class="btn sm ghost" @click="renderPreview">重渲</button>
        <button v-if="isInvoice" class="btn sm ghost" @click="invNew" title="清空当前单，换一个新编号">新開一張</button>
      </div>
      <div class="pv-issues" v-if="!isSettlement && !isInvoice && pvIssuesOpen">
        <div v-for="(n, i) in pvIssues" :key="i">· {{ n }}</div>
      </div>
      <!-- 结算单成品：正式单 > 实时模板稿 > 占位 -->
      <div class="pv-scroll st-result" v-if="isSettlement">
        <template v-if="st.result">
          <div class="st-warn" v-if="st.result.warnings.length">
            <div v-for="(w, i) in st.result.warnings" :key="i">⚠ {{ w }}</div>
          </div>
          <img class="st-img" :key="st.result.t" :src="st.result.png_url + '?t=' + st.result.t" alt="结算单成品" />
          <div class="st-dl">
            <button class="btn gold" @click="saveAs(st.result.pdf_url + '?t=' + st.result.t, st.result.filename)">下载 PDF</button>
            <button class="btn ghost" @click="saveAs(st.result.png_url + '?t=' + st.result.t, st.result.filename.replace(/\.pdf$/, '.png'))">下载 PNG</button>
          </div>
          <div class="st-check" v-if="st.result.selfcheck && st.result.selfcheck.expr">自检：{{ st.result.selfcheck.expr }}</div>
        </template>
        <template v-else-if="st.preview">
          <img class="st-img st-draft" :src="st.preview.url + '?t=' + st.preview.t" alt="模板预览" />
        </template>
        <div class="pv-placeholder" v-else-if="st.biz === '续期' && !st.fees.some(f => f.on)">
          <div class="pv-ph-mark">續</div>
          <div>勾选续期项目后出单</div>
        </div>
        <div class="pv-placeholder" v-else>
          <div class="pv-ph-mark">結</div>
          <div>正在渲染模板预览…</div>
        </div>
      </div>
      <div class="pv-scroll inv-scroll" v-else-if="isInvoice" ref="invScroll" @pointerdown="invPreviewDown">
        <!-- 紙面右鍵＝複製圖片（PNG）：發客戶時不必先下載再附檔 -->
        <div class="inv-sheet" ref="invSheet" @contextmenu.prevent="invCopyImage"
             title="右鍵：複製圖片，可直接粘貼到微信／Word">
          <svg viewBox="0 0 900 514" xmlns="http://www.w3.org/2000/svg" class="inv-paper" role="img" aria-label="電子收據">
            <rect x="0" y="0" width="900" height="514" fill="#FFFFFF"/>

            <text class="iv-no" x="848" y="48" text-anchor="end" data-field="no">{{ inv.no || '—' }}</text>

            <text class="iv-co" x="450" y="106" text-anchor="middle" data-field="co">華星資源開發有限公司</text>
            <text class="iv-title" x="450" y="158" text-anchor="middle">收　據</text>

            <!-- 日期 -->
            <rect class="iv-hit" data-field="date" x="140" y="182" width="405" height="34"/>
            <text class="iv-lab" x="150" y="202">日期：</text>
            <line class="iv-ln" x1="215" y1="208" x2="300" y2="208"/>
            <text class="iv-val" x="257" y="202" text-anchor="middle">{{ invDate.y }}</text>
            <text class="iv-lab" x="310" y="202">年</text>
            <line class="iv-ln" x1="340" y1="208" x2="410" y2="208"/>
            <text class="iv-val" x="375" y="202" text-anchor="middle">{{ invDate.m }}</text>
            <text class="iv-lab" x="420" y="202">月</text>
            <line class="iv-ln" x1="450" y1="208" x2="520" y2="208"/>
            <text class="iv-val" x="485" y="202" text-anchor="middle">{{ invDate.d }}</text>
            <text class="iv-lab" x="530" y="202">日</text>

            <rect class="iv-bx" x="58" y="224" width="784" height="196" rx="2"/>

            <!-- 今收到 -->
            <rect class="iv-hit" data-field="payer" x="176" y="232" width="336" height="34"/>
            <text class="iv-lab" x="76" y="254">今收到</text>
            <line class="iv-ln" x1="178" y1="260" x2="508" y2="260"/>
            <text class="iv-val" x="343" y="254" text-anchor="middle">{{ inv.payer }}</text>
            <text class="iv-lab" x="520" y="254">交來金額：</text>
            <rect class="iv-hit" data-field="amount" x="634" y="232" width="136" height="34"/>
            <line class="iv-ln" x1="636" y1="260" x2="766" y2="260"/>
            <text class="iv-val" x="701" y="254" text-anchor="middle">{{ invAmountText ? invCur.sign + invAmountText : '' }}</text>
            <text class="iv-lab sm" x="772" y="254">（小寫）</text>

            <!-- 大寫 -->
            <text class="iv-lab" x="76" y="292">金額（大寫）：</text>
            <rect class="iv-hit" data-field="amount" x="260" y="272" width="460" height="34"/>
            <line class="iv-ln" x1="262" y1="298" x2="718" y2="298"/>
            <text class="iv-val" x="490" y="292" text-anchor="middle">{{ invCNText }}</text>
            <text class="iv-lab" x="820" y="292" text-anchor="end">{{ invCur.cn }}</text>

            <!-- 款項說明 -->
            <text class="iv-lab" x="76" y="330">該款項係付：</text>
            <rect class="iv-hit" data-field="purpose" x="228" y="310" width="596" height="34"/>
            <line class="iv-ln" x1="230" y1="336" x2="820" y2="336"/>
            <text class="iv-val" x="525" y="330" text-anchor="middle">{{ inv.purpose }}</text>

            <!-- 付款方式 -->
            <g>
              <rect class="iv-hit" data-field="method" x="190" y="348" width="470" height="30"/>
              <text class="iv-lab" x="76" y="368">付款方式：</text>
              <rect x="198" y="355" width="14" height="14" fill="none" stroke="#2B3A4A" stroke-width="1.3"/>
              <g :opacity="invMethodOn('cash') ? 1 : 0">
                <path d="M200 362 l4 4 l7 -9" fill="none" stroke="#2B3A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
              <text class="iv-lab sm2" x="220" y="368">現金</text>

              <rect x="298" y="355" width="14" height="14" fill="none" stroke="#2B3A4A" stroke-width="1.3"/>
              <g :opacity="invMethodOn('cheque') ? 1 : 0">
                <path d="M300 362 l4 4 l7 -9" fill="none" stroke="#2B3A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
              <text class="iv-lab sm2" x="320" y="368">支票</text>

              <rect x="398" y="355" width="14" height="14" fill="none" stroke="#2B3A4A" stroke-width="1.3"/>
              <g :opacity="invMethodOn('bank') ? 1 : 0">
                <path d="M400 362 l4 4 l7 -9" fill="none" stroke="#2B3A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
              <text class="iv-lab sm2" x="420" y="368">銀行轉賬</text>

              <rect x="548" y="355" width="14" height="14" fill="none" stroke="#2B3A4A" stroke-width="1.3"/>
              <g :opacity="invMethodOn('wechat') ? 1 : 0">
                <path d="M550 362 l4 4 l7 -9" fill="none" stroke="#2B3A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
              <text class="iv-lab sm2" x="570" y="368">微信轉賬</text>

              <!-- 右側空線：承接多選框放不下的方式（如 轉數快 FPS），與左欄輸入框同源 -->
              <rect class="iv-hit" data-field="methodNote" x="684" y="348" width="140" height="30"/>
              <line class="iv-ln" x1="690" y1="374" x2="820" y2="374"/>
              <text class="iv-val sm2" x="755" y="368" text-anchor="middle">{{ inv.methodNote }}</text>
            </g>

            <!-- 備註 -->
            <text class="iv-lab" x="76" y="406">備　注：</text>
            <rect class="iv-hit" data-field="note" x="176" y="382" width="648" height="34"/>
            <line class="iv-ln" x1="178" y1="412" x2="820" y2="412"/>
            <text class="iv-val" x="499" y="406" text-anchor="middle">{{ inv.note }}</text>

            <line class="iv-ln" x1="76" y1="428" x2="820" y2="428"/>
            <line class="iv-ln" x1="76" y1="446" x2="820" y2="446"/>

            <!-- 收款人 + 印信 -->
            <text class="iv-lab" x="110" y="486">收款人：</text>
            <rect class="iv-hit" data-field="payee" x="190" y="464" width="156" height="34"/>
            <line class="iv-ln" x1="192" y1="492" x2="342" y2="492"/>
            <text class="iv-val" x="267" y="486" text-anchor="middle">{{ inv.payee }}</text>
            <text class="iv-lab sm3" x="358" y="486">（簽字蓋章）</text>

            <image v-if="inv.sealed && invSign" :href="invSign" x="496" y="430" width="112" height="74" opacity="0.92"/>
            <image v-if="inv.sealed && invSeal" :href="invSeal" x="644" y="418" width="88" height="88" opacity="0.9" transform="rotate(-6 688 462)"/>
          </svg>
        </div>
      </div>
      <div class="gen-bar" v-if="isInvoice">
        <span class="gb-pill" :class="(inv.error || inv.warn) ? 'bad' : 'ok'">
          {{ inv.exporting ? '生成中' : inv.error ? '存檔異常' : inv.warn ? '待補資料' : '就緒' }}
        </span>
        <span class="gb-list">編號 {{ inv.no || '—' }}</span>
        <span class="spacer"></span>
        <button class="btn ghost" :disabled="inv.exporting" @click="invCopyImage"
                title="複製為 PNG 圖片，可直接粘貼到微信／Word（紙面上右鍵亦可）">
          <span v-html="icon('copy','gb-ic')"></span>複製圖片
        </button>
        <button class="btn accent" :disabled="inv.exporting || !inv.no" @click="invDownload">
          <span v-if="inv.exporting" class="spin light"></span>{{ inv.exporting ? '生成中…' : '下載收據' }}
        </button>
      </div>
      <!-- 合同预览+底栏：只属于合同业务页（曾误挂发票底栏的 v-else，致结算单页把合同预览渲染进成品栏） -->
      <template v-if="!isSettlement && !isInvoice">
      <div class="pv-scroll" ref="pvScroll">
        <div class="pv-sheet" ref="sheetEl"></div>
        <div class="pv-placeholder" v-if="pvState==='idle'">
          <div class="pv-ph-mark">契</div>
          <div>填写左侧信息，合同将在这里实时成形</div>
        </div>
        <div class="pv-placeholder loading" v-else-if="pvState==='loading' && !pvHasContent">
          <span class="spin dark"></span>
          <div>正在渲染合同…</div>
        </div>
        <div class="pv-placeholder bad" v-else-if="pvState==='error'">
          ⚠ {{ pvError }}
        </div>
      </div>
      <div class="gen-bar">
        <button class="gb-pill" :class="missingTotal ? 'bad' : 'ok'" @click="jumpMissing">
          {{ missingTotal ? '还差 ' + missingTotal + ' 项' : '全部就绪' }}
        </button>
        <span class="gb-list" v-if="missing.length">{{ missing.slice(0,4).map(m => m.label).join('、') }}{{ missing.length > 4 ? ' 等' : '' }}</span>
        <span class="gb-list" v-else-if="!payOk && payIssue">{{ payIssue.short }}</span>
        <span class="spacer"></span>
        <span v-if="generating" class="gb-timer">生成中 {{ elapsed.gen }}s</span>
        <button v-if="result && result.ok" class="btn gold" @click="download()">✓ 下载 Word</button>
        <button v-if="result && result.ok" class="btn ghost" :disabled="pdfBusy" @click="downloadPdfNow()">
          <span v-if="pdfBusy" class="spin"></span>{{ pdfBusy ? '生成中…' : '下载 PDF' }}</button>
        <!-- 同步给管理员（2026-11-28）：线下打印签署的单无需同步 -->
        <button v-if="result && result.ok && !result._synced" class="btn gold" :disabled="ctSyncing"
                @click="gbAskSync()" title="同步后进入小程序管理员端，可转发客户在线签署；线下打印签署无需同步">
          <span v-if="ctSyncing" class="spin light"></span>同步给管理员 ↗</button>
        <button v-else-if="result && result.ok && result._synced" class="btn synced" disabled
                :title="result._syncedAt ? '同步于 ' + result._syncedAt : ''">✓ 已同步给管理员</button>
        <!-- 必填齐了就可点；付款没对齐不禁用——点了弹窗说明，不实际生成 -->
        <button v-else class="btn accent" :disabled="missing.length > 0 || generating || extracting || parsing" @click="tryGenerate">
          <span v-if="generating" class="spin light"></span>{{ generating ? '生成中…' : '生成合同 →' }}
        </button>
      </div>
      </template>
      <!-- 结算单底栏：实时合计 + 生成 -->
      <div class="gen-bar" v-if="isSettlement">
        <span class="spacer"></span>
        <span class="gb-list">{{ stTotals }}</span>
        <button class="btn accent" :disabled="st.generating" @click="stGenerate">
          <span v-if="st.generating" class="spin light"></span>{{ st.generating ? '生成中…' : '生成结算单 →' }}
        </button>
      </div>
    </section>

    <!-- ================= 历史抽屉 ================= -->
    <div class="drawer-mask" v-if="historyOpen" @click.self="historyOpen=false">
      <div class="drawer">
        <div class="drawer-head">生成历史
          <span class="drawer-sub">（最近 50 条）</span>
          <span class="spacer"></span>
          <button class="btn ghost sm" @click="historyOpen=false">关闭</button>
        </div>
        <div class="drawer-body">
          <table class="drawer-list" v-if="historyItems.length">
            <thead><tr><th>编号</th><th>类型</th><th>客户</th><th>时间</th><th>状态</th><th></th></tr></thead>
            <tbody>
              <tr v-for="h in historyItems" :key="h.no">
                <td class="mono">{{ h.no }}</td>
                <td>{{ h.type }}</td>
                <td>{{ h.client || '—' }}</td>
                <td class="dim">{{ h.created_at }}</td>
                <td><span class="tag" :class="h.status === 'ok' ? 'ok' : 'bad'">{{ h.status === 'ok' ? '通过' : '失败' }}</span></td>
                <td><template v-if="h.status==='ok'"><button class="btn sm" @click="viewHistoryResult(h)">Word</button> <button class="btn sm ghost" :disabled="pdfBusy" @click="viewHistoryPdf(h)">{{ pdfBusy ? '…' : 'PDF' }}</button></template></td>
              </tr>
            </tbody>
          </table>
          <div v-else class="drawer-empty">暂无生成记录</div>
        </div>
      </div>
    </div>

    <!-- ================= 解析提示弹窗 ================= -->
    <div class="modal-mask" v-if="notesModal" @click.self="notesModal = false">
      <div class="modal-card">
        <div class="modal-head"><h3>解析完成 · {{ warnNotes.length + payNotes.length }} 条提示</h3></div>
        <div class="modal-body">
          <div v-for="(n, i) in [...warnNotes, ...payNotes]" :key="i" class="note">{{ n }}</div>
        </div>
        <div class="modal-foot"><button class="btn primary" @click="notesModal = false">知道了，去核对</button></div>
      </div>
    </div>

    <!-- ================= 生成结果弹窗 ================= -->
    <div class="modal-mask" v-if="resultModal && result" @click.self="resultModal = false">
      <div class="modal-card wide">
        <div class="modal-head">
          <h3>合同 {{ result.no }}</h3>
          <span class="tag" :class="!result.ok ? 'bad' : 'ok'">
            {{ !result.ok ? '核对未通过' : '核对通过' }}</span>
        </div>
        <div class="modal-body">
          <div v-for="(e, i) in result.errors || []" :key="'e'+i" class="note error">⚠ {{ e }}</div>
          <div v-if="result.ok" class="note good">全部规则与指纹核对通过</div>
        </div>
        <div class="modal-foot">
          <button v-if="result.ok" class="btn primary" @click="download">下载合同 (.docx)</button>
          <button v-if="result.ok" class="btn ghost" :disabled="pdfBusy" @click="downloadPdfNow">{{ pdfBusy ? '生成中…' : '下载合同 (.pdf)' }}</button>
          <button class="btn ghost" @click="resultModal = false">关闭</button>
        </div>
      </div>
    </div>

    <!-- ================= 汇率锁价失败提示（每天 9:30 锁价失败，当天首次进结算页弹） ================= -->
    <div class="modal-mask" v-if="st.rateFailWarn" @click.self="st.rateFailWarn = false">
      <div class="modal-card">
        <div class="modal-head"><h3>今天的汇率还没锁定</h3></div>
        <div class="modal-body">
          <div class="note">⚠ 9:30 起拉取失败，{{ st.rateBasis === 'fixed' ? '当前用 ' + st.rateDay + ' 的锁定价' : '当前用实时汇率' }}，出单不受影响</div>
        </div>
        <div class="modal-foot">
          <button class="btn primary" :disabled="st.rateRetrying" @click="stRateRetry">{{ st.rateRetrying ? '重试中…' : '重试' }}</button>
          <button class="btn ghost" @click="st.rateFailWarn = false">知道了</button>
        </div>
      </div>
    </div>

    <!-- ================= 生成校验弹窗（点了生成但没过校验） ================= -->
    <div class="modal-mask" v-if="genBlock" @click.self="genBlock = null">
      <div class="modal-card">
        <div class="modal-head"><h3>还差这些，补齐就能生成</h3></div>
        <div class="modal-body">
          <div v-for="(p, i) in genBlock" :key="i" class="note error">⚠ {{ p }}</div>
        </div>
        <div class="modal-foot">
          <button v-if="payIssue && payIssue.fixDiff > 0" class="btn primary" @click="fixDiffToLast(); genBlock = null">差额一键补进尾款</button>
          <button class="btn ghost" @click="genBlock = null">知道了，去补齐</button>
        </div>
      </div>
    </div>

    <!-- ================= 签署人手写签名大图 ================= -->
    <div class="modal-mask ct-sigmask" v-if="ctSig" @click.self="ctCloseSig()">
      <div class="modal-card ct-sigcard">
        <div class="modal-head">
          <h3>{{ ctSig.title }}</h3>
          <span class="ct-sigsub">小程序签署画布原图 · 透明 PNG</span>
          <span class="spacer"></span>
          <button class="ct-x" @click="ctCloseSig()" v-html="icon('x', 'ct-ic')" aria-label="关闭"></button>
        </div>
        <div class="ct-sigpaper">
          <img v-if="!ctSig.err" :src="ctSigUrl(ctSig.no, ctSig.v)" alt="签署人手写签名" @error="ctSig.err = true">
          <div class="ct-sigpaper-fail" v-else>
            <span v-html="icon('image', 'ct-ic lg')"></span>签名图暂不可用
          </div>
          <span class="ct-papermark">華星</span>
        </div>
        <div class="ct-sigmeta">
          <div class="cell"><div class="k">合同编号</div><div class="v mono">{{ ctSig.no }}</div></div>
          <div class="cell"><div class="k">签署时间</div><div class="v">{{ ctSig.at }}</div></div>
          <div class="cell"><div class="k">签署人</div>
            <div class="v ct-sigwho">
              <img v-if="ctSig.avatar && !ctSig.avErr" class="ct-avatar" :src="ctSig.avatar"
                   alt="" @error="ctSig.avErr = true">
              <span v-else class="ct-avatar ph">{{ ctSig.initial }}</span>{{ ctSig.name }}
            </div>
          </div>
          <div class="cell"><div class="k">手机号</div><div class="v mono">{{ ctSig.phone }}</div></div>
        </div>
        <div class="modal-foot ct-sigfoot">
          <span class="ct-sighint">签名图用于核对签署真实性；撤销后旧签名图会自动留档备份。</span>
          <button class="btn ghost sm ct-danger" @click="ctAskResetByNo(ctSig.no); ctCloseSig()">撤销签署</button>
          <button class="btn ghost sm" @click="saveAs(ctSigUrl(ctSig.no, ctSig.v), ctSig.no + '-签名.png')">下载签名图</button>
          <button class="btn primary sm" @click="ctCloseSig()">关闭</button>
        </div>
      </div>
    </div>

    <!-- ================= 撤销签署二次确认（签错 / 重签） ================= -->
    <!-- 同步给管理员确认（生成成功区 / 线下合同卡片共用，2026-11-28） -->
    <div class="modal-mask" v-if="ctSyncTarget" @click.self="ctCancelSync()">
      <div class="modal-card ct-resetcard">
        <div class="modal-head"><h3>同步给管理员？</h3></div>
        <div class="modal-body">
          <div class="note">合同 <b>{{ ctSyncTarget.no }}</b><template v-if="ctSyncTarget.client"> · {{ ctSyncTarget.client }}</template></div>
          <ul class="ct-reset-list">
            <li>同步后进入小程序管理员端，管理员可查询、下载并转发给客户<b>在线签署</b></li>
            <li>线下打印签署的合同<b>无需同步</b>；未同步合同在小程序按「不存在」处理</li>
            <li>同步幂等：重复点击不报错，以首次同步时间为准</li>
          </ul>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" @click="ctCancelSync()" :disabled="ctSyncing">取消</button>
          <button class="btn gold" @click="ctConfirmSync()" :disabled="ctSyncing">
            <span v-if="ctSyncing" class="spin light"></span>{{ ctSyncing ? '同步中…' : '确认同步' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 办理资料审核 / 员工代录抽屉（2026-11-28）：逐项通过/退回，退回必填原因 -->
    <div class="dw-mask" v-if="dw.show" @click.self="dwClose()">
      <aside class="dw-panel">
        <div class="dw-head">
          <div class="dw-title">
            <b>办理资料<template v-if="dw.client"> · {{ dw.client }}</template></b>
            <span class="ct-tag" :class="dwDoc.c" v-if="dw.configured">{{ dwDoc.t }}</span>
            <span class="spacer"></span>
            <button class="btn sm ghost" @click="dwClose()">关闭</button>
          </div>
          <div class="dw-sub">NO.{{ dw.no }}<template v-if="dw.biz"> · {{ dw.biz }}</template>
            <template v-if="dw.docSubmittedAt"> · 提交于 {{ dw.docSubmittedAt }}</template>
            <template v-if="dw.record"> · <b>员工代录</b>：现场客户无需操作，由经办同事登记</template></div>
        </div>
        <div class="dw-body">
          <div class="ct-err" v-if="dw.error">⚠ {{ dw.error }}</div>
          <div class="ct-loading" v-else-if="dw.loading"><span class="spin dark"></span> 查询中…</div>
          <template v-else-if="!dw.configured">
            <div class="dw-note info">该业务类型暂未配置资料清单（如收车，待公司提供后开放）</div>
          </template>
          <template v-else>
            <div class="dw-note ok" v-if="dw.docStatus === 'done'">资料已齐全 · 全部必填资料核验通过</div>
            <div class="dw-note warn" v-else-if="dw.docStatus === 'correction'">有资料被退回 · 已通知客户重传，重新上传后回到待核验</div>
            <div class="dw-note info" v-else-if="dw.docStatus === 'reviewing'">客户已提交，逐项核验；必填项全部通过即视为资料齐全</div>
            <div class="dw-note info" v-else>客户尚未提交资料</div>
            <div class="dw-note info" v-for="(n, ni) in dw.notes" :key="'n' + ni">{{ n }}</div>

            <div class="dw-group" v-for="g in dwGroups" :key="g.role">
              <div class="dw-gtitle">{{ g.title }}</div>
              <div class="dw-item" v-for="it in g.items" :key="it.id">
                <div class="dw-item-top">
                  <div class="dw-main">
                    <div class="dw-name">{{ it.name }}
                      <span class="ct-tag wait" v-if="it.conditional"
                            title="按需资料：不计入资料齐全判定，可后补">按需<template v-if="it.condition_note"> · {{ it.condition_note }}</template></span>
                    </div>
                    <div class="dw-req" v-if="it.requirement">{{ it.requirement }}</div>
                    <div class="dw-guide" v-if="it.guide">💡 {{ it.guide }}</div>
                  </div>
                  <span class="ct-tag" :class="dwStCls(it)">{{ dwStText(it) }}</span>
                </div>

                <div class="dw-info" v-if="it.kind === 'info'">
                  <input class="f-inp" v-model="it._edit" :disabled="it.status === 'approved'"
                         placeholder="填写内容" @keyup.enter="dwSaveInfo(it)">
                  <button class="btn sm" :disabled="dw.busy || it.status === 'approved' || !(it._edit || '').trim()"
                          @click="dwSaveInfo(it)">保存</button>
                </div>

                <!-- 圖級退回（2026-12-03）：逐張縮略圖，點選後可標記哪張需重拍；
                     已核驗（綠）與已標記的圖不可選，避免誤操作 -->
                <div class="dw-thumbs" v-if="it.kind !== 'info' && (it.files || []).length">
                  <div class="dw-ph" v-for="(f, fi) in it.files" :key="fi"
                       :class="{ sel: dwSel(it, fi), marked: dwMarked(it, fi), locked: it.status === 'approved' }"
                       :title="dwMarked(it, fi) ? '需重拍：' + (it.file_marks[fi].reason || '') : '第 ' + (fi + 1) + ' 張（點擊選中，可標記需重拍；點圖放大請按住 Ctrl 默認新窗口）'"
                       @click="dwPickPhoto(it, fi)">
                    <img :src="dwFileUrl(it, fi)" loading="lazy" alt="">
                    <span class="dw-ph-idx">{{ fi + 1 }}</span>
                    <span class="dw-ph-flag" v-if="dwMarked(it, fi)">需重拍</span>
                  </div>
                </div>
                <div class="dw-ph-empty" v-else-if="it.kind !== 'info'">
                  <span class="dw-thumb-empty">无图</span>
                </div>
                <template v-for="(mk, mi) in (it.file_marks || [])" :key="'m' + mi">
                  <div class="dw-ph-reason" v-if="mk && mk.status === 'rejected'">
                    第 {{ mi + 1 }} 張需重拍：{{ mk.reason }}
                  </div>
                </template>
                <div class="dw-reason" v-if="it.status === 'rejected' && it.reject_reason && !(it.file_marks || []).some(m => m && m.status === 'rejected')">
                  退回原因：{{ it.reject_reason }}
                </div>

                <div class="dw-rj" v-if="dw.rjId === it.id">
                  <div class="dw-rj-head">退回「{{ dwMarkTargetName(it) }}」，客戶端將生成替換待辦：</div>
                  <div class="dw-rj-chips">
                    <button class="dw-chip" v-for="tpl in DW_RJ_TPLS" :key="tpl"
                            :class="{ on: dw.rjText === tpl }" @click="dw.rjText = tpl">{{ tpl }}</button>
                  </div>
                  <input class="f-inp" v-model="dw.rjText" placeholder="或自行輸入退回原因（客戶端原文展示）"
                         @keyup.enter="dwMarkConfirm(it)">
                  <button class="btn sm accent" :disabled="dw.busy || !dw.rjText.trim()" @click="dwMarkConfirm(it)">確認退回此張</button>
                </div>
                <div class="dw-acts">
                  <button class="btn sm ok" v-if="it.status === 'pending' || it.status === 'rejected'"
                          :disabled="dw.busy" @click="dwReview(it, 'approve')"
                          :title="it.status === 'rejected' ? '整項通過：清全部標記並核驗' : ''">通過</button>
                  <button class="btn sm ghost" v-if="dw.selItem === it.id && dw.selIdx >= 0 && it.status !== 'approved'"
                          :disabled="dw.busy" @click="dwMarkStart(it)">✂ 標記此張需重拍</button>
                  <button class="btn sm gold" v-if="dw.record && it.kind !== 'info' && it.status !== 'approved'"
                          :disabled="dw.busy" @click="dwPickUpload(it)">代录上传</button>
                </div>
              </div>
            </div>
          </template>
        </div>
      </aside>
    </div>
    <input type="file" ref="dwFileInput" accept="image/*" style="display:none" @change="dwOnFile">

    <div class="modal-mask" v-if="ctResetTarget" @click.self="ctCancelReset()">
      <div class="modal-card ct-resetcard">
        <div class="modal-head"><h3>撤销签署？</h3></div>
        <div class="modal-body">
          <div class="note">
            合同 <b>{{ ctResetTarget.no }}</b> · {{ ctResetTarget.client || '—' }}
          </div>
          <ul class="ct-reset-list">
            <li>清除「已签」标记与签署时间，解绑签署人微信账号</li>
            <li>这份合同的全部办理资料清空，照片直接删除、不可恢复</li>
            <li>合同回到待签署，需在小程序重新转发给客户（有效期重新计算）</li>
            <li>已签 Word 与签名图自动留档备份，原合同与编号不变</li>
          </ul>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" @click="ctCancelReset()" :disabled="ctResetting">取消</button>
          <button class="btn accent" @click="ctConfirmReset()" :disabled="ctResetting">
            <span v-if="ctResetting" class="spin light"></span>{{ ctResetting ? '撤销中…' : '确认撤销' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 剪貼板不可用時的圖片預覽：圖上右鍵「複製圖片」即可 -->
    <div class="img-modal" v-if="inv.copyUrl" @click.self="invCloseCopy">
      <div class="img-modal-box">
        <div class="img-modal-head">
          <b>收據圖片</b><span>{{ inv.copySize }}</span>
          <span class="spacer"></span>
          <button class="btn sm" @click="invCloseCopy">關閉</button>
        </div>
        <img :src="inv.copyUrl" alt="電子收據">
        <div class="img-modal-tip">在此圖片上右鍵 →「複製圖片」，即可粘貼到微信／Word</div>
      </div>
    </div>

    <div class="toast-wrap">
      <div v-for="t in toasts" :key="t.id" class="toast" :class="t.type">{{ t.msg }}</div>
    </div>
  </div>
  `,
});

app.mount("#app");
