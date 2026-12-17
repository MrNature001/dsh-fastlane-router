<div align="center">

<img src="assets/hero.svg" alt="DSH Fastlane Router：DeepSeek 快车道、专家升级、快速回退、反馈学习" width="100%">

# DSH Fastlane Router · 快车道路由

**默认便宜，关键够强；专家慢了，立刻回到快车道。**

[![test](https://github.com/MrNature001/dsh-fastlane-router/actions/workflows/ci.yml/badge.svg)](https://github.com/MrNature001/dsh-fastlane-router/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-5eead4.svg)](LICENSE)
[![DSH 0.3.0-rc.2](https://img.shields.io/badge/DSH-0.3.0--rc.2-7dd3fc.svg)](#兼容性)
[![tests 15/15](https://img.shields.io/badge/tests-15%2F15-86efac.svg)](#测试)

[English](README.md) · 简体中文 · [架构](docs/ARCHITECTURE.md) · [反馈说明](docs/FEEDBACK.md) · [更新日志](CHANGELOG.md)

</div>

> **独立社区插件，非 DeepSeek 官方产品。** 这是一个 DeepSeek Harness 本地 Host bundle：不做 API 代理、不存凭据、不向第三方上传提示词。

## 为什么做这个

自动路由常落入两个极端：要么每句闲话都请最贵的专家，要么便宜的模型一直卡着，直到用户放弃等待。

Fastlane 把这两件事拆开：

- **DeepSeek Flash 是默认车道**：普通、困难、初稿都先走它。DeepSeek 不贵，真正较难的活留在 DeepSeek 上时可以直接开 `max`。
- **专家是第二车道**：只有复杂任务、关键终审，或 DeepSeek 真的失败时才升；不是默认的第一通电话。
- **把“慢”当成正式故障**：专家首进度不出来、流卡住、总时长超限、工具步疑似死循环，都会被取消并立即回 DeepSeek。
- **一句反馈就是轻量记忆**：`/fb 太慢` 就够；不需要看板、向量检索，也不会多调用一次模型。

## 特性

| | 作用 |
|---|---|
| 🛣️ **九类能力槽位** | 后端、前端、创意、数学、知识、GUI、终端/DevOps、文档、多模态，加一个普通默认槽。 |
| 🧩 **角色与模型解耦** | 分类逻辑只认识角色，不认识模型名；换模型只改一个 JSON 的 `provider/model/effort`。 |
| ⚡ **DeepSeek Flash 快路径** | Flash 是默认且唯一自动使用的 DeepSeek 模型；困难任务可直接 `max`，绝不自动切 V4-Pro。 |
| 🎯 **能力感知档位** | 按 Provider 实际声明的 reasoning effort 与上限收敛；非 DeepSeek 专家默认最多 `high`。 |
| 🧯 **快速回退** | 专家报错/超时/卡顿/工具报错立即回 DeepSeek；首进度、空闲、总时长、工具循环均有看门狗。 |
| 🖥️ **GUI 安全边界** | 实际点屏由 DeepSeek 主导，工具步上限硬熔断；视觉专家只用于规划/异常分析。 |
| 🗣️ **`/fb` 反馈小助手** | 一句人话反馈、真实耗时/token/工具指标、提案确认、撤销上一条；不调用模型、不耗 token。 |
| 🔐 **本地优先记忆** | 纯本地文件；新任务只读精简状态，不读原始日志；不保存 API Key。 |
| 🧪 **确定性测试** | 15 项 Node 内置测试，零运行时依赖，覆盖路由、档位、回退、看门狗、`@ds`、反馈与持久化。 |

## 一次任务怎么走

```mermaid
flowchart LR
    T[新任务] --> C[零 token 分类器<br/>槽位 + 难度 + 是否终审]
    C --> P[读取精简偏好状态]
    P --> D{DeepSeek 默认车道}
    D -->|普通/初稿/GUI执行| F[deepseek-flash]
    D -->|复杂/终审/质保| E[对应专家<br/>low/medium/high]
    F -->|失败且槽位/模式允许| E
    E -->|报错/慢/卡/循环| F
    F -->|完成| R[交付]
    E -->|完成| R
    R --> FB[/fb 一句话反馈/]
    FB -. 调整下次或先请求确认 .-> P
```

路由器不修改任何 Provider 设置或凭据，只在 DSH 已可见的模型目录中，通过 Agent 公共接口 `model.select()` / `followup()` 工作。

## 安装

环境：DeepSeek Harness `0.3.0-rc.2`（Desktop Host）、Node.js `>=24.9.0`，且 DSH 已配置 `deepseek-account`。

在 npm/GitHub Release 正式发布前，从源码克隆安装：

```powershell
git clone https://github.com/MrNature001/dsh-fastlane-router.git
Set-Location dsh-fastlane-router
npm test
dsh plugin --profile desktop add (Get-Location).Path
```

`cordis.patch.yml` 默认启用。安装后 DSH 命令列表应出现 `/fb`。首次使用前请读 [SECURITY.md](SECURITY.md) 并检查示例映射。

## 配置映射

只改 [`router.config.json`](router.config.json)。普通默认、九个槽位的 `primary` 均为真实账号模型 `deepseek-account/deepseek-flash`；所有可选 `backup` 为 `null`，**不再自动选择 V4-Pro**（即使模型选择器仍显示 V4-Pro，它也不会被路由逻辑作为备用）。**随包的非 DeepSeek `example-*` 全是占位示例**，不会凭空生效。请把它们替换成你自己 DSH 目录中真实存在的强模型 `provider/model`。本项目不分发也不修改 Base URL 或 API Key。

```jsonc
"code_backend_strong": {
  "label": "复杂后端/系统架构/算法工程",
  "primary": { "provider": "deepseek-account", "model": "deepseek-flash", "label": "DeepSeek-V4.1-Flash" },
  "backup": null,
  "premium": { "provider": "example-backend", "model": "example-backend-pro", "label": "你的强后端模型" },
  "effort": {
    "fast":    { "normal": "medium", "hard": "max", "extreme": "max" },
    "premium": { "normal": "low",    "hard": "medium", "extreme": "high" }
  },
  "premiumAt": ["hard", "extreme"],
  "allowPremiumOnToolError": true
}
```

改完保存，下一条用户消息热加载。非法配置（例如专家写 `max`、主模型换到非账号 Provider）会被拒绝并继续用上一份有效映射。

### 档位不撒谎

DSH 的模型目录未必有 `medium`。插件调用 `resolveModelInfo()` 后按真实能力收敛：

```text
DeepSeek 目录：off / low / high / max
期望 medium → 实际 low      （不高于期望的最近可用档）
期望 max    → 实际 max

专家目录：low / medium / high / xhigh / max
Fastlane 专家上限：high
```

决策日志和反馈同时保留 `effortDesired` 与实际 `effortApplied`。

## 失败与速度策略

1. **DeepSeek Flash 失败** → 若槽位/模式允许且 Flash 自身未处于故障冷却，直接升该槽位专家；普通默认槽、GUI 执行等不允许升级的槽位直接报错。**不会切 V4-Pro。**
2. **专家失败/超时/卡顿/工具报错** → 立即回 DeepSeek Flash，即使 Flash 先前只是因为工具报错把任务交给专家也允许回到 Flash；若 Flash 本任务已发生 Provider/模型失败或正在冷却则停止恢复。不横跳到 V4-Pro 或另一个专家。
3. **专家看门狗**（`routing` 可调）：首进度 `12s`、流空闲 `15s`、单次总时长 `60s`、疑似工具循环超过 `12` 步。触发即取消该次尝试、选择可用的 DeepSeek Flash、待 Agent idle 后自动续跑。
4. **已发生 Provider 失败的路线不重试**；专家把任务交回 Flash 是刻意回退，不是循环。总恢复次数有上限 `maxRecoveriesPerTask`。
5. **会话本地错误透传**：`IMAGE_OFFLOAD_REQUIRED`、`CONTEXT_WINDOW_EXCEEDED`、`CONTENT_REFUSED`、取消、重放/压缩状态错误交给 DSH 内置恢复，不计入模型健康冷却。
6. **`@ds` 是硬锁定**：整段对话固定账号模型，保留现有 effort，不切模型、不消费偏好 token、不因错误扩散到专家。热重载/重启后可从历史用户消息重建。
7. **GUI 执行不中途升专家点屏**；只有纯规划/异常分析可请配置的 GUI 专家。GUI 默认最多 `24` 个工具返回步，反馈可收紧到 `16/12/8`。

## 反馈，真的会改变下次默认

在 DSH 输入 `/fb` 回车即可看中文“反馈小助手”。输入框只显示短提示：

```text
/fb  一句话感受，回车看说明…
```

不用背标签，口语即可：

```text
/fb 太慢了，等了好久
/fb 太贵了
/fb 这次结果不太好，逻辑有点乱
/fb 步骤太折腾了，像在死循环
/fb 很满意，就这样
/fb 备注：下次先给我一张表
/fb 撤销上一条
```

| 你说 | 下一次同类自动任务 | 14 天内连续达到阈值（默认 2 次） |
|---|---|---|
| 太慢 / 太贵 | 一次性优先 DeepSeek 快路径、实际档位降一档、GUI 收紧步数 | 自动进入长期省流：Fast 优先、降档/低步数，直到“很满意”或撤销 |
| 质量不行 / 逻辑不行 / 跑偏 | 一次性增加严谨度，必要时优先专家复核；仍不突破专家 `high` 上限 | 只生成 `p-quality-…` 提案；必须 `/fb 确认` 才长期生效，`/fb 拒绝` 不改默认 |
| 步骤太绕 / 死循环 | 一次性标记先计划并限制工具步数 | 长期先计划并收紧步数上限 |
| 很满意 | 清空负向连续计数与待用惩罚，记下本次模型/档位作为参考；不擅自把专家设为默认 | 保留参考，不轻易改 |
| 备注 | 只写原始日志，不影响路由 | — |

每条反馈是本地确定性命令，**零模型调用、零 token**。它会从真实任务事件取槽位、最终模型、实际档位、耗时、输入/输出/token、模型/工具步、工具错误、恢复路线；拿不到就标 `metricsAvailable=false`，不编造。

默认目录：`$DSH_HOME/storages/dsh-fastlane-router/feedback/`

- `FEEDBACK_LOG.jsonl`：只追加原始反馈、真实指标、一次性调整消费、确认与撤销记录；备注最多 240 字，不复制提示词。
- `USER_PREFERENCES.md`：只写精简结论，并内嵌紧凑的 `DSH_ROUTER_STATE` 摘要供下个任务读取。
- 上游策略全文见 [docs/FEEDBACK.md](docs/FEEDBACK.md)。

每个新任务只读偏好摘要，不读原始日志；每条反馈即时增量更新；满 **20 条**或新 ISO 周首次使用时从日志全量重放整理。`/fb 撤销上一条` 追加撤销记录并重算，不物理擦除；`/fb 重算` 强制重建。只有更保守的调整自动生效；任何会让专家成为长期默认、显著提高花费的改动必须你 `/fb 确认`。

## 兼容性

- **本机验证**：DSH Desktop `0.3.0-rc.2`，Windows 11，Node.js `24.22.3`（2026-12-17）。
- **声明范围**：`dsh >=0.3.0-0 <0.4.0-0`，Node `>=24.9.0`。
- 使用 DSH Host `llm/commands/agents` 服务与 Agent hooks；后续宿主 API 变更可能需要适配。CI 覆盖 Node 24 的 Linux/Windows 单测与打包检查，不内置 DSH 运行时；真实集成需在你的 DSH 上验证。

## 测试

```sh
npm test
npm pack --dry-run
```

15 项测试覆盖：映射校验、九槽位分类与终审、能力档位收敛、默认/专家选路、DeepSeek 失败升级、专家超时与工具循环回退、GUI 步数熔断、本地错误透传、`@ds` 粘滞、反馈解析、自然语言、阈值、确认/撤销、指标采集与热加载。

## 隐私与安全

- 无遥测、无分析埋点、无后台守护进程；插件自身不发网络请求。
- 不读取或保存 API Key、Token、Cookie、Base URL。
- 反馈与日志只留本地，`.gitignore` 已排除；不要把真实日志贴到公开 Issue。
- Host 插件会在本机写反馈目录，请审阅代码并锁定 Release 版本后使用。

漏洞报告见 [SECURITY.md](SECURITY.md)，设计细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 参与贡献

欢迎 Issue 与聚焦的 PR，请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。本项目独立于 DeepSeek，也未被其背书，请勿称作官方插件。

## 许可证

[MIT](LICENSE) © 2026 Fastlane Router contributors。
