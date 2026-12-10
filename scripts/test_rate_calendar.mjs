/* 汇率日历（历史汇率选择器，2026-12-05）离线断言：无服务、无浏览器
 * ============================================================
 * 钉住的口径（她定稿）：
 *   - 日历网格：周一起排；每天一格，格内＝日号 + 当天 1¥ 兑 HK$；
 *   - 可选范围＝[现存最早一条快照, 今天]；再往前没有汇率记录、不可选；未来日期不可选；
 *   - 没有自己快照的日子（周末/节假日）沿用 ≤该日最近一条快照，可选、标成浅色；
 *   - 今天格：有自己的 9:30 锁定价→显示汇值、提示「9:30 锁定价」；有自己的非锁定快照→
 *     显示汇值、提示「实时汇率」；啥都没有→锁价失败/未到期，写「沿用」并提示沿用
 *     （2026-12-09 定稿：结算用每日固定汇率，失败沿用最近锁定价，不拦出单）；
 *   - 翻月只能在 [起点所在月, 本月] 之间，到头的按钮禁用；没有快照时只有当月可看；
 *   - **计算不动**：取值 stFetchRate / 出单数据 stRatePayload / 双币联动 stSync、
 *     以及服务端引擎与汇率注入，源码必须与 HEAD 逐字相同。
 *
 * 做法：从 web/app.js 原文抽出真实函数，在 Node 里对着桩状态跑（同 test_settlement_switch.mjs）。
 * 运行：node scripts/test_rate_calendar.mjs [app.js] [workbench.css] [index.html]
 *   传入被改坏的 app.js 应当变红（用来确认断言本身咬得住）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { execSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const [APP, CSS, IDX] = process.argv.slice(2);
const appPath = APP ? resolve(APP) : join(ROOT, "web", "app.js");
const read = p => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const head = rel => execSync(`git show HEAD:${rel}`, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }).replace(/\r\n/g, "\n");
const src = read(appPath);
const css = read(CSS ? resolve(CSS) : join(ROOT, "web", "workbench.css"));
const idx = read(IDX ? resolve(IDX) : join(ROOT, "web", "index.html"));

/* ---------- 断言 ---------- */
let fails = [], total = 0, group = "";
const begin = g => { group = g; console.log(`\n【${g}】`); };
const show = v => (typeof v === "string" ? v : JSON.stringify(v));
const ok = (cond, msg, got) => {
  total++;
  if (cond) return;
  const line = `${group} · ${msg}${got !== undefined ? `（实得 ${show(got)}）` : ""}`;
  fails.push(line);
  console.log(`  ❌ ${msg}${got !== undefined ? `（实得 ${show(got)}）` : ""}`);
};
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, a);

/* ---------- 抽成员（同 test_settlement_switch.mjs：顶格 4 空格＝下一段，收尾括号算在内） ---------- */
const grabFrom = (text, pred) => {
  const lines = text.split("\n");
  const i = lines.findIndex(l => /^ {4}\S/.test(l) && pred(l.trim()));
  if (i < 0) throw new Error(`app.js 里找不到成员（结构变了？）：${pred}`);
  let j = i + 1;
  while (j < lines.length && (!/^ {4}\S/.test(lines[j]) || /^ {4}[\}\]\)]/.test(lines[j]))) j++;
  return lines.slice(i, j).join("\n");
};
const grabJsTop = (text, label) => {       // 顶格 JS 函数：到收尾的「}」为止（含）
  const lines = text.split("\n");
  const i = lines.findIndex(l => l.startsWith(label));
  if (i < 0) throw new Error(`找不到：${label}`);
  const j = lines.findIndex((l, k) => k > i && l === "}");
  if (j < 0) throw new Error(`找不到收尾：${label}`);
  return lines.slice(i, j + 1).join("\n");
};
const grabTop = (text, label) => {          // 顶格 Python def：到下一条顶格语句之前
  const lines = text.split("\n");
  const i = lines.findIndex(l => l.startsWith(label));
  if (i < 0) throw new Error(`找不到：${label}`);
  let j = i + 1;
  while (j < lines.length && !(lines[j] && !/^\s/.test(lines[j]))) j++;
  return lines.slice(i, j).join("\n");
};
const MEMBERS = {
  stRateGrid: t => t.startsWith("const stRateGrid ="),
  stRateLabel: t => t.startsWith("const stRateLabel ="),
  stToggleRatePicker: t => t.startsWith("async function stToggleRatePicker("),
  stRateMonth: t => t.startsWith("const stRateMonth ="),
  stRateCanPrev: t => t.startsWith("const stRateCanPrev ="),
  stRateCanNext: t => t.startsWith("const stRateCanNext ="),
  stRateShift: t => t.startsWith("function stRateShift("),
  stPickRateDay: t => t.startsWith("async function stPickRateDay("),
  stRateBlur: t => t.startsWith("function stRateBlur("),
  stRatePick: t => t.startsWith("async function stRatePick("),
  stRatePayload: t => t.startsWith("function stRatePayload("),
  stFetchRate: t => t.startsWith("async function stFetchRate("),
  stSync: t => t.startsWith("function stSync("),
};
const RUN = ["stRateGrid", "stRateLabel", "stToggleRatePicker", "stRateMonth", "stRateCanPrev",
             "stRateCanNext", "stRateShift", "stPickRateDay", "stRateBlur", "stRatePick", "stRatePayload", "stFetchRate"];
const PARTS = {};
for (const [n, p] of Object.entries(MEMBERS)) PARTS[n] = grabFrom(src, p);
PARTS.todayISO = grabJsTop(src, "function todayISO() {");
const sandboxSrc = [PARTS.todayISO, ...RUN.map(n => PARTS[n])].join("\n");

/* ---------- 沙箱 ---------- */
const computed = fn => ({ get value() { return fn(); } });
const fakeDate = iso => {                  // 拨得动的「今天」：不真等到跨月跨年
  const fixed = new Date(iso).getTime();
  return class extends Date {
    constructor(...a) { if (a.length === 0) super(fixed); else super(...a); }
    static now() { return fixed; }
  };
};
function build({ today = "2026-12-05T10:00:00", st = {}, respond = () => ({ ok: false, json: async () => ({}) }), doc = null } = {}) {
  const S = { rateDay: "", rateBasis: "today", ratePicker: false, rateDates: [], rateFirst: "", rateView: "", rate: null, ...st };
  const calls = { fetch: [], toast: [], focus: [] };
  const DOC = doc || { activeElement: null, querySelector: () => ({ focus: () => calls.focus.push("pill") }) };
  const api = new Function("st", "computed", "fetch", "toast", "Date", "document",
    `${sandboxSrc}\nreturn {${RUN.join(",")}};`)(
      S, computed, async url => { calls.fetch.push(url); return respond(url); },
      (msg, kind) => calls.toast.push({ msg, kind }), fakeDate(today), DOC);
  return { st: S, api, calls };
}
const cell = (api, day) => api.stRateGrid.value.find(c => c && c.day === day);
const SNAP = [                              // 升序；11/21、11/22、11/24~11/29 没有自己的快照
  { day: "2026-11-20", cny_to_hkd: 1.18 }, { day: "2026-11-23", cny_to_hkd: 1.179 },
  { day: "2026-11-30", cny_to_hkd: 1.17698 }, { day: "2026-12-01", cny_to_hkd: 1.17597 },
  { day: "2026-12-02", cny_to_hkd: 1.17648 }, { day: "2026-12-03", cny_to_hkd: 1.17612 },
  { day: "2026-12-04", cny_to_hkd: 1.17426 }, { day: "2026-12-05", cny_to_hkd: 1.17441 },
];
const loaded = (extra = {}, today) => build({ today, st: { rateDates: SNAP, rateFirst: "2026-11-20", rateView: "2026-12", ...extra } });
const okJson = data => ({ ok: true, json: async () => data });

try {
  /* ---------- 一、网格形状：周一起排、前置空位、日期补零 ---------- */
  begin("一、网格形状");
  {
    const { api, st } = loaded();
    const g = api.stRateGrid.value;
    eq(g.length, 1 + 31, "2026-12：1 个前置空位 + 31 天（12/01 是周二）");
    ok(g[0] === null, "首位是空位");
    eq(g.slice(1).map(c => c.num), Array.from({ length: 31 }, (_, i) => i + 1), "日号 1..31 顺序");
    eq(cell(api, "2026-12-05").day, "2026-12-05", "日期串 YYYY-MM-DD 补零");
    st.rateView = "2026-11";
    eq(api.stRateGrid.value.length, 6 + 30, "2026-11：6 个前置空位 + 30 天（11/01 是周日＝末列）");
    st.rateView = "2027-02";
    eq(api.stRateGrid.value.length, 0 + 28, "2027-02：02/01 是周一＝首列，无空位；平年 28 天");
    st.rateView = "2028-02";
    eq(api.stRateGrid.value.length, 1 + 29, "2028-02：1 个前置空位 + 29 天（02/01 是周二）；闰年");
    st.rateView = "";
    eq(api.stRateGrid.value, [], "rateView 为空＝不出格子");
    eq(api.stRateMonth.value, "", "rateView 为空＝不出「0 年 0 月」");
  }

  /* ---------- 二、每格显示：有快照＝当天汇值；休市日＝沿用；今天＝实时 ---------- */
  begin("二、每格显示");
  {
    const { api } = loaded();
    const d4 = cell(api, "2026-12-04");
    eq([d4.text, d4.carry, d4.disabled, d4.today, d4.on], ["1.17426", false, false, false, false], "12/04 有快照：显示当天汇值");
    eq(d4.tip, "12月4日 周五 · 1¥＝1.17426 HK$", "提示语写明星期与汇率");
    const d5 = cell(api, "2026-12-05");
    eq([d5.text, d5.today, d5.carry, d5.on], ["1.17441", true, false, true], "今天：标 today、当前选中（实时口径）");
    eq(d5.tip, "今天 · 实时汇率", "今天的提示＝实时汇率");
    const d6 = cell(api, "2026-12-06");
    eq([d6.text, d6.disabled, d6.tip], ["", true, "未到日期，不可选"], "未来日期：不可选、不显示汇率");
  }
  {
    const { api } = loaded({ rateView: "2026-11" });
    const a = cell(api, "2026-11-21"), b = cell(api, "2026-11-22"), c = cell(api, "2026-11-29");
    eq([a.text, a.carry, a.disabled], ["1.18000", true, false], "11/21 周六无快照：沿用 11/20、可选、标浅色");
    eq(a.tip, "11月21日 周六 · 休市日，沿用 11/20 汇率 1¥＝1.18000", "沿用格提示写明沿用自哪天");
    eq([b.text, b.carry], ["1.18000", true], "11/22 周日：同样沿用 11/20");
    eq([c.text, c.carry], ["1.17900", true], "11/29：沿用 11/23（不是更早的 11/20）");
    eq([cell(api, "2026-11-23").carry, cell(api, "2026-11-23").text], [false, "1.17900"], "11/23 自己有快照：不算沿用");
    eq([cell(api, "2026-11-30").carry, cell(api, "2026-11-30").text], [false, "1.17698"], "11/30 自己有快照");
    eq(api.stRateGrid.value.filter(x => x && x.on).length, 0, "实时口径下看历史月：没有格子高亮");
  }
  {
    const { api } = loaded({ rateBasis: "history", rateDay: "2026-11-23", rateView: "2026-11" });
    eq(api.stRateGrid.value.filter(c => c && c.on).map(c => c.day), ["2026-11-23"], "历史口径：当月只有生效日高亮");
    const on = cell(api, "2026-11-23");
    eq([on.on, on.carry, on.text], [true, false, "1.17900"], "高亮格照常显示汇值");
  }

  /* ---------- 三、可选范围：起点之前不可选；今天没有快照也绝不去沿用 ---------- */
  begin("三、可选范围");
  {
    const { api } = loaded({ rateView: "2026-11" });
    for (const d of ["2026-11-01", "2026-11-19"]) {
      const c = cell(api, d);
      eq([c.text, c.disabled, c.tip], ["", true, "无汇率记录，不可选"], `${d.slice(5)} 早于起点：不可选`);
    }
    eq([cell(api, "2026-11-20").disabled, cell(api, "2026-11-20").text], [false, "1.18000"], "起点当天本身可选");
  }
  {
    const { api } = loaded({ rateDates: SNAP.filter(e => e.day !== "2026-12-05") });
    const d5 = cell(api, "2026-12-05");
    eq([d5.text, d5.carry, d5.disabled, d5.today], ["沿用", false, false, true], "今天没有锁定价/快照：写「沿用」（锁价失败口径）、可选");
    eq(d5.tip, "今天 · 沿用锁定价", "提示＝沿用锁定价");
    eq(cell(api, "2026-12-04").text, "1.17426", "昨天有快照照常显示，不会被今天连累");
  }
  {   // 2026-12-09 锁价新口径：今天格的提示按行来源三分
    const { api } = loaded({ rateDates: SNAP.map(e => e.day === "2026-12-05" ? { ...e, fixed: true } : e) });
    eq(cell(api, "2026-12-05").tip, "今天 · 9:30 锁定价", "今天有自己的锁定价：提示＝9:30 锁定价");
    const { api: api2 } = loaded({ rateDates: SNAP.filter(e => e.day !== "2026-12-05")
      .concat([{ day: "2026-12-05", cny_to_hkd: 1.17441 }]) });
    eq(cell(api2, "2026-12-05").tip, "今天 · 实时汇率", "今天只有非锁定快照：提示＝实时汇率");
  }
  {
    const { api, st, calls } = build();     // 完全没有快照
    await api.stToggleRatePicker();         // 打开：拉不到快照
    eq([st.rateView, calls.fetch.length], ["2026-12", 1], "打开：视图落在当月（只拉了一次快照表）");
    eq([api.stRateCanPrev.value, api.stRateCanNext.value], [false, false], "没有快照：当月两头都不能翻");
    api.stRateShift(-1);                    // 就算被程序硬翻到上个月——
    eq(api.stRateGrid.value.filter(c => c && !c.disabled).length, 0, "上个月整月不可选");
    api.stRateShift(1);
    eq(api.stRateGrid.value.filter(c => c && !c.disabled).map(c => c.day), ["2026-12-05"], "只有今天可选");
    eq(calls.fetch.length, 1, "渲染网格、翻月都不再发请求");
    st.rateView = ""; api.stRateShift(-1);  // 视图为空时被硬翻——
    eq(st.rateView, "", "视图为空：翻月不做任何事（不会算出 NaN）");
  }
  {
    const { api } = loaded({ rateFirst: "" });   // 旧服务端没给 first_day：按「有汇率才可选」兜底
    api.stRateShift(-1);
    eq(cell(api, "2026-11-20").disabled, false, "缺 first_day 时，有快照的日子照常可选");
    eq(cell(api, "2026-11-21").disabled, false, "缺 first_day 时，有上一条可沿用的日子照常可选");
    eq(cell(api, "2026-11-19").disabled, true, "缺 first_day 时，没有任何汇率的日子仍不可选");
    eq(api.stRateCanPrev.value, false, "缺 first_day：不给往前翻（按钮禁用）");
  }
  {
    const { api } = loaded({ rateFirst: "2026-12-03", rateDates: [{ day: "2026-12-03", cny_to_hkd: 1.17426123 }] });
    eq(cell(api, "2026-12-03").text, "1.17426", "汇值固定显示 5 位小数");
    eq([cell(api, "2026-12-02").text, cell(api, "2026-12-02").disabled], ["", true], "沿用只认 ≤该日的快照：后面的日子不倒灌");
    eq([cell(api, "2026-12-04").text, cell(api, "2026-12-04").carry], ["1.17426", true], "起点的下一天沿用起点");
  }
  {
    const { api } = loaded({ rateDates: [{ day: "2026-12-06", cny_to_hkd: 9 }, ...SNAP].reverse() });   // 脏数据：乱序 + 未来日期
    eq([cell(api, "2026-12-06").disabled, cell(api, "2026-12-06").text], [true, ""], "库里混进未来日期的脏快照：未来格照样不可选、不显示");
    api.stRateShift(-1);
    eq([cell(api, "2026-11-21").text, cell(api, "2026-11-21").carry], ["1.18000", true], "快照乱序返回：沿用仍取对了上一条");
  }

  /* ---------- 四、翻月边界 ---------- */
  begin("四、翻月边界");
  {
    const { api } = loaded();
    eq(api.stRateMonth.value, "2026 年 12 月", "月份标题");
    eq([api.stRateCanPrev.value, api.stRateCanNext.value], [true, false], "12 月：可前、不可后");
    api.stRateShift(-1);
    eq([api.stRateMonth.value, api.stRateCanPrev.value, api.stRateCanNext.value], ["2026 年 11 月", false, true],
       "11 月＝起点所在月：不可再前、可后");
    api.stRateShift(1);
    eq(api.stRateMonth.value, "2026 年 12 月", "翻回本月");
  }
  {
    const { api } = loaded({ rateFirst: "2026-12-03" });
    eq(api.stRateCanPrev.value, false, "起点与今天同月：本月就不可往前翻");
  }
  {
    const { api, st } = build({ today: "2026-01-15T09:00:00", respond: () => okJson({ days: SNAP, first_day: "2025-11-20" }) });
    await api.stToggleRatePicker();
    eq([st.rateView, api.stRateMonth.value], ["2026-01", "2026 年 1 月"], "跨年后当月标题正常");
    api.stRateShift(-1);
    eq([api.stRateMonth.value, api.stRateCanPrev.value], ["2025 年 12 月", true], "跨年往前翻：2025 年 12 月");
    api.stRateShift(-1);
    eq([api.stRateMonth.value, api.stRateCanPrev.value, api.stRateCanNext.value], ["2025 年 11 月", false, true], "到起点月：不可再前");
    api.stRateShift(1); api.stRateShift(1);
    eq([api.stRateMonth.value, api.stRateCanNext.value], ["2026 年 1 月", false], "跨年翻回：回到本月、不可再后");
  }
  {
    const { api } = build({ today: "2026-01-01T00:30:00" });     // 元旦零点：今天＝1 号
    await api.stToggleRatePicker();
    eq([api.stRateMonth.value, api.stRateCanNext.value], ["2026 年 1 月", false], "今天是 1 号：标题正常、不能往后翻");
  }

  /* ---------- 五、打开/关闭：拉快照表、视图落在生效日所在月 ---------- */
  begin("五、打开/关闭");
  {
    const { api, st, calls } = build({ respond: () => okJson({ days: SNAP, first_day: "2026-11-20" }) });
    await api.stToggleRatePicker();
    eq([st.ratePicker, st.rateView], [true, "2026-12"], "打开：视图落在当月");
    eq(calls.fetch, ["/api/settlement/rate/dates"], "拉一次快照表");
    eq([st.rateDates.length, st.rateFirst], [SNAP.length, "2026-11-20"], "存下快照与可选起点");
    await api.stToggleRatePicker();
    eq([st.ratePicker, calls.fetch.length], [false, 1], "再点＝关闭，不发请求");
    await api.stToggleRatePicker();
    eq([st.ratePicker, calls.fetch.length], [true, 2], "每次打开都重取（今天的汇值可能已刷新）");
    eq(api.stRateCanPrev.value, true, "拿到起点后：可往前翻");
  }
  {
    const { api, st } = build({ st: { rateBasis: "history", rateDay: "2026-11-23" },
                                respond: () => okJson({ days: SNAP, first_day: "2026-11-20" }) });
    await api.stToggleRatePicker();
    eq(st.rateView, "2026-11", "选了历史汇率：打开就停在生效日所在月");
    eq(api.stRateGrid.value.filter(c => c && c.on).map(c => c.day), ["2026-11-23"], "生效日高亮");
    eq(api.stRateLabel.value, "11/23 汇率", "标签＝生效日");
  }
  {
    let fail = true;
    const { api, st } = loaded({ respond: () => { if (fail) throw new Error("network"); return { ok: false, json: async () => ({}) }; } });
    await api.stToggleRatePicker();
    eq([st.ratePicker, st.rateDates.length, st.rateFirst], [true, SNAP.length, "2026-11-20"], "拉取抛错：浮层照开、旧数据不丢");
    fail = false;
    await api.stToggleRatePicker(); await api.stToggleRatePicker();
    eq([st.ratePicker, st.rateFirst], [true, "2026-11-20"], "接口报错：浮层照开、旧数据不丢");
  }
  {
    const { api, st } = build({ respond: () => okJson({ days: [] }) });   // 旧服务端：没有 first_day
    await api.stToggleRatePicker();
    eq([st.rateFirst, st.rateDates, api.stRateCanPrev.value], ["", [], false], "缺 first_day：按空处理、只有今天可选");
  }
  {
    const { api, st } = build();            // stReset 的复位路径（未动）：回到今天后再打开
    Object.assign(st, { rateBasis: "history", rateDay: "2026-11-23", rate: "1.179" });
    Object.assign(st, { rateBasis: "today", rateDay: "" });
    await api.stToggleRatePicker();
    eq(st.rateView, "2026-12", "复位成今天后再打开：视图回当月");
  }

  /* ---------- 六、选日：请求参数与结果原样进状态（计算未动） ---------- */
  begin("六、选日");
  {
    const hist = { cny_to_hkd: 1.179, basis: "history", date: "2026-11-23" };
    const { api, st, calls } = build({ respond: url => okJson(url.includes("date=") ? hist : { cny_to_hkd: 1.17441, basis: "today", date: "2026-12-05" }) });
    st.ratePicker = true;
    await api.stPickRateDay("2026-12-05");
    eq([calls.fetch, st.ratePicker], [["/api/settlement/rate"], false], "点今天：不带日期、先关浮层");
    eq([st.rate, st.rateDay, st.rateBasis], ["1.17441", "2026-12-05", "today"], "今天＝实时汇率");
    await api.stPickRateDay("2026-11-23");
    eq(calls.fetch[1], "/api/settlement/rate?date=2026-11-23", "点历史日：带 ?date=");
    eq([st.rate, st.rateDay, st.rateBasis], ["1.179", "2026-11-23", "history"], "取到哪天就用哪天");
    eq(api.stRateLabel.value, "11/23 汇率", "标签跟着生效日");
    eq(api.stRatePayload(), { rate: 1.179, rate_date: "2026-11-23" }, "出单数据带汇率与生效日");
    await api.stPickRateDay("2026-11-29");            // 休市日：服务端返回实际沿用的那天
    eq([st.rateDay, api.stRateLabel.value], ["2026-11-23", "11/23 汇率"], "点休市日：生效日＝实际沿用的那天（与纸面括注同一口径）");
    st.rateView = "2026-11";
    eq(api.stRateGrid.value.filter(c => c && c.on).map(c => c.day), ["2026-11-23"], "高亮落在实际沿用的那天");
    eq(api.stRatePayload(), { rate: 1.179, rate_date: "2026-11-23" }, "出单数据仍是实际生效日");
    await api.stPickRateDay("2026-12-05");
    eq(api.stRatePayload(), {}, "改回今天：出单数据不带汇率（走系统实时汇率）");
  }
  {
    const { api, st, calls } = build({ st: { rate: "1.179", rateDay: "2026-11-23", rateBasis: "history" },
                                       respond: () => ({ ok: false, status: 404, json: async () => ({ detail: "2026-10-01 及之前暂无汇率记录" }) }) });
    st.ratePicker = true;
    await api.stPickRateDay("2026-10-01");
    eq([st.rate, st.rateDay, st.rateBasis], ["1.179", "2026-11-23", "history"], "取不到：原选择原样保留，不半途改成空");
    eq(calls.toast, [{ msg: "2026-10-01 及之前暂无汇率记录", kind: "error" }], "报错提示＝服务端原话");
    eq(api.stRatePayload(), { rate: 1.179, rate_date: "2026-11-23" }, "取不到：出单数据不变");
  }

  /* ---------- 七、关浮层的时机与键盘选日（页面实测抓到的第二个坑） ---------- */
  begin("七、关浮层的时机与键盘选日");
  {
    const { api, st } = build();
    const wrap = { contains: t => !!(t && t.inside) };
    for (const [to, want, msg] of [[{ inside: true }, true, "焦点从胶囊挪到浮层里的按钮：不算离开，不关"],
                                   [null, false, "焦点丢到页面上（relatedTarget 为空）：关"],
                                   [{ inside: false }, false, "焦点挪到控件外的元素：关"]]) {
      st.ratePicker = true;
      api.stRateBlur({ relatedTarget: to, currentTarget: wrap });
      eq(st.ratePicker, want, msg);
    }
  }
  {
    const inside = { closest: sel => (sel === ".st-rate-pop" ? {} : null) };
    const hist = { cny_to_hkd: 1.179, basis: "history", date: "2026-11-23" };
    const { api, st, calls } = build({ st: { ratePicker: true },
                                       doc: { activeElement: inside, querySelector: () => ({ focus: () => calls.focus.push("pill") }) },
                                       respond: url => okJson(url.includes("date=") ? hist : { cny_to_hkd: 1.17441, basis: "today", date: "2026-12-05" }) });
    await api.stRatePick("2026-11-23");
    eq(calls.focus, ["pill"], "键盘在日历格里选日：先把焦点还给胶囊（格子随后会随浮层移除）");
    eq(calls.fetch, ["/api/settlement/rate?date=2026-11-23"], "再照常取该日汇率");
    eq([st.ratePicker, st.rateDay, st.rateBasis], [false, "2026-11-23", "history"], "结果与鼠标选日完全一致");
  }
  {
    const { api, st, calls } = build({ st: { ratePicker: true },
                                       doc: { activeElement: { closest: () => null }, querySelector: () => ({ focus: () => calls.focus.push("pill") }) },
                                       respond: () => okJson({ cny_to_hkd: 1.17441, basis: "today", date: "2026-12-05" }) });
    await api.stRatePick("2026-12-05");
    eq(calls.focus, [], "鼠标选日（焦点本来就在胶囊上）：不多此一举挪焦点");
    eq(calls.fetch, ["/api/settlement/rate"], "点今天照常不带日期");
  }

  /* ---------- 八、结构与「计算不动」 ---------- */
  begin("八、结构与「计算不动」");
  // 一律认「具体元素」，不做全文 includes——注释里提到同名文字会骗过宽松断言（变异验证时真被骗过一次）
  for (const s of ['<div class="st-rate-pop" v-if="st.ratePicker" @mousedown.prevent>',
                   '<span class="st-rate-wrap" @focusout="stRateBlur" @keydown.esc="st.ratePicker = false">',
                   '<div class="st-head-row st-rate-row">',
                   '<div class="st-cal-grid">', '<div class="st-cal-week"><span v-for="w in [\'一\', \'二\', \'三\', \'四\', \'五\', \'六\', \'日\']" :key="w">',
                   'class="st-cal-nav" :class="{ off: !stRateCanPrev }"',
                   'class="st-cal-nav" :class="{ off: !stRateCanNext }"',
                   ':aria-disabled="stRateCanPrev ? null : \'true\'" title="上个月" @click="stRateCanPrev && stRateShift(-1)"',
                   ':aria-disabled="stRateCanNext ? null : \'true\'" title="下个月" @click="stRateCanNext && stRateShift(1)"',
                   ':class="{ today: d.today, on: d.on, carry: d.carry, off: d.disabled }"',
                   ':aria-disabled="d.disabled ? \'true\' : null" :title="d.tip"',
                   '@click="!d.disabled && stRatePick(d.day)">',
                   '<i>{{ d.num }}</i><em>{{ d.text }}</em>'])
    ok(src.includes(s), `模板含 ${s.slice(0, 58)}`);
  // 页面实测抓到的坑（2026-12-05）：原生 disabled 的按钮，浏览器「吞掉鼠标事件、却照样挪焦点」——
  // 浮层靠 focusout 关闭，于是点到灰日期/灰箭头日历直接消失。日历按钮一律 aria-disabled + 点击保护。
  ok(!/:disabled="d\.disabled"/.test(src) && !/:disabled="!stRateCan/.test(src), "日历按钮不用原生 disabled（点到灰格日历会消失）");
  ok(/@click="!d\.disabled && stRatePick\(d\.day\)"/.test(src), "灰日期的点击被拦住（不会发出取汇率请求）");
  ok(/@click="stRateCanPrev && stRateShift\(-1\)"/.test(src) && /@click="stRateCanNext && stRateShift\(1\)"/.test(src), "灰箭头的点击被拦住");
  for (const s of ["stRateDays", "st-rate-opt", "点击可改用最近 10 天内某天的汇率", "历史汇率自上线起按日积累", "无记录"])
    ok(!src.includes(s), `旧下拉的痕迹已清：${s}`);
  {   // setup 的 return：模板用到的成员都必须登记（漏登记＝渲染崩溃）
    const lines = src.split("\n");
    const at = lines.findIndex(l => l.includes("stRateGrid, stRateLabel, stRateMonth"));
    ok(at > 0, "找到 setup return 里的登记行");
    let a = at; while (a > 0 && !/^ {4}return \{$/.test(lines[a])) a--;
    let b = at; while (b < lines.length - 1 && !/^ {4}\};?$/.test(lines[b])) b++;     // 收尾是「};」
    const ret = lines.slice(a, b + 1).join("\n");
    ok(/^ {4}return \{\n/.test(ret) && /\n {4}\};?$/.test(ret) && ret.split("\n").length < 120,
       "return 块截取正确（起于 return {、止于 }，没把后面的模板圈进来）");
    for (const n of ["stRateGrid", "stRateLabel", "stRateMonth", "stRateCanPrev", "stRateCanNext", "stRateShift",
                     "stToggleRatePicker", "stPickRateDay", "stRateBlur", "stRatePick"])
      ok(new RegExp(`\\b${n}\\b`).test(ret), `setup return 里登记了 ${n}`);
  }
  {   // 样式：浮层挂在汇率行、左缘对齐；不再右对齐到小胶囊（宽日历会伸出表单左缘）
    ok(css.includes(".st-rate-row { position: relative; }"), "汇率行是浮层的定位基准");
    const pop = css.match(/\.st-rate-pop \{[^}]*\}/)?.[0] || "";
    ok(/left: 0;/.test(pop) && !/right:/.test(pop), "浮层左缘对齐、不再右对齐", pop);
    ok(/width: min\(\d+px, 100%\)/.test(pop), "浮层宽度自适应（不超出表单）", pop);
    ok(!css.includes(".st-rate-opt"), "旧下拉样式已清");
    ok(!/\.st-rate-wrap \{[^}]*position: relative/.test(css), "胶囊不再自带定位（否则浮层会被拉回右对齐）");
    for (const s of [".st-cal-day.on", ".st-cal-day.carry", ".st-cal-day.off", ".st-cal-nav.off"])
      ok(css.includes(s), `样式含 ${s}`);
    ok(!/\.st-cal-(day|nav):disabled/.test(css), "样式不再依赖 :disabled（灰态走 .off 类，否则灰格样式失效）");
    ok(/workbench\.css\?v=\d{8}[a-z]/.test(idx) && /app\.js\?v=\d{8}[a-z]/.test(idx), "index.html 两个资源都带版本号");
  }
  {   // 「计算不动」：与 HEAD 逐字相同
    const headSrc = head("web/app.js");
    for (const n of ["stFetchRate", "stRatePayload", "stSync", "stPickRateDay"])
      ok(PARTS[n] === grabFrom(headSrc, MEMBERS[n]), `「计算不动」：${n} 与 HEAD 逐字相同`);
    ok(PARTS.todayISO === grabJsTop(headSrc, "function todayISO() {"), "「计算不动」：todayISO 与 HEAD 逐字相同");
    for (const rel of ["server/settlement/compute.py", "server/settlement/render.py", "server/engine/fx.py"])
      ok(read(join(ROOT, rel)) === head(rel), `「计算不动」：${rel} 与 HEAD 逐字相同`);
    const now = read(join(ROOT, "server/settlement/service.py")), old = head("server/settlement/service.py");
    // today_rate 已于 2026-12-09 改为锁定价口径（她定稿），行为由 server/_test_fx_lock.py 钉住，不再逐字比 HEAD
    for (const fn of ["def _apply_rate(", "def preview(", "def generate("])
      ok(grabTop(now, fn) === grabTop(old, fn), `「计算不动」：service ${fn.slice(4, -1)} 与 HEAD 逐字相同`);
  }
} catch (e) {
  fails.push(`${group} · 💥 ${e.message}`);
  console.log(`\n💥 ${e.message}`);
}

const passed = Math.max(total - fails.length, 0);
console.log(`\n${fails.length ? "❌" : "✅"} 汇率日历断言：${passed}/${total} 通过`);
for (const f of fails.slice(0, 40)) console.log("  - " + f);
process.exit(fails.length ? 1 : 0);
