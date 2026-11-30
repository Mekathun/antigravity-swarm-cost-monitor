# 更新日志 / Changelog

## v1.3.0 (2026-11-30)

> 自 GitHub 上个版本 [`75f9af5`](https://github.com/Mekathun/antigravity-swarm-cost-monitor/commit/75f9af5)（v1.2.0）以来新增与优化内容（按大白话整理）。
> Highlights in v1.3.0 since [`75f9af5`](https://github.com/Mekathun/antigravity-swarm-cost-monitor/commit/75f9af5) (v1.2.0), written in plain language.

### 简体中文

- **新增「常规花费」首页 & 周额醒目展示**：不再只盯着多 Agent Swarm。现在打开插件默认就能看到所有普通对话和 Swarm 的总花销、当前对话花费，并把 **当前会话估算周额** 和 **本周官方实际已烧掉的周额百分比** 直接高亮显示在最上方数字旁。
- **Swarm 默认切到「此轮 + 额度 %」，长列表自动折叠**：打开 Swarm 花费默认直接看「当前这一轮」烧了多少额度、Leader 和子代理各占多少；切到「全部」看整场历史时，只重点展示前 10 个高消耗 Worker，第 11 个起自动收进「其他」折叠卡，点一下就能展开/收起（圆环图与图例也同步收拢）。
- **新增历史轮次选择器 & 跨轮对比**：除了左右翻页箭头，现在可以直接下拉滚动选任意历史对话轮，支持按「最新」或「消耗最高」排序，并标出每一轮占整场 Swarm 总消耗的百分比。
- **额度估算更准、告别乱跳**：
  - 按实际 Gemini 4 API 定价档位重写权重（修正此前 `Hydrogen` 低估约 4～5 倍、`Carbon` 价位倒挂的问题，并将缓存命中系数 `α` 从 `0.25` 调到 `0.1`）。
  - 锁定官方快照平台期与贝叶斯先验平滑，彻底解决「每 5 秒数值抖一下」和「切小号或新号后老项目虚高飙到 350%」的问题。
  - 收紧重置时间容差至 2 分钟并识别剩余额度回升，防止把相近时间点切换过的另一个账号花费串算到当前账号里。
- **新增「额度消耗历史」走势图**：支持切换 `5h` / `24h` / `7天` / `5h 周期` 非线性时间轴，把官方真实掉额快照与本地计算曲线合在一张图里看。
- **到处都能直接看到「缓存命中率」**：Swarm 里每一个子 Worker 卡片、多模型拆解、常规会话列表、模型排行、历史轮选择器都直接加上了绿 / 黄 / 红缓存命中率标签，也支持按命中率给 Worker 排序，一眼揪出缓存失效烧钱的节点。
- **默认屏蔽 Claude / GPT 价格干扰 & 顺手梳理界面**：顶部增加「显示 Claude and GPT 花费」开关（默认不勾选），所有分段切换按钮统一按「额度 → 费用 → Token → 调用」排列，删掉多余无用进度条。
- **低缓存一键筛查、JSON 导出 & 性能/测试加固**：Swarm 详情加入「低缓存 `<50%`」快速过滤按钮，右上角支持一键导出当前面板完整 JSON 快照；后端增加额度校准短缓存，减少并发接口重复扫描，并新增零依赖 `node --test` 自动化回归测试。

---

### English

- **General Spend Home Tab & Prominent Weekly Quota Burn**: Cost tracking is no longer limited to Swarms. You now get a unified view of both regular chats and Swarms, with **current session estimated weekly quota %** and **official weekly quota burned %** displayed right next to total spend at the top.
- **Swarm Defaults to "This Round + Quota %", with Top-10 Folding in "All" Mode**: The Swarm tab now opens directly on the live round in Quota % mode. When switching to **All**, only the top 10 Workers are shown upfront (both in the list and the donut chart/legend), while the rest collapse cleanly into an expandable **"Others"** summary row.
- **Scrollable Round Picker & Per-Round Share**: Alongside prev/next arrows, you can now open a scrollable round selector, sort by **Recent** or **Top burn**, and see how much of the entire Swarm each round consumed.
- **Accurate, Jitter-Free Quota Estimation**:
  - Updated Gemini 4 weights to match public tier pricing (fixing a 4–5× underestimate on `Gemini 4 Hydrogen`, fixing inverted `Carbon` pricing, and tuning cache coefficient `α` from `0.25` to `0.1`).
  - Anchored calibration to unchanged official snapshot plateaus with Bayesian prior smoothing—eliminating 5-second jitter and `350%` spikes right after switching accounts.
  - Tightened reset window matching to 2 minutes and split segments on upward quota jumps so two accounts with close reset times never bleed spend into each other.
- **Quota Burn History Chart**: Added `5h`, `24h`, `7d`, and non-linear `5h Cycles` views combining live official quota drop snapshots with calibrated history.
- **Cache Hit Rate Everywhere**: Color-coded cache hit badges (`≥ 80%` green, `50–80%` amber, `< 50%` red) now appear on every Swarm Worker card, per-model breakdown, round picker, general session card, and model distribution row, plus a **By cache hit** Worker sorter.
- **Cleaner Layout & Optional Claude/GPT Toggle**: Claude & GPT spend stays hidden unless toggled on at the top, metric switchers consistently follow **Quota → Cost → Tokens → Calls**, and redundant bars were removed.
- **Low-Cache Filter, JSON Export & Backend Hardening**: Added a quick `<50%` low-cache Worker filter pill, a header button to export full dashboard snapshots as JSON, short calibration caching across parallel endpoints, and a zero-dependency `node --test` regression suite.
