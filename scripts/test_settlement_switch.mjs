/* 结算单「切业务」复位矩阵断言（离线：无服务、无浏览器、不花钱）
 * ============================================================
 * 钉住 2026-12-03 业务定稿：切业务＝金额区整体回到目标业务默认态，抬头保留。
 *   - 四个业务（两地牌/车辆/高才/续期）任意互切 12 个方向，一条规则；
 *   - 跟业务走的状态只认 stBodyDefaults 这一份清单（结构断言：切业务函数不许自带复位清单）；
 *   - 每个表单字段都有归属（抬头段 / 金额段 / 豁免清单），新加字段不归位即红。
 * 病史：9362e2c——续期填的实收 2000 漏到高才，今日需付 200,000 误成 198,000。
 * 规约见 docs/ui-pages.md 规约 3。
 *
 * 做法：从 web/app.js 原文抽出真实函数与常量，在 Node 里对着桩状态跑——不改源码、不另写一份实现。
 * 运行：node scripts/test_settlement_switch.mjs [app.js 路径]
 *   传入旧版 app.js 应当变红（用来确认断言本身咬得住）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const APP = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), "..", "web", "app.js");
const src = readFileSync(APP, "utf8").replace(/\r\n/g, "\n");

/* ---------- 从 app.js 原文抽成员 ----------
   setup() 内的一等成员一律顶格 4 空格，成员体内至少 6 空格——
   所以「声明行起、到下一条 4 空格非空行之前」就是该成员的完整原文。
   注意成员自己的收尾行（} / }); 等）同样顶格 4 空格，必须算进来。 */
function grab(label, predicate) {
  const lines = src.split("\n");
  const i = lines.findIndex(l => /^ {4}\S/.test(l) && predicate(l.trim()));
  if (i < 0) throw new Error(`app.js 里找不到：${label}`);
  let j = i + 1;
  while (j < lines.length && (!/^ {4}\S/.test(lines[j]) || /^ {4}[\}\]\)]/.test(lines[j]))) j++;
  return lines.slice(i, j).join("\n");
}
let FN = {}, CONST = {}, stDecl = "", sandboxSrc = "";
try {
  for (const n of ["stBlankRow", "stFeePresetRows", "stRenewPresetRows", "stFeeMark", "stFollowTail",
                   "stSetBiz", "stHeadDefaults", "stBodyDefaults", "stDefaults", "stToEngine",
                   "stEnter", "selectMenu"])
    FN[n] = grab(`function ${n}(`, t => t.startsWith(`function ${n}(`));
  for (const n of ["ST_FEE_PRESETS", "ST_RENEW_FEES", "ST_TAIL_LABELS", "ST_DEFAULT_SETTLE"])
    CONST[n] = grab(`const ${n} =`, t => t.startsWith(`const ${n} =`));
  stDecl = grab("const st = reactive({", t => t.startsWith("const st = reactive({"));
  const stInitDecl = grab("let stInit =", t => t.startsWith("let stInit ="));
  sandboxSrc = [...Object.values(CONST), stInitDecl, ...Object.values(FN)].join("\n");
} catch (e) {
  console.log(`❌ ${e.message}\n   （app.js 结构与 2026-12-03/04 定稿不符：缺 stHeadDefaults / stBodyDefaults / stEnter / stInit，或成员不在 setup() 顶层）`);
  process.exit(1);
}

/* 进页前的真实初值：直接求值 app.js 里 `const st = reactive({...})` 的声明，不在测试里另抄一份 */
const initialState = () => new Function("reactive", `${stDecl}\nreturn st;`)(x => x);

/* ---------- 运行真实函数的沙箱 ---------- */
function attach(st) {
  const calls = { toast: [], preview: 0, rate: 0, lockCheck: 0 };
  /* selectMenu 牵到的跨页依赖一律是记名空桩：这里只验证它对结算单表单做了什么 */
  const rec = () => {}, ref = v => ({ value: v });
  const env = {
    st,
    toast: (msg, kind) => calls.toast.push({ msg, kind }),
    stSchedulePreview: () => { calls.preview++; },
    stFetchRate: () => { calls.rate++; },
    stRateLockCheck: () => { calls.lockCheck++; },   // 9:30 锁价失败提示（2026-12-09），进页检查
    isActive: () => false, selected: { type: "car_sale", port: "" },
    invLeave: rec, cancelPending: rec,
    result: ref(1), extractNotes: ref([1]), warnNotes: ref([1]), nlText: ref("x"),
    ctFetch: rec, fwLoad: rec, umFetch: rec, invSwitchIn: rec, initForm: rec, initPayment: rec,
    onlyIssue: ref(true), openPay: ref(1), aiOpen: ref(true), sealOn: ref(false),
    pvHitTimer: 1, clearPvHit: rec, pvHit: {}, schedulePreview: rec, clearTimeout: rec,
  };
  const api = new Function(...Object.keys(env), sandboxSrc +
    "\nreturn { stSetBiz, stDefaults, stHeadDefaults, stBodyDefaults, stToEngine, stFollowTail, stBlankRow," +
    "\n         stEnter, selectMenu, ST_DEFAULT_SETTLE, ST_FEE_PRESETS, ST_RENEW_FEES };")(...Object.values(env));
  return { api, calls, env };
}

/* ---------- 断言 ---------- */
let pass = 0;
const fails = [];
let group = "", section = "", sectionPass = 0;
function begin(name) { section = name; group = name; sectionPass = 0; }
function ok(cond, name, detail = "") {
  if (cond) { pass++; sectionPass++; return; }
  fails.push(`${group} · ${name}${detail ? `\n      ${detail}` : ""}`);
}
const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x))
  ? Object.fromEntries(Object.keys(x).sort().map(kk => [kk, x[kk]])) : x);
function eq(actual, expected, name) {
  const a = canon(actual), e = canon(expected);
  ok(a === e, name, a === e ? "" : `实得 ${a}\n      期望 ${e}`);
}
function end() { console.log(`✅ ${section}（${sectionPass} 条）`); }
/* 顶层哪些字段变了（失败时报出来，比一整坨 JSON 好读） */
const changedKeys = (a, b) => Object.keys(a).filter(k => canon(a[k]) !== canon(b[k]));

/* ---------- 桩状态 ---------- */
const BIZ = ["两地牌", "车辆", "高才", "续期"];
const BIZ_NAME = { 两地牌: "两地牌", 车辆: "车辆", 高才: "高才移民", 续期: "续期收费" };
/* 跟客户走的抬头：切业务必须原样保留 */
const HEAD = { group: "华星客户群", customer: "陈大文", date: "2026年12月3日", port: "莲塘", vehicle: "WBA1234", renewType: "港车维护" };
/* 下次需付的默认态：金额清空、名称回默认「下次需付款」（名称可改，2026-12-05） */
const BLANK = { label: "下次需付款", cny: null, hkd: null, cnyAuto: false, hkdAuto: false, base: null };
const BLANK_PAID = [{ name: "", amount: null, currency: "HKD" }];
const row = (label, cny, hkd) => ({ label, cny, hkd, cnyAuto: false, hkdAuto: true, base: "cny" });

/* 每个字段都填哨兵值：切业务后哪一处没复位，哨兵就会漏出来 */
function dirty(biz) {
  return { ...HEAD, biz, rate: 0.92, rateBasis: "today", rateDay: "",
    settle_type: "收定金", settle_custom: "自定义类型",
    tRows: [row("总价", 400000, 448000)], rRows: [row("定金", 100000, 112000), row("已收", 10000, 11200)],
    uRows: [row("本次收款哨兵", 200000, 224000)],
    fees: [{ name: "哨兵杂费", cny: 12345, hkd: 13867, gift: true, cnyAuto: false, hkdAuto: true, base: "cny", on: true, mark: "gift" }],
    deds: [{ name: "哨兵减免", amount: 500, currency: "CNY" }],
    paid: [{ name: "哨兵实收", amount: 2000, currency: "HKD" }],
    nextPay: { label: "哨兵下次", cny: 30000, hkd: 33600, cnyAuto: false, hkdAuto: true, base: "cny" } };
}

/* 金额区＝该业务默认态（显式写出期望，不拿被测函数自己算自己） */
function expectBodyDefault(st, api, biz) {
  eq(st.nextPay, BLANK, "下次需付清空（金额与名称都回默认）");
  eq(st.paid, BLANK_PAID, "实收清空");
  eq(st.deds, [], "减免清空");
  ok(st.settle_type === api.ST_DEFAULT_SETTLE[biz] && st.settle_custom === "", "结算类型回该业务默认");
  if (biz === "续期") {
    eq([st.tRows, st.rRows, st.uRows], [[], [], []], "合同内款项三组清空");
    eq(st.fees.map(f => [f.name, f.on, f.mark]), api.ST_RENEW_FEES.map(f => [f.name, false, ""]), "杂费＝续期清单且全不勾");
  } else {
    eq(st.tRows.map(r => r.label), ["总价"], "总价行回默认");
    eq(st.rRows.map(r => r.label), ["定金"], "已收行回默认");
    eq(st.uRows.map(r => r.label), [api.ST_DEFAULT_SETTLE[biz]], "本次收款行回默认行名");
    ok([...st.tRows, ...st.rRows, ...st.uRows].every(r => r.cny === null && r.hkd === null), "合同内款项金额全空",
       canon([st.tRows, st.rRows, st.uRows]));
    eq(st.fees.map(f => [f.name, f.cny, f.hkd, f.gift]),
       Object.entries(api.ST_FEE_PRESETS[biz]).map(([n, d]) => [n, d.cny ?? null, d.hkd ?? null, false]),
       "杂费＝该业务默认项");
  }
}
function expectHeadKept(st) {
  for (const k of Object.keys(HEAD)) ok(st[k] === HEAD[k], `抬头「${k}」保留`, `实得 ${JSON.stringify(st[k])}`);
}
/* 出单数据必须与「同抬头、全新一张」逐字段相等——payload 读到的任何字段都躲不过 */
function expectPayloadFresh(st, api, biz) {
  const fresh = { ...HEAD, biz, rate: 0.92, rateBasis: "today", rateDay: "" };
  const fa = attach(fresh).api;
  fa.stBodyDefaults();
  eq(api.stToEngine(false), fa.stToEngine(false), "出单数据 ≡ 同抬头的全新一张");
  ok(!("next_pay" in api.stToEngine(false)), "出单数据不带 next_pay");
}

/* ---------- 一、12 个方向 ---------- */
try {
  begin("一、任意互切：金额区回默认态、抬头保留");
  for (const from of BIZ) for (const to of BIZ) {
    if (from === to) continue;
    const st = dirty(from), { api, calls } = attach(st);
    api.stSetBiz(to);
    group = `一、${from} → ${to}`;
    ok(st.biz === to, "业务已切换");
    expectHeadKept(st);
    expectBodyDefault(st, api, to);
    expectPayloadFresh(st, api, to);
    eq(calls.toast, [{ msg: `已切换到${BIZ_NAME[to]}业务，金额已清空`, kind: "ok" }], "提示一条且写明金额已清空");
    ok(calls.preview === 1, "预览重排一次", `实得 ${calls.preview}`);
  }
  end();

  /* ---------- 二、两句病史各钉一条 ---------- */
  begin("二、病史复现");
  {
    const st = dirty("续期");
    st.paid = [{ name: "实收", amount: 2000, currency: "HKD" }];
    const { api } = attach(st);
    api.stSetBiz("高才");
    group = "二、9362e2c：续期实收 2000 切高才";
    eq(st.paid, BLANK_PAID, "实收不跟过去");
    eq(api.stToEngine(false).extra_paid, [], "出单数据无抵扣行");
  }
  {
    const st = dirty("高才");
    const { api } = attach(st);
    const p0 = api.stToEngine(false).next_pay;
    ok(p0 && p0.amount === 30000 && p0.currency === "CNY", "高才下下次需付随单", JSON.stringify(p0));
    api.stSetBiz("车辆");
    group = "二、下次需付：高才 → 车辆";
    ok(!("next_pay" in api.stToEngine(false)), "车辆单不带下次需付");
    eq(st.nextPay, BLANK, "内存里也已清空");
    api.stSetBiz("高才");
    group = "二、下次需付：高才 → 车辆 → 高才";
    eq(st.nextPay, BLANK, "切回高才不再是旧值");
    ok(!("next_pay" in api.stToEngine(false)), "高才单也不带");
  }
  end();

  /* ---------- 三、已选中的业务再点＝无操作 ---------- */
  begin("三、点当前业务：无操作");
  for (const biz of BIZ) {
    const st = dirty(biz), { api, calls } = attach(st);
    const before = canon(st);
    group = `三、${biz} 下再点 ${biz}`;
    api.stSetBiz(biz);
    ok(canon(st) === before, "状态零变化");
    ok(calls.toast.length === 0 && calls.preview === 0, "不提示、不重排");
  }
  {   // 解析回填会直接改 st.biz（stFromParsed），此时按钮已是选中态
    const st = dirty("两地牌"), { api, calls } = attach(st);
    st.biz = "高才";
    const before = canon(st);
    group = "三、解析自动切到高才后再点高才";
    api.stSetBiz("高才");
    ok(canon(st) === before, "刚回填的数据不被清掉");
    ok(calls.toast.length === 0, "不提示");
  }
  end();

  /* ---------- 四、「清空」两段合一，四个业务逐一对齐 ---------- */
  begin("四、清空：抬头 + 金额区全部回默认");
  const d = new Date();
  const today = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  for (const biz of BIZ) {
    const st = dirty(biz), { api } = attach(st);
    api.stDefaults();
    group = `四、清空（${biz}）`;
    eq([st.group, st.customer, st.date, st.port, st.vehicle, st.renewType],
       ["", "", today, "深圳湾", "", "两地牌续期"], "抬头回默认（日期＝今天）");
    expectBodyDefault(st, api, biz);
    const a = dirty(biz), b = dirty(biz);
    const aa = attach(a).api, ba = attach(b).api;
    aa.stDefaults(); ba.stHeadDefaults(); ba.stBodyDefaults();
    ok(canon(a) === canon(b), "stDefaults ≡ 抬头段 + 金额段");
  }
  end();

  /* ---------- 五、结算类型标签仍带动本次收款行名（stFollowTail 只服务这一处） ---------- */
  begin("五、标签联动行名仍在 + 模板文案");
  {
    const st = dirty("两地牌"), { api } = attach(st);
    st.uRows = [api.stBlankRow("旧名")];
    st.settle_type = "收定金";
    api.stFollowTail();
    ok(st.uRows[0].label === "收定金", "stFollowTail 改行名");
  }
  ok(src.includes('@change="stFollowTail"'), "模板里结算类型标签仍绑定 stFollowTail");
  ok(src.includes('title="切换业务类型：金额清空，抬头保留"'), "业务按钮悬停提示＝新口径（金额清空，抬头保留）");
  end();

  /* ---------- 六、结构断言：只有一份复位清单，每个字段都有归属 ---------- */
  begin("六、结构：单一复位清单 + 字段归属");
  const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const assigned = s => [...strip(s).matchAll(/\bst\.(\w+)\s*=[^=]/g)].map(m => m[1]);
  ok(/stBodyDefaults\(\);/.test(FN.stSetBiz), "切业务函数调用 stBodyDefaults()");
  eq(assigned(FN.stSetBiz), ["biz"], "切业务函数只直接改 st.biz");
  ok(!/stPresets|stBlankRow|stRenewPresetRows|stFeePresetRows|stFollowTail/.test(strip(FN.stSetBiz)),
     "切业务函数里没有第二份复位清单");
  eq(assigned(FN.stDefaults), [], "stDefaults 自己不直接改字段");
  ok(/stHeadDefaults\(\);\s*stBodyDefaults\(\);/.test(FN.stDefaults), "stDefaults ＝ 抬头段 + 金额段");

  // st = reactive({...}) 的第一层键
  {
    const body = strip(stDecl.slice(stDecl.indexOf("{") + 1));
    const keys = [];
    let depth = 1, m;
    const tok = /([A-Za-z_$][\w$]*)\s*:|[{}\[\]]|"[^"]*"|'[^']*'|`[^`]*`/g;
    while ((m = tok.exec(body))) {
      if (m[0] === "{" || m[0] === "[") depth++;
      else if (m[0] === "}" || m[0] === "]") { if (--depth === 0) break; }
      else if (m[1] && depth === 1) keys.push(m[1]);
    }
    const head = assigned(FN.stHeadDefaults), bodyKeys = assigned(FN.stBodyDefaults);
    const NOT_FORM = ["text", "notes", "rate", "parsing", "parseSec", "generating", "result", "preview",
                      "rateDay", "rateBasis", "ratePicker", "rateDates", "rateFirst", "rateView",
                      "rateFailWarn", "rateRetrying"];   // 运行态/汇率/原文/锁价弹窗：复位另有其人（stReset/弹窗自身）
    ok(keys.length >= 20, "读到 st 第一层字段", `实得 ${keys.join(",")}`);
    for (const k of keys)
      ok(head.includes(k) || bodyKeys.includes(k) || k === "biz" || NOT_FORM.includes(k),
         `字段「${k}」有归属（抬头段 / 金额段 / 豁免清单）`,
         "既不在 stHeadDefaults / stBodyDefaults，也不在豁免清单——切业务或清空会漏掉它");
    for (const k of [...head, ...bodyKeys])
      ok(keys.includes(k), `复位段写的「${k}」确实是 st 的字段`);
    eq(head.filter(k => bodyKeys.includes(k)), [], "抬头段与金额段不重叠");
    ok(!head.includes("biz") && !bodyKeys.includes("biz"), "biz 不归复位段管");
  }
  end();

  /* ---------- 七、进结算单页：首次铺默认模板，之后离开再回来保留（2026-12-04） ---------- */
  begin("七、进结算单页：首次铺默认模板，之后保留");
  ok(/stEnter\(\)/.test(FN.selectMenu), "selectMenu 进结算单页走 stEnter()");
  ok(!/st\.tRows\.length|stDefaults\(\)/.test(strip(FN.selectMenu)), "selectMenu 里不再有进页复位逻辑");
  ok(!/!\s*st\.tRows\.length/.test(strip(src)), "全文件不再拿「合同行为空」当没初始化");
  eq(assigned(FN.stEnter), [], "stEnter 不直接改字段（铺模板走 stDefaults）");
  ok(/if \(!stInit\)[^\n]*stDefaults\(\)/.test(strip(FN.stEnter)), "只有首次进页才铺模板");
  {
    const st = initialState(), { api, calls } = attach(st);
    group = "七、首次进页（空表单）";
    api.selectMenu({ key: "settlement" });
    expectBodyDefault(st, api, "两地牌");
    eq([st.group, st.customer, st.port, st.vehicle, st.renewType], ["", "", "深圳湾", "", "两地牌续期"], "抬头铺默认");
    ok(typeof st.date === "string" && /\d{4}年\d+月\d+日/.test(st.date), "日期＝今天", String(st.date));
    ok(calls.rate === 1 && calls.preview === 1, "取汇率 + 出预览各一次", `实得 ${calls.rate}/${calls.preview}`);
  }
  for (const biz of BIZ) {
    // 真实路径铺出该业务的表单（续期＝切进去，合同行为空是它的常态），填上内容后离开再回来
    const st = initialState(), { api, calls } = attach(st);
    api.selectMenu({ key: "settlement" });
    api.stSetBiz(biz);
    st.customer = "陈大文"; st.group = "华星客户群";
    if (biz === "续期") {
      st.fees[0].on = true; st.fees[0].hkd = 1000;
      st.paid = [{ name: "现金", amount: 2000, currency: "HKD" }];
    } else {
      st.tRows[0].cny = 400000; st.rRows[0].cny = 100000; st.uRows[0].cny = 200000;
      if (biz === "高才") st.nextPay.cny = 30000;
    }
    const before = { ...st };
    group = `七、${biz}：离开再回来`;
    ok(biz !== "续期" || st.tRows.length === 0, "续期本就没有合同行");
    api.selectMenu({ key: "contracts" });     // 离开：去别的页
    api.selectMenu({ key: "settlement" });    // 回来
    const changed = changedKeys(st, before);
    ok(changed.length === 0, "已填内容原样保留", changed.length ? `变了：${changed.join("、")}` : "");
    ok(calls.rate === 2 && calls.preview === 2 + (biz === "两地牌" ? 0 : 1), "回来只取汇率+出预览，不重铺模板",
       `实得 ${calls.rate}/${calls.preview}`);
  }
  end();

  /* ---------- 八、下次需付：两地牌/车辆/高才随单，续期没有（2026-12-04） ---------- */
  begin("八、下次需付：非续期随单，续期永不");
  for (const biz of BIZ) {
    const st = dirty(biz), { api } = attach(st);
    group = `八、${biz}`;
    const np = api.stToEngine(false).next_pay;
    if (biz === "续期") {
      ok(!np, "续期不带下次需付（即使状态里残留）", JSON.stringify(np));
    } else {
      ok(np && np.amount === 30000 && np.currency === "CNY", "填了金额就随单", JSON.stringify(np));
      eq(np.item, "哨兵下次", "款项名称照填的走（纸面表格行的项目名）");
      eq(np.hkd_equiv, 33600, "另一币种等值随单");
    }
  }
  {   // 名称（2026-12-05）：默认「下次需付款」，可手改；清空不许把这行丢掉
    const st = dirty("高才"), { api } = attach(st);
    group = "八、名称：手改 / 清空 / 空格";
    st.nextPay.label = "收尾款";
    eq(api.stToEngine(false).next_pay.item, "收尾款", "手改名称随单");
    st.nextPay.label = "";
    eq(api.stToEngine(false).next_pay.item, "下次需付款", "名称清空＝回落默认，这行不丢");
    st.nextPay.label = "  第三期款  ";
    eq(api.stToEngine(false).next_pay.item, "第三期款", "名称去首尾空格");
    ok(api.stToEngine(false).next_pay.hkd_equiv === 33600, "改名称不碰金额与等值");
  }
  {   // 默认名称三处同值：初值 / 切业务·清空 / 解析回填——改了一处漏两处就会各不相同
    group = "八、名称：三处默认值一致";
    const blanks = [...src.matchAll(/nextPay(?::| = )\s*(\{[^\n]*\})/g)].map(m => m[1].trim());
    eq(blanks.length, 3, "下次需付默认值共三处（初值 / 金额区复位 / 解析回填）", JSON.stringify(blanks));
    ok(blanks.every(b => b === blanks[0]), "三处逐字相同", JSON.stringify(blanks));
    ok(/label: "下次需付款"/.test(blanks[0]), "默认名称＝下次需付款", blanks[0]);
  }
  {
    // 模板结构：入口在「合同内款项」卡内（该卡只对非续期显示），不再只挂高才
    group = "八、模板结构";
    const cardIdx = src.indexOf(`<div class="card" v-if="st.biz !== '续期'">`);
    const npIdx = src.indexOf('<span class="tag gray">下次需付</span>');
    const nextCardIdx = src.indexOf('<div class="card">', cardIdx);
    ok(cardIdx >= 0 && npIdx > cardIdx && nextCardIdx > npIdx, "入口位于非续期金额卡内");
    ok(!/v-if="st\.biz === '高才'">\s*<div class="st-sec-head"><span class="tag gray">下次需付/.test(src),
       "入口不再只挂高才");
    // 行结构（2026-12-05）：名称框在前、两个金额框在后——名称框绑 st.nextPay.label
    ok(/<span class="row-label next">[^<]*<span class="sdot"[^>]*><\/span><input v-model\.trim="st\.nextPay\.label" placeholder="下次需付款"><\/span>\s*<span class="st-amt"><span class="pfx">¥<\/span><input type="number" v-model\.number="st\.nextPay\.cny" @input="stSync\(st\.nextPay, 'cny'\)"[\s\S]*?v-model\.number="st\.nextPay\.hkd" @input="stSync\(st\.nextPay, 'hkd'\)"/.test(src),
       "下次需付行＝名称框 + ¥ 框 + HK$ 框（联动照旧）");
    ok(!/<span class="tag gray">下次需付<\/span>[\s\S]{0,160}<span><\/span>/.test(src), "行名不再留空");
  }
  end();
} catch (e) {
  fails.push(`${group} · 💥 ${e.message}`);
}

if (fails.length) {
  console.log(`\n❌ ${fails.length} 条不达标（通过 ${pass} 条）：`);
  for (const f of fails) console.log(`   · ${f}`);
  process.exit(1);
}
console.log(`\n切业务复位矩阵达标：${pass} 条断言全过。`);
