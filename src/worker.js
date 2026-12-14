// 梗脉 Radar · 纯 Cloudflare Worker（前端 + API + 定时抓取，一个 Worker 全包）
// 绑定：KV 命名空间 MEME_KV
// Secrets：LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / ADMIN_TOKEN（可选 DAILYHOT_BASE）

const KV_KEY = "memes:latest";
const MAX_MEMES = 2000;
const STAGES = ["萌芽", "扩散", "爆发", "衰退", "经典"];

const SEED = [
  {
    id: "seed-1", title: "示例梗：把热榜标题喂给大模型", platform: "本站", region: "国内",
    stage: "萌芽", heat: 42, tags: ["示例", "待更新"],
    summary: "这是内置示例数据。部署后访问 /api/trigger?token=你的密钥 触发第一次抓取，真实热梗会替换它；接口无数据时前端自动降级展示本条。",
    origin: "梗脉 Radar 初始化", url: "",
    first_seen: "2026-12-13", updated: "2026-12-13",
    timeline: [
      { date: "2026-12-13", event: "站点初始化，等待第一次定时抓取" },
      { date: "待定", event: "大模型识别出梗并生成演变时间线" },
    ],
  },
];

// ---------- 工具 ----------
const json = (data, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
    },
  });

const todayBJ = () =>
  new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

const normTitle = (s) => String(s || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

function authed(req, env) {
  if (!env.ADMIN_TOKEN) return false;
  const url = new URL(req.url);
  const t = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || url.searchParams.get("token");
  return t === env.ADMIN_TOKEN;
}

async function fetchText(url, headers = {}) {
  const r = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", ...headers },
    cf: { cacheTtl: 0 },
  });
  if (!r.ok) throw new Error(url + " -> " + r.status);
  return r.text();
}

const stripTags = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ").trim();

// ---------- 数据源（实测 2026-12-13：KYM/抖音/贴吧通，Reddit/B站/微博/知乎对机房 IP 403） ----------
async function srcKYM() {
  const xml = await fetchText("https://knowyourmeme.com/newsfeed.rss");
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const title = stripTags((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
    const link = stripTags((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
    const desc = stripTags((block.match(/<description>([\s\S]*?)<\/description>/) || [])[1]).slice(0, 200);
    if (title) items.push({ title, url: link, source: "Know Your Meme", region: "海外", heat: 0, desc });
    if (items.length >= 15) break;
  }
  return items;
}

async function srcDouyin() {
  const txt = await fetchText(
    "https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=6383",
    { referer: "https://www.douyin.com/" }
  );
  const data = JSON.parse(txt);
  const list = data?.data?.word_list || [];
  return list.slice(0, 30).map((w, i) => ({
    title: w.word, url: "https://www.douyin.com/search/" + encodeURIComponent(w.word || ""),
    source: "抖音热搜", region: "国内", heat: Number(w.hot_value) || 0, rank: i + 1, desc: "",
  })).filter((x) => x.title);
}

async function srcTieba() {
  const txt = await fetchText("https://tieba.baidu.com/hottopic/browse/topicList", {
    referer: "https://tieba.baidu.com/",
  });
  const data = JSON.parse(txt);
  const list = data?.data?.bang_topic?.topic_list || [];
  return list.slice(0, 30).map((t, i) => ({
    title: t.topic_name, url: t.topic_url || "",
    source: "贴吧热议", region: "国内", heat: Number(t.discuss_num) || 0, rank: i + 1,
    desc: stripTags(t.topic_desc || "").slice(0, 200),
  })).filter((x) => x.title);
}

async function srcBilibili() {
  const txt = await fetchText("https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all",
    { referer: "https://www.bilibili.com/" });
  const data = JSON.parse(txt);
  const list = data?.data?.list || [];
  return list.slice(0, 30).map((v, i) => ({
    title: v.title, url: "https://www.bilibili.com/video/" + (v.bvid || ""),
    source: "B站热门", region: "国内", heat: Number(v.stat?.view) || 0, rank: i + 1,
    desc: stripTags(v.desc || "").slice(0, 150),
  })).filter((x) => x.title);
}

async function srcBaidu() {
  const txt = await fetchText("https://top.baidu.com/api/board?platform=wise&tab=realtime",
    { referer: "https://top.baidu.com/" });
  const data = JSON.parse(txt);
  const out = [];
  const walk = (o) => {
    if (!o || typeof o !== "object" || out.length >= 30) return;
    if (o.word && o.url) out.push({
      title: o.word, url: o.url, source: "百度热搜", region: "国内",
      heat: Number(o.hotScore) || 0, rank: out.length + 1,
      desc: stripTags(o.desc || "").slice(0, 150),
    });
    for (const v of Object.values(o)) walk(v);
  };
  walk(data);
  return out;
}

async function srcToutiao() {
  const txt = await fetchText("https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc",
    { referer: "https://www.toutiao.com/" });
  const data = JSON.parse(txt);
  return (data.data || []).slice(0, 30).map((t, i) => ({
    title: t.Title, url: t.Url || "", source: "头条热榜", region: "国内",
    heat: Number(t.HotValue) || 0, rank: i + 1, desc: "",
  })).filter((x) => x.title);
}

// 可选：自部署 DailyHotApi 后填 DAILYHOT_BASE，如 https://hot.example.com
async function srcDailyHot(env) {
  if (!env.DAILYHOT_BASE) return [];
  const out = [];
  for (const [path, name] of [["bilibili", "B站热榜"], ["weibo", "微博热搜"], ["zhihu", "知乎热榜"]]) {
    try {
      const data = JSON.parse(await fetchText(env.DAILYHOT_BASE.replace(/\/$/, "") + "/" + path));
      for (const it of (data.data || []).slice(0, 15)) {
        if (it.title) out.push({
          title: it.title, url: it.url || it.mobileUrl || "", source: name,
          region: "国内", heat: Number(it.hot) || 0, desc: stripTags(it.desc || "").slice(0, 200),
        });
      }
    } catch (e) { /* 单源失败不拖垮整轮 */ }
  }
  return out;
}

async function collect(env) {
  const settled = await Promise.allSettled([srcKYM(), srcDouyin(), srcTieba(), srcBilibili(), srcBaidu(), srcToutiao(), srcDailyHot(env)]);
  const items = [], report = [];
  const names = ["KnowYourMeme", "抖音", "贴吧", "B站", "百度", "头条", "DailyHot"];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") { items.push(...s.value); report.push(names[i] + ":" + s.value.length); }
    else report.push(names[i] + ":失败(" + String(s.reason).slice(0, 80) + ")");
  });
  // 按标题去重，保留热度高者
  const map = new Map();
  for (const it of items) {
    const k = normTitle(it.title);
    if (k && (!map.has(k) || it.heat > map.get(k).heat)) map.set(k, it);
  }
  return { items: [...map.values()], report };
}

// ---------- 大模型：从热榜里挑真梗 + 生成演变线 ----------
async function llmExtract(env, items, existingTitles) {
  if (!env.LLM_API_KEY || !env.LLM_BASE_URL) return null;
  const payload = items.slice(0, 60).map((it, i) =>
    (i + 1) + ". [" + it.source + "] " + it.title + (it.desc ? " —— " + it.desc : "")
  ).join("\n");
  const prompt =
    "你是网络热梗研究员，今天是 " + todayBJ() + "。下面是今天各平台热榜条目。任务：\n" +
    "1. 严格区分热搜和梗。热搜是事件/话题（考试、天气、赛事结果、明星新闻、政策），看完就完，不是梗，一律不要。" +
    "梗必须同时满足三条：(a) 有固定载体——一句可套用的话、一个句式、表情包、动作、文案模板；" +
    "(b) 脱离原事件、换个场景还能反复用、被二创；(c) 不是一次性新闻热度。" +
    "B站热门视频标题里常藏梗（标题里的怪话、谐音、口头禅就是载体），注意挖。例子：我的刀盾呢、比比拉布、白菜对我笑——这种大家挂嘴边、换场景能套的话就是梗。判断口诀：能不能换个场景再用一次？没有固定说法/图的，pass。考试话题、吐槽话题本身不是梗，" +
    "除非其中冒出了具体句式（那时 title 写句式本身，不写话题名）。title 必须是梗名，不能是热搜标题原样照抄。\n" +
    "2. 已在追踪列表里的梗（见下）如果再次出现且仍符合上面的梗标准，保留并更新热度与阶段；不符合标准的不要保留。\n" +
    "3. 每条输出：title（梗名原文，简洁）、title_zh（中文译名，国内梗与 title 相同）、title_en（英文译名，海外梗与 title 相同）、" +
    "platform（主要平台）、region（国内/海外）、carrier（载体类型：句式/表情包/动作/文案模板/人物/口头禅）、stage（萌芽/扩散/爆发/衰退/经典，按传播范围判断）、" +
    "heat（0-100 相对热度）、tags（2-4个中文标签）、summary（中文一句话讲清这个梗是什么、为什么好笑/好用，60字内，海外梗也要用中文讲）、" +
    "summary_en（same explanation in one English sentence, for Chinese memes too）、origin（出处一句话，中文）、" +
    "timeline（2-4个节点 {date,event}，event 用中文，date 用 YYYY-MM-DD 或「近日/本周」，描述从诞生到现在的演变，不确定的写「约」）、source_index（对应上面条目编号）。\n" +
    "已追踪：" + (existingTitles.join("、") || "无") + "\n" +
    "只输出 JSON 数组，不要任何解释文字，字符串值里不要用英文双引号。最多 12 条，宁缺毋滥，凑数不如少给，没有真梗就输出 []。\n\n热榜条目：\n" + payload;

  const r = await fetch(env.LLM_BASE_URL.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.LLM_API_KEY },
    body: JSON.stringify({
      model: env.LLM_MODEL || "deepseek-chat",
      temperature: 0.3,
      max_tokens: 3200,
      messages: [{ role: "user", content: prompt }],
      // NVIDIA 上的推理模型默认长思考，会把 max_tokens 烧光或超时；关掉思考
      ...(env.LLM_BASE_URL.includes("nvidia.com")
        ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    }),
  });
  if (!r.ok) throw new Error("LLM " + r.status + " " + (await r.text()).slice(0, 200));
  const data = await r.json();
  const text = data?.choices?.[0]?.message?.content || "";
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) throw new Error("LLM 未返回 JSON 数组");
  try {
    const arr = JSON.parse(m[0]);
    if (Array.isArray(arr)) return arr;
  } catch { /* 落到逐条抢救解析 */ }
  // 抢救：逐个抽取顶层对象分别解析，坏的跳过（模型偶尔写坏一处引号）
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < m[0].length; i++) {
    const c = m[0][i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        try { out.push(JSON.parse(m[0].slice(start, i + 1))); } catch { /* 跳过坏对象 */ }
        start = -1;
      }
    }
  }
  if (!out.length) throw new Error("LLM JSON 无法解析");
  return out;
}

// 无 LLM 时的降级：热榜条目直接入库为「萌芽」候选，站点先有数据
function fallbackExtract(items) {
  return items.slice(0, 20).map((it, i) => ({
    title: it.title, platform: it.source, region: it.region, stage: "萌芽",
    heat: Math.max(10, 90 - i * 4), tags: ["热榜候选"],
    summary: it.desc || "来自" + it.source + "热榜的候选条目，大模型下一轮会判断它是不是梗。",
    origin: it.source, timeline: [{ date: todayBJ(), event: "登上" + it.source }],
    source_index: items.indexOf(it) + 1,
  }));
}

// ---------- 合并入库 ----------
async function loadMemes(env) {
  try {
    const raw = await env.MEME_KV.get(KV_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function merge(existing, extracted, items) {
  const today = todayBJ();
  const keyOf = (t) => normTitle(t).slice(0, 40);
  const byKey = new Map();
  for (const m of existing) if (!byKey.has(keyOf(m.title))) byKey.set(keyOf(m.title), m);
  let added = 0, updated = 0;
  for (const e of extracted) {
    if (!e || !e.title) continue;
    const src = items[(Number(e.source_index) || 0) - 1] || {};
    const key = keyOf(e.title);
    const old = byKey.get(key);
    const clean = {
      title: String(e.title).slice(0, 80),
      title_zh: String(e.title_zh || e.title).slice(0, 60),
      title_en: String(e.title_en || e.title).slice(0, 80),
      summary_en: String(e.summary_en || "").slice(0, 300),
      platform: String(e.platform || src.source || "").slice(0, 30),
      carrier: String(e.carrier || "").slice(0, 12),
      region: e.region === "海外" ? "海外" : "国内",
      stage: STAGES.includes(e.stage) ? e.stage : "萌芽",
      heat: Math.min(100, Math.max(0, Number(e.heat) || 0)),
      tags: (Array.isArray(e.tags) ? e.tags : []).slice(0, 4).map((t) => String(t).slice(0, 16)),
      summary: String(e.summary || "").slice(0, 300),
      origin: String(e.origin || "").slice(0, 120),
      url: src.url || "",
      timeline: (Array.isArray(e.timeline) ? e.timeline : []).slice(0, 6)
        .map((n) => ({ date: String(n.date || "").slice(0, 20), event: String(n.event || "").slice(0, 160) }))
        .filter((n) => n.event),
    };
    if (old) {
      Object.assign(old, clean, { updated: today });
      if (!old.timeline?.length) old.timeline = clean.timeline;
      updated++;
    } else {
      byKey.set(key, { id: "m-" + today + "-" + key.slice(0, 24), ...clean, first_seen: today, updated: today });
      added++;
    }
  }
  const all = [...byKey.values()]
    .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || b.heat - a.heat)
    .slice(0, MAX_MEMES);
  return { all, added, updated };
}

async function runPipeline(env, extraItems) {
  const collected = await collect(env);
  const items = [...(extraItems || []), ...collected.items];
  const report = [...(extraItems?.length ? ["外部推送:" + extraItems.length] : []), ...collected.report];
  if (!items.length) return { ok: false, report, error: "所有数据源都失败，未写入" };
  let existing = await loadMemes(env);
  let extracted, mode = "llm";
  try {
    extracted = await llmExtract(env, items, existing.map((m) => m.title));
    if (extracted === null) { extracted = fallbackExtract(items); mode = "fallback(未配LLM)"; }
  } catch (e) {
    extracted = fallbackExtract(items);
    mode = "fallback(LLM失败:" + String(e).slice(0, 100) + ")";
  }
  // LLM 成功时清掉旧的降级候选条目，站点只留真梗
  if (mode === "llm") existing = existing.filter((m) => !(m.tags || []).includes("热榜候选"));
  const { all, added, updated } = merge(existing, extracted, items);
  await env.MEME_KV.put(KV_KEY, JSON.stringify(all));
  return { ok: true, mode, report, collected: items.length, extracted: extracted.length, added, updated, total: all.length, date: todayBJ() };
}

// ---------- 前端：首页漂浮梗泡，点开看细节 ----------
const HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>梗脉 Radar · 热梗演变追踪</title>
<style>
:root{--bg:#0d0d12;--card:#17171f;--line:#2c2c3a;--txt:#f5f3ff;--dim:#a7a3c0;--acc:#c6ff3e;--acc2:#ff4fd8}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden}
body{background:radial-gradient(900px 500px at 15% -10%,rgba(255,79,216,.22),transparent 60%),radial-gradient(900px 500px at 90% 0%,rgba(0,229,255,.18),transparent 60%),radial-gradient(700px 500px at 50% 110%,rgba(198,255,62,.12),transparent 60%),var(--bg);color:var(--txt);
 font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:10px;padding:12px 16px 6px;flex-wrap:wrap;z-index:3}
h1{margin:0;font-size:30px;font-weight:900;font-style:italic;letter-spacing:-.02em;transform:rotate(-1.5deg)}h1 span{color:var(--acc);text-shadow:2px 2px 0 var(--acc2)}
.sub{color:var(--dim);font-size:13px}
.bar{display:flex;gap:7px;flex-wrap:wrap;padding:4px 16px 10px;z-index:3}
button,input{background:rgba(20,27,41,.85);color:var(--txt);border:1px solid var(--line);
 border-radius:999px;padding:6px 14px;font-size:13.5px;cursor:pointer}
button.on{background:var(--acc);color:#111;border-color:#111;font-weight:800;box-shadow:2px 2px 0 var(--acc2);transform:rotate(-1deg)}
input{cursor:text;border-radius:10px;min-width:130px;flex:0 1 200px}
#stage{position:relative;flex:1;overflow-y:auto;overflow-x:hidden;touch-action:manipulation;padding:2px 14px 44px}
.zones{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;align-items:start}
.zone{border:1.5px solid var(--line);border-radius:20px;padding:12px 14px 16px;background:rgba(23,23,31,.72);backdrop-filter:blur(6px)}
.zone h4{display:inline-block;margin:0 0 12px;padding:2px 12px;border-radius:999px;background:var(--zc);color:#111;font-size:13px;font-weight:900;letter-spacing:.1em;transform:rotate(-1.2deg);box-shadow:2px 2px 0 rgba(0,0,0,.55)}
.zone h4 i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;background:var(--zc)}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.bubble{position:relative;border-radius:999px;display:inline-flex;align-items:center;gap:6px;padding:7px 13px;cursor:pointer;user-select:none;-webkit-user-select:none;white-space:nowrap;background:linear-gradient(180deg,rgba(255,255,255,.09),rgba(255,255,255,.02)),var(--fill);border:1.5px solid var(--ring);box-shadow:2px 2px 0 var(--ring);transition:transform .15s ease,box-shadow .15s ease;will-change:transform}
.bubble:hover,.bubble:active{transform:scale(1.06);box-shadow:0 4px 16px -4px var(--ring);z-index:2}
.bubble b{font-weight:600;line-height:1.3;pointer-events:none}
.bubble small{color:var(--dim);font-weight:400;pointer-events:none;font-size:11px}
.ticker{overflow:hidden;white-space:nowrap;border-block:1.5px solid var(--line);padding:3px 0;font-size:12px;font-weight:800;letter-spacing:.18em;color:var(--dim)}
.ticker span{display:inline-block;animation:tick 22s linear infinite}
@keyframes tick{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.hint{position:absolute;left:0;right:0;bottom:10px;text-align:center;color:var(--dim);
 font-size:12.5px;pointer-events:none;z-index:2}
.empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dim)}
dialog{background:var(--card);color:var(--txt);border:1px solid var(--line);border-radius:16px;
 width:min(480px,94vw);max-height:86dvh;overflow:auto;padding:20px}
dialog::backdrop{background:rgba(0,0,0,.6)}
dialog h3{margin:0 28px 4px 0;font-size:21px;line-height:1.35}
.orig{color:var(--dim);font-size:13.5px;margin-bottom:8px}
.meta{color:var(--dim);font-size:12.5px;display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.stage{color:#141414;background:var(--acc2);border-radius:6px;padding:0 7px;font-weight:700}
.heat{height:6px;background:#0b0f17;border-radius:3px;overflow:hidden;margin:8px 0}
.heat i{display:block;height:100%;background:linear-gradient(90deg,var(--acc2),var(--acc))}
.tag{border:1px solid var(--line);border-radius:999px;padding:0 8px;font-size:12px;color:var(--dim)}
.tl{margin:12px 0 0;padding:0 0 0 14px;border-left:2px solid var(--line);list-style:none}
.tl li{position:relative;padding:2px 0 7px;color:var(--dim);font-size:13.5px}
.tl li:before{content:"";position:absolute;left:-19px;top:9px;width:8px;height:8px;border-radius:50%;background:var(--acc)}
.tl b{color:var(--txt);font-weight:600}
a{color:var(--acc);text-decoration:none}
.x{position:absolute;top:10px;right:12px;border:none;background:none;font-size:20px;color:var(--dim);padding:4px 8px}
dialog input,dialog textarea{width:100%;margin:6px 0;border-radius:10px;background:#0b0f17;
 border:1px solid var(--line);color:var(--txt);padding:9px;cursor:text}
</style></head><body>
<header><h1>梗脉 <span>Radar</span></h1><span class="sub" id="stat">加载中…</span></header>
<div class="ticker"><span id="tickerTxt">梗脉 RADAR · 热梗演变追踪 · MEME PULSE · 谁在玩梗 · 梗从哪来 · 又传到哪去 · </span></div>
<div class="bar">
<button data-f="all" class="on">全部</button><button data-f="国内">国内</button><button data-f="海外">海外</button>
<button data-f="爆发">爆发期</button><button data-f="萌芽">新萌芽</button>
<input id="q" placeholder="搜梗">
<button id="langBtn">EN</button>
<button id="addBtn">+ 录入</button>
</div>
<div id="stage"><div class="empty">加载中…</div><div class="hint">按阶段分区 · 字越大越火 · 点一个梗看它的来历和演变 · <a href="/api/docs">API</a></div></div>

<dialog id="detail"><button class="x" id="dClose">✕</button><div id="dBody"></div></dialog>
<dialog id="dlg"><h3>手动录入新梗</h3>
<input id="fTitle" placeholder="梗名（必填）"><input id="fPlatform" placeholder="平台，如 抖音">
<textarea id="fSummary" rows="3" placeholder="一句话讲清这个梗"></textarea>
<input id="fToken" type="password" placeholder="管理密钥">
<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
<button id="fCancel">取消</button><button id="fOk" class="on">提交</button></div></dialog>

<script>
var MEMES=[],FILTER="all",Q="",LANG="zh",BUBBLES=[],RAF=null;
var COLORS={"萌芽":"#3effa8","扩散":"#00e5ff","爆发":"#ff4fd8","衰退":"#8b93a7","经典":"#ffe93e"};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){
  return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function titleOf(m){return LANG==="en"?(m.title_en||m.title):(m.title_zh||m.title)}
function filtered(){
  return MEMES.filter(function(m){
    if(FILTER==="国内"||FILTER==="海外"){if(m.region!==FILTER)return false}
    else if(FILTER!=="all"&&m.stage!==FILTER)return false;
    if(Q&&((m.title+" "+(m.title_zh||"")+" "+(m.title_en||"")+" "+(m.tags||[]).join(" "))
      .toLowerCase().indexOf(Q)<0))return false;
    return true;
  });
}
function render(){
  var stage=document.getElementById("stage");
  stage.querySelectorAll(".zones,.empty").forEach(function(e){e.remove()});
  BUBBLES=[];
  var list=filtered().slice().sort(function(a,b){return (Number(b.heat)||0)-(Number(a.heat)||0)});
  if(!list.length){
    var d=document.createElement("div");d.className="empty";
    d.textContent="暂无梗，等下一轮抓取";stage.appendChild(d);return;
  }
  var CAP=160, shown=list.slice(0,CAP);
  var order=["爆发","扩散","萌芽","经典","衰退"];
  var wrap=document.createElement("div");wrap.className="zones";
  order.forEach(function(st){
    var items=shown.filter(function(m){return m.stage===st});
    if(!items.length)return;
    var zone=document.createElement("section");zone.className="zone";
    zone.style.setProperty("--zc",COLORS[st]);
    var h=document.createElement("h4");
    h.innerHTML="<i></i>"+esc(st)+"期 · "+items.length;
    zone.appendChild(h);
    var chips=document.createElement("div");chips.className="chips";
    items.forEach(function(m){
      var heat=Math.max(20,Math.min(100,Number(m.heat)||40));
      var fs=12.5+(heat-20)/80*5.5;               // 12.5~18px，热度只影响字号
      var el=document.createElement("span");
      el.className="bubble";
      var color=COLORS[m.stage]||"#4db2ff";
      el.style.setProperty("--ring",color+"99");
      el.style.setProperty("--fill",color+"1f");
      el.innerHTML="<b style='font-size:"+fs.toFixed(1)+"px'>"+esc(titleOf(m))
        +"</b><small>"+heat+"</small>";
      el.title=titleOf(m);
      el.onclick=function(){showDetail(m)};
      chips.appendChild(el);
      BUBBLES.push({el:el,ph:Math.random()*6.28,amp:1.5+Math.random()*1.8,rot:(Math.random()*3-1.5).toFixed(2),
        sp:0.35+Math.random()*0.3});
    });
    zone.appendChild(chips);wrap.appendChild(zone);
  });
  stage.appendChild(wrap);
  if(list.length>CAP){
    var more=document.createElement("div");
    more.style.cssText="text-align:center;color:var(--dim);font-size:12.5px;padding:14px";
    more.textContent="共 "+list.length+" 个梗，先显示最热的 "+CAP+" 个，用搜索或筛选找其他的";
    stage.appendChild(more);
  }
  if(!RAF)tick();
}
function tick(){
  var t=Date.now()/1000;
  BUBBLES.forEach(function(b){
    var dx=Math.sin(t*b.sp+b.ph)*b.amp;
    var dy=Math.cos(t*b.sp*0.85+b.ph)*b.amp;
    b.el.style.transform="translate("+dx.toFixed(2)+"px,"+dy.toFixed(2)+"px) rotate("+b.rot+"deg)";
  });
  RAF=requestAnimationFrame(tick);
}
function showDetail(m){
  var title=titleOf(m);
  var orig=(m.title&&m.title!==title)?'<div class="orig">'+esc(m.title)+"</div>":"";
  var summary=LANG==="en"?(m.summary_en||m.summary):m.summary;
  var other=LANG==="en"?m.summary:(m.summary_en||"");
  var tl=(m.timeline||[]).map(function(n){
    return "<li><b>"+esc(n.date)+"</b> "+esc(n.event)+"</li>"}).join("");
  var tags=(m.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+"</span>"}).join(" ");
  var link=m.url?' · <a href="'+esc(m.url)+'" target="_blank" rel="noopener">来源</a>':"";
  document.getElementById("dBody").innerHTML=
    "<h3>"+esc(title)+"</h3>"+orig
    +'<div class="meta"><span class="stage">'+esc(m.stage)+"</span><span>"+esc(m.region)+"</span>"
    +(m.carrier?"<span>"+esc(m.carrier)+"</span>":"")+"<span>"+esc(m.platform)
    +"</span><span>首见 "+esc(m.first_seen)+"</span>"+link+"</div>"
    +'<div class="heat"><i style="width:'+Math.min(100,Number(m.heat)||0)+'%"></i></div>'
    +"<p>"+esc(summary)+"</p>"
    +(other&&other!==summary?'<p style="color:var(--dim);font-size:13.5px">'+esc(other)+"</p>":"")
    +(m.origin?'<p style="color:var(--dim);font-size:13px">出处：'+esc(m.origin)+"</p>":"")
    +"<div>"+tags+"</div>"
    +(tl?'<ul class="tl">'+tl+"</ul>":"");
  document.getElementById("detail").showModal();
}
document.getElementById("dClose").onclick=function(){
  document.getElementById("detail").close()};
document.querySelectorAll("[data-f]").forEach(function(b){b.onclick=function(){
  document.querySelectorAll("[data-f]").forEach(function(x){x.classList.remove("on")});
  b.classList.add("on");FILTER=b.dataset.f;render();
}});
document.getElementById("q").oninput=function(e){
  Q=e.target.value.trim().toLowerCase();render()};
document.getElementById("langBtn").onclick=function(){
  LANG=LANG==="zh"?"en":"zh";
  this.textContent=LANG==="zh"?"EN":"中文";
  render();
};
var dlg=document.getElementById("dlg");
document.getElementById("addBtn").onclick=function(){dlg.showModal()};
document.getElementById("fCancel").onclick=function(){dlg.close()};
document.getElementById("fOk").onclick=function(){
  var body={title:document.getElementById("fTitle").value,
    platform:document.getElementById("fPlatform").value,
    summary:document.getElementById("fSummary").value};
  fetch("/api/add",{method:"POST",headers:{"content-type":"application/json",
    authorization:"Bearer "+document.getElementById("fToken").value},
    body:JSON.stringify(body)})
  .then(function(r){return r.json()}).then(function(d){
    if(d.ok){dlg.close();load()}else alert("失败："+(d.error||"未知错误"));
  }).catch(function(e){alert("失败："+e)});
};
function load(){
  fetch("/api/memes").then(function(r){return r.json()}).then(function(d){
    MEMES=d.memes||[];
    document.getElementById("stat").textContent=
      "追踪中 "+MEMES.length+" 个梗"+(d.seed?"（示例）":"")+" · 每天 9:00 / 21:00 更新";
    render();
  }).catch(function(){
    document.getElementById("stat").textContent="接口请求失败"});
}
var rsz;window.onresize=function(){clearTimeout(rsz);rsz=setTimeout(render,250)};
load();
</script></body></html>`;



const API_DOCS = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>梗脉 Radar API</title>
<style>
body{background:#0b0f17;color:#e8eefc;font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
 max-width:820px;margin:auto;padding:28px 20px 60px}
h1 span{color:#ffb020}h2{margin-top:34px;font-size:19px}
code{background:#141b29;border:1px solid #24314a;border-radius:6px;padding:1px 7px;font-size:13.5px}
pre{background:#141b29;border:1px solid #24314a;border-radius:12px;padding:14px;overflow:auto;font-size:13px}
a{color:#ffb020}.dim{color:#93a4c4}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #24314a;padding:6px 10px;text-align:left;font-size:14px}
</style></head><body>
<h1>梗脉 <span>Radar</span> API</h1>
<p>免费公开接口，无需密钥，支持跨域（CORS）。数据每天北京时间 9:00 / 21:00 更新，
收录的是能反复套用的真梗（句式、表情包、动作、文案模板），不是热搜新闻。
请合理调用，响应带 5 分钟缓存。</p>

<h2>梗列表</h2>
<pre>GET /api/memes?limit=50&amp;offset=0&amp;region=国内&amp;stage=爆发&amp;carrier=句式&amp;q=关键词&amp;since=2026-12-01&amp;sort=heat</pre>
<table>
<tr><th>参数</th><th>说明</th></tr>
<tr><td><code>limit</code></td><td>每页条数，默认 100，最大 500</td></tr>
<tr><td><code>offset</code></td><td>偏移量，分页用</td></tr>
<tr><td><code>region</code></td><td>国内 / 海外</td></tr>
<tr><td><code>stage</code></td><td>萌芽 / 扩散 / 爆发 / 衰退 / 经典</td></tr>
<tr><td><code>carrier</code></td><td>句式 / 表情包 / 动作 / 文案模板 / 人物 / 口头禅</td></tr>
<tr><td><code>q</code></td><td>关键词（中英文梗名、标签）</td></tr>
<tr><td><code>since</code></td><td>只看某日期后更新的，YYYY-MM-DD</td></tr>
<tr><td><code>sort</code></td><td><code>heat</code> 按热度，默认按更新时间</td></tr>
</table>
<pre>curl "https://meme.dudu02.us.ci/api/memes?region=海外&amp;limit=5"</pre>

<h2>单个梗</h2>
<pre>GET /api/meme/{id}</pre>

<h2>统计</h2>
<pre>GET /api/stats</pre>

<h2>返回字段</h2>
<pre>{
  "id": "m-2026-12-13-...",
  "title": "梗名原文", "title_zh": "中文译名", "title_en": "English name",
  "region": "国内|海外", "carrier": "句式", "platform": "抖音热搜",
  "stage": "萌芽|扩散|爆发|衰退|经典", "heat": 0-100,
  "tags": ["..."], "summary": "中文一句话解释",
  "summary_en": "One-line English explanation",
  "origin": "出处", "url": "来源链接",
  "first_seen": "2026-12-13", "updated": "2026-12-13",
  "timeline": [{"date": "...", "event": "演变节点"}]
}</pre>
<p class="dim">列表接口返回 { memes, total, limit, offset }。增量抓取建议用 since + 分页，
或每天拉一次 sort=heat 的前 100。</p>
<p><a href="/">← 回首页</a></p>
</body></html>`;


// ---------- 路由 ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/index.html") {
      return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (req.method === "OPTIONS" && path.startsWith("/api/")) return json({ ok: true });
    if (path === "/api/health") return json({ ok: true, date: todayBJ(), llm: !!env.LLM_API_KEY });
    if (path === "/api/docs") {
      return new Response(API_DOCS, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (path === "/api/memes" || path === "/api/stats" || path.startsWith("/api/meme/")) {
      const all = await loadMemes(env);
      const memes = all.length ? all : SEED;
      if (path === "/api/stats") {
        const count = (k) => memes.reduce((a, m) => (a[m[k] || "未知"] = (a[m[k] || "未知"] || 0) + 1, a), {});
        return json({ total: memes.length, seed: !all.length,
          by_region: count("region"), by_stage: count("stage"), by_carrier: count("carrier"),
          updated: memes.map((m) => m.updated).sort().pop() || null },
          200, "public, max-age=300");
      }
      if (path.startsWith("/api/meme/")) {
        const id = decodeURIComponent(path.slice("/api/meme/".length));
        const meme = memes.find((m) => m.id === id);
        return meme ? json({ meme }, 200, "public, max-age=300")
                    : json({ ok: false, error: "not found" }, 404);
      }
      // /api/memes?limit=50&offset=0&region=国内&stage=爆发&carrier=句式&q=关键词&since=2026-12-01&sort=heat|updated
      const q = url.searchParams;
      let list = memes.filter((m) =>
        (!q.get("region") || m.region === q.get("region")) &&
        (!q.get("stage") || m.stage === q.get("stage")) &&
        (!q.get("carrier") || m.carrier === q.get("carrier")) &&
        (!q.get("since") || (m.updated || "") >= q.get("since")) &&
        (!q.get("q") || (m.title + " " + (m.title_zh || "") + " " + (m.title_en || "") + " " +
          (m.tags || []).join(" ")).toLowerCase().includes(q.get("q").toLowerCase())));
      if (q.get("sort") === "heat") list = [...list].sort((a, b) => b.heat - a.heat);
      const total = list.length;
      const limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 100));
      const offset = Math.max(0, Number(q.get("offset")) || 0);
      return json({ memes: list.slice(offset, offset + limit), total, limit, offset,
        seed: !all.length }, 200, "public, max-age=300");
    }
    if (path === "/api/ingest" && req.method === "POST") {
      if (!authed(req, env)) return json({ ok: false, error: "需要 ADMIN_TOKEN" }, 401);
      const body = await req.json().catch(() => ({}));
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 80)
        .filter((x) => x && x.title)
        .map((x) => ({ title: String(x.title).slice(0, 120), url: String(x.url || ""),
          source: String(x.source || "外部"), region: x.region === "海外" ? "海外" : "国内",
          heat: Number(x.heat) || 0, desc: String(x.desc || "").slice(0, 200) }));
      return json(await runPipeline(env, items));
    }
    if (path === "/api/seed" && req.method === "POST") {
      if (!authed(req, env)) return json({ ok: false, error: "需要 ADMIN_TOKEN" }, 401);
      const body = await req.json().catch(() => ({}));
      const memes = (Array.isArray(body.memes) ? body.memes : []).slice(0, 60).filter((x) => x && x.title);
      const existing = await loadMemes(env);
      const { all, added, updated } = merge(existing, memes, []);
      await env.MEME_KV.put(KV_KEY, JSON.stringify(all));
      return json({ ok: true, added, updated, total: all.length });
    }
    if (path === "/api/trigger") {
      if (!authed(req, env)) return json({ ok: false, error: "需要 ADMIN_TOKEN" }, 401);
      try { return json(await runPipeline(env)); }
      catch (e) { return json({ ok: false, error: String(e).slice(0, 300) }, 500); }
    }
    if (path === "/api/add" && req.method === "POST") {
      if (!authed(req, env)) return json({ ok: false, error: "需要 ADMIN_TOKEN" }, 401);
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "JSON 格式错误" }, 400); }
      if (!body.title) return json({ ok: false, error: "title 必填" }, 400);
      const existing = await loadMemes(env);
      const { all, added, updated } = merge(existing, [{
        title: body.title, platform: body.platform || "手动录入",
        region: body.region, stage: body.stage || "萌芽", heat: body.heat ?? 50,
        tags: body.tags || ["手动录入"], summary: body.summary || "",
        origin: body.origin || "手动录入",
        timeline: body.timeline || [{ date: todayBJ(), event: "手动录入本站" }],
      }], []);
      await env.MEME_KV.put(KV_KEY, JSON.stringify(all));
      return json({ ok: true, added, updated, total: all.length });
    }
    return json({ ok: false, error: "not found" }, 404);
  },

  // Cron：wrangler.toml 里配，每天北京时间 09:00 / 21:00 各跑一次
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runPipeline(env));
  },
};
