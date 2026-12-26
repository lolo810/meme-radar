# 梗脉 Radar · Meme Radar

**追踪中文互联网热梗的诞生、扩散与衰退。**
Track how Chinese internet memes are born, spread, and fade.

在线演示 Live demo: https://meme.dudu02.us.ci

## 这个项目是什么

热搜每天都在变，但热搜 ≠ 梗。一个真正的梗有**固定载体**（一句句式、一个表情包、一个动作、一段文案模板），并且能**脱离原事件被反复套用**——考试、天气、赛事、新闻热搜再热，也不是梗。

梗脉 Radar 做的事：

1. 每天定时抓取抖音、贴吧、百度、头条等平台的热榜（B 站等拦机房 IP 的源，可由外部采集器经 `/api/ingest` 推送）
2. 用大模型按上面的判定标准提炼真梗，排除纯热搜
3. 给每个梗标注**阶段**（萌芽 · 扩散 · 爆发 · 衰退 · 经典）、**载体类型**、热度、中英双语解释和演变时间线
4. 以漂浮泡泡图展示：泡泡大小 = 热度，颜色 = 阶段；并提供全开放的公开 API

搭建本身不难——难的是判定标准和持续运营。这个仓库把整套东西开源，欢迎拿去改成你自己的梗追踪站，或者给它加数据源。

## 架构

一个 Cloudflare Worker 全包，没有服务器、没有 Docker、免费额度内运行：

- **前端**：内嵌在 Worker 里，零 CORS，中英双语切换
- **API**：同 Worker 提供，见下方接口列表
- **定时抓取**：Cron 北京时间 09:00 / 21:00 各一轮
- **存储**：Cloudflare KV 单键 `memes:latest`，上限 2000 条；量级再大时迁 D1
- **提炼**：任意 OpenAI 兼容接口的大模型（`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`）；没配 LLM 时降级为热榜直入库

## 快速开始

```bash
git clone https://github.com/lolo810/meme-radar.git
cd meme-radar
npx wrangler kv namespace create MEME_KV   # 把输出的 id 填进 wrangler.toml
npx wrangler secret put ADMIN_TOKEN        # 自定义管理密钥（触发抓取/录入用）
npx wrangler secret put LLM_BASE_URL       # 如 https://api.deepseek.com/v1
npx wrangler secret put LLM_API_KEY
npx wrangler secret put LLM_MODEL          # 如 deepseek-chat
npx wrangler deploy
```

不想装 wrangler：Cloudflare 控制台新建 Worker，把 `src/worker.js` 全文粘进去，
绑定 KV（变量名 `MEME_KV`）、加环境变量、加 Cron 触发器 `0 1 * * *` 和 `0 13 * * *` 即可。

> 注意：各数据源在 Cloudflare 出口 IP 上的可达性可能和本地不同。部署后先手动触发一次，
> 看返回的 `report` 字段，哪个源失败一目了然。单源失败不会拖垮整轮。

## 接口

| 接口 | 说明 |
|---|---|
| `GET /` | 前端页面（筛选、搜索、手动录入） |
| `GET /api/memes` | 梗列表，支持分页 `limit/offset`、筛选 `region/stage/carrier/q/since`、`sort=heat` |
| `GET /api/meme/{id}` | 单条梗详情 |
| `GET /api/stats` | 统计（总数、各阶段/载体分布） |
| `GET /api/docs` | API 文档 |
| `GET /api/health` | 健康检查 |
| `POST /api/trigger` | 手动触发一轮抓取+提炼（需 `ADMIN_TOKEN`） |
| `POST /api/add` | 手动录入（Header `Authorization: Bearer ADMIN_TOKEN`，JSON 至少含 `title`） |
| `POST /api/ingest` | 外部采集器推送原始条目（需 `ADMIN_TOKEN`） |
| `POST /api/seed` | 批量导入种子数据（需 `ADMIN_TOKEN`） |

公开接口 CORS 全开，5 分钟缓存。

## 数据模型

每条梗：`title_zh / title_en / platform / region / stage（萌芽·扩散·爆发·衰退·经典）/ carrier（载体类型）/ heat(0-100) / tags / summary / summary_en / origin / url / first_seen / updated / timeline[{date,event}]`

同名梗按标题归一化自动合并，更新阶段与热度。

## 路线图

- [ ] 更多数据源（微博/知乎/小红书等需自部署采集的源）
- [ ] 历史快照与热度曲线（每天另存 `memes:YYYY-MM-DD`）
- [ ] Telegram Bot 录入（webhook 转发到 `/api/add`，接口已就绪）
- [ ] 数据量增长后 KV → D1 迁移

## 参与

Issue、PR 都欢迎，尤其是：新数据源、判定标准改进、前端体验。
提 PR 前请确保 `node --check src/worker.js` 通过，且不要把任何密钥写进代码——密钥一律走 `wrangler secret`。

Search powered by [Exa](https://exa.ai) — Meme Radar is applying for Exa for Open Source sponsorship.

## 许可

[MIT](LICENSE)

数据源归各平台所有，本项目仅做聚合与提炼；使用时请遵守各平台条款。
