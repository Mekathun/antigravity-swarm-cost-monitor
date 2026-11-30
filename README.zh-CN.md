# Swarm Cost Monitor

> **零依赖 Antigravity 侧边栏插件**：实时监控每个 **Swarm / Worker** 的费用与 Token 占比、多模型消耗拆解、**当前会话上下文窗口（Context Window）** 占用，以及 Gemini / Claude 实时账户额度仪表盘。

[English](README.md) · [简体中文](README.zh-CN.md)

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0ea5e9)
![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Auxiliary%20Pane-6366f1)
![License: MIT](https://img.shields.io/badge/License-MIT-amber)

---

## 为什么做这个插件？

普通的配额插件只能看到账号级别的总体剩余百分比。但在运行多 Agent **Swarm** 或长对话时，你真正关心的是：**哪个 Swarm、哪个 Worker、哪个模型花掉了最多预算**，以及**当前会话的上下文窗口还剩多少空间**。

**Swarm Cost Monitor** 以只读方式直接解析本地 Antigravity 运行日志（`~/.gemini/antigravity/brain/`），优先读取每一步 `PLANNER_RESPONSE` 记录的**精确** `input_tokens`、`cache_read_tokens`、`output_tokens` 与 `model`（仅在缺失时回退到中英文分比例估算），全程零外部依赖、零 CDN，完美适配 Antigravity 侧边栏暗/亮色主题。

---

## 核心特性

### 1. 常规花费首页（`常规花费` 标签页）
- **统一汇总常规对话与 Swarm**：自动合并独立会话与多 Agent 树（绝不重复统计），顶部卡片在花费数字旁醒目展示 **当前会话估算周额** 与 **本周官方已烧百分比**。
- **额度消耗历史走势图**：支持切换 `5h` / `24h` / `7天` / `5h 周期` 非线性时间轴，将官方实时快照掉额与本地校准消耗曲线合在一张图里查看。

### 2. Swarm 花费与多模型归因（`Swarm 花费` 标签页）
- **默认「此轮 + 额度 %」，长列表自动折叠**：打开即看实时一轮烧了多少额度；支持下拉选择任意历史轮次及每轮占比。在「全部」模式下仅优先展示前 10 个高消耗 Worker，其余自动收进可点击展开的 **「其他」** 汇总卡。
- **Worker 精细拆解与低缓存筛查**：交互式 SVG 环形图 + 可排序 Worker 卡片（`coordinator`、各 Worker、`monitor`、`narrator`）、支持「包含主会话」与一键 **「低缓存 `<50%`」** 快捷过滤。
- **全局缓存命中率与单条多模型叠加**：每个 Worker 卡片、多模型明细行、历史轮选项、模型排行均直出彩色缓存命中率（`≥80%` 绿 / `50–80%` 黄 / `<50%` 红），单卡多模型切换按颜色分段叠加。
- **精准额度校准与简洁控台**：按公式 `Σ[(I−C)·P_in + C·P_in·α + (O+R)·P_out]`（`α = 0.1`）结合 Gemini 4 定价档位与快照平台期校准（隔离 2 分钟以内近邻账号切换与先验平滑）；顶部支持 **一键导出 JSON 快照** 与可选的 **「显示 Claude and GPT 花费」** 复选框（默认隐藏）。

### 2. 当前会话上下文窗口监控（`上下文窗口` 标签页）
- **严格隔离当前会话**：仅展示当前所在会话的上下文窗口占用（不会串入其他对话）。
- **填充度与预警线**：展示 `已用 / 上限`、剩余空间、60% / 80% 预警刻度、Cache 命中率，以及超过 75% 时的 `/compact` 压缩建议。
- **上下文构成拆解**：参考 Claude Code `/context` 与 `agy-hud`，拆分为 **系统提示与工具定义、工具调用与返回、助手回复、思考过程、用户输入、系统通知** 六大类别。
- **逐轮增长曲线与工具定义占用拆解**：可视化每轮对话的上下文增长曲线与自动压缩（Compaction）标记，并统计所有已启用 **内置工具、Skills、Rules 与 MCP 服务** 的定义占用排行，支持点击 **「查看全部 / View All」** 按类型筛选、按插件分组和实时搜索。

### 3. 左下角常驻额度监控与设置
- **锚定在插件「设置」按钮正上方**：
  - **最小（Mini）**：仿 Codex 风格的双 **3/4 圆弧（270°）** 仪表盘，分别显示 **Gemini 5h (`G`)** 与 **Claude 5h (`C`)** 剩余额度，悬停查看精确百分比与重置倒计时。
  - **紧凑（Compact）**：双列迷你横向进度条。
  - **最大（Expanded）**：完整多横条面板，含套餐等级、Prompt/Flow Credits、可折叠 27 模型明细，以及可选的 **「显示周额度」**（官方窗口识别 + 近 7 天本地统计）。
- **智能自适应轮询**：有会话在运行时按 5s 刷新，全部空闲时自动降频至 30s，且通过数据签名比对跳过无变化 DOM 重绘（彻底杜绝 5 秒闪烁）。
- **中英双语切换**：在设置中一键切换 `中文 / English`，配置自动持久化保存。

---

## 安装方式

**Windows (PowerShell)：**
```powershell
git clone https://github.com/Mekathun/antigravity-swarm-cost-monitor.git
cd antigravity-swarm-cost-monitor
.\install.ps1
```

**macOS / Linux：**
```bash
git clone https://github.com/Mekathun/antigravity-swarm-cost-monitor.git
cd antigravity-swarm-cost-monitor
chmod +x install.sh && ./install.sh
```

安装完成后，在 Antigravity 的 **Customizations → Plugins** 中启用 **Swarm Cost Monitor**，或直接打开面板：
```markdown
[Swarm Cost Monitor](sidecar://swarm-cost-monitor/swarm_cost/)
```

### 独立浏览器调试模式 & 自动化测试
```bash
cd sidecars/swarm_cost
npm test           # 运行零依赖回归测试
PORT=43123 node main.mjs
# 访问 http://127.0.0.1:43123/?conversationId=<会话ID>
```

---

## 隐私与资源占用

- **100% 本地只读**：仅读取本地 `~/.gemini/antigravity/brain/` 与本地 Language Server (`127.0.0.1`) 状态，不上传任何数据、零外部请求。
- **极低系统开销**：基于 `mtime + 文件大小` 的增量缓存，命中缓存扫描仅需 `< 0.1 ms`，常驻内存约 `50–80 MB`，空闲降频后几乎零 CPU 占用。

---

## 开源协议

[MIT](LICENSE)
