# dsh-free-buddy-fix

> 让 DeepSeek Harness 里 **buddy（CodeBuddy 国内版）** 与 **workbuddy（WorkBuddy 国际版）**
> 两个免费渠道不再被腾讯网关以 `400 / code 11128` 拦截。
>
> A DSH Host plugin that fixes both Tencent gateway rejections: the domestic
> `buddy` prompt fingerprint and the international `workbuddy` channel-identity
> check. No patch to `dsh-our-free-model`, so upgrading it cannot undo the fix.

两个问题、一套插件：

| 渠道 | 端点 | 报错 | 真正原因 | 修法 |
| --- | --- | --- | --- | --- |
| `buddy` 国内版 | `copilot.tencent.com` | `Illegal API invocation from an unapproved channel` | system / assistant 里的 DSH 提示词指纹 | `llm/stream` 改写 |
| `workbuddy` 国际版 | `www.workbuddy.ai` | `request illegal` | 缺渠道身份五件套请求头，或首条不是 system | fetch 层补头 + 补 system |

> 常见误区：国内版的「把 `@` 改成 `(at)`」或「搬 system 提示词」对国际版**无效**；
> 国际版连不含任何 DSH 文本的最简请求都会拦，它查的是请求身份，不是文本。

## 根因（本机实测）

### 国内版 `buddy`
腾讯网关对请求体做**提示词指纹校验**：system 消息里出现 DSH 官方提示的长句
（身份句、`Tokens prefixed with @ ...` 段等），或 assistant 历史复述过这些句子，
就返回 `11128 Illegal API invocation from an unapproved channel`。user 消息不校验。

### 国际版 `workbuddy`
网关要求每轮请求都带官方客户端的渠道身份头：

- `X-Trace-ID`（32 位裸 hex）
- `X-Request-ID`、`X-Conversation-ID`、`X-Conversation-Request-ID`、
  `X-Conversation-Message-ID`（UUID v4）

并且**首条消息必须是 system**。缺任一条件都返回 `11128 request illegal`
（缺 system 时 msg 是 `first message is not system prompt`）。
与提示词内容无关——同一账号、同一 token，加齐这两样后原始 prompt 也能 200。

## 做法

### 1. `buddy`：`llm/stream` 改写
- 把原始系统提示（含历史里的 system/developer 消息）搬进首条 user 消息的
  `<instructions>` 里；
- system 换成一句中性提示；
- 清洗 assistant 历史里的已知指纹句。

agent loop 的请求是深冻结的，所以插件**新建请求对象再经 `llm.stream` 重分发**，
带进程内标记防止递归。

### 2. `workbuddy`：fetch 层防护
包装 `globalThis.fetch`，只对 `www.workbuddy.ai`：
- 注入五件套（已有同名头则保留）；
- 首条不是 system 时补一条兜底 system；
- 幂等、fail-open：任何异常都退回原始请求，绝不阻断对话。

放 fetch 层是因为它是宿主进程的最后一道，任何渠道包发起的请求都会经过，
且不受 `dsh-our-free-model` 升级影响。

## 安装

```bash
dsh plugin --profile web add github:ningqi24/dsh-free-buddy-fix
# 或锁定版本
dsh plugin --profile web add github:ningqi24/dsh-free-buddy-fix#v0.3.0
```

本地目录安装（开发用）：

```
plugin_manager install_bundle  target: /root/workspace/dsh-free-buddy-fix
```

装完在插件管理里能看到「免费 buddy 渠道修复」；**改完代码要重载插件或完全重启 DSH**。

## 在 DSH 官方市场（插件 → 发现）里搜到

DSH 内核自带的市场**默认没有任何索引源**（`indexes: []`），所以它开箱搜不到任何社区插件。
本仓库根目录的 [`plugins.json`](./plugins.json) 就是一份符合官方 **format 1** 规范的索引，
由 `npm run index` 从 `package.json` 与当前 git commit 自动生成。

接入步骤：

1. 打开 DSH → **插件** → **发现**（若没有该标签页，先在「实验性插件」里启用**自定义插件索引**）
2. 添加索引源，粘贴这个 URL：

```
https://raw.githubusercontent.com/ningqi24/dsh-free-buddy-fix/main/plugins.json
```

3. 刷新后搜索 `dsh-free-buddy-fix`，即可一键安装

> 索引里的 `commit` 是 40 位完整 SHA，指向一个真实提交，所以装的是可复现的那一版。
> 发新版本时跑一次 `npm run index` 再提交，索引就会指向新 commit。

## dsh-go App 里的状态面板

插件声明了 dsh-go 原生协议（`package.json` 的 `dshGo`），在装了 dsh-go 桥接的主机
（手机本机引擎）上，App 里会出现一个「渠道修复状态」面板：

- 入口：对话详情页的「插件」页签，或「全部功能」
- 内容：国内版改写次数、原样放行数、改写失败数、国际版防护是否安装、
  五件套补头次数、补 system 次数、国际版请求总数
- 每秒刷新一次；关掉面板即停止定时器

这在纯 Host 插件里是额外加的：插件本来只改请求，不需要界面。加上它以后
市场不会再提示「没有声明 dsh-go 原生协议」，也方便确认修复是否真的在工作。
没有 dsh-go 桥接的主机（远程主机、桌面端）不受影响，面板不会出现。

## 配置

`cordis.patch.yml` 的 row config：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `providers` | `["buddy"]` | 走提示词改写的 provider；国际版不需要改写，故默认不含 `workbuddy` |
| `safeSystem` | `You are a helpful assistant.` | 国内版替换用的中性 system |
| `scrubAssistant` | `true` | 是否清洗 assistant 历史指纹 |
| `wbIntl.enabled` | `true` | 国际版 fetch 防护开关 |
| `wbIntl.gatewayHosts` | `["www.workbuddy.ai"]` | 防护的 host |
| `wbIntl.fallbackSystem` | `You are WorkBuddy, a helpful AI assistant.` | 首条非 system 时补的内容 |
| `wbIntl.logPath` | `""` | 空则写 `~/.dsh/logs/dsh-free-buddy-fix-wb-intl.jsonl` |
| `wbIntl.dryRun` | `false` | 只观察不修改 |

## 开发与验证

```bash
npm test   # 两套测试：llm/stream 改写 + 国际版 fetch 防护
```

## 诊断

- 国内版改写：`/tmp/dsh-free-buddy-fix.log`（每请求一行，`rebuilt` / `dispatched`）
- 国际版防护：`~/.dsh/logs/dsh-free-buddy-fix-wb-intl.jsonl`
  （`identity-added` 表示五件套已注入，`system-added` 表示补了 system）

## 兼容性与许可

- 只依赖 Cordis 的 `llm/stream` 事件、`globalThis.fetch` 与可选的 `dshGo` 服务，
  不 import 任何 `@deepseek-ai/*` 包，不挑 dsh 版本；本机在 DSH `0.2.2-rc.1` +
  `dsh-our-free-model` `2.1.0` 上实测。
- dsh-go 原生清单用官方检查器校验：`node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load`。
- MIT。国际版 fetch 防护移植自
  [dsh-wb-intl-guard](https://github.com/Mryuanliu/dsh-wb-intl-guard)（MIT，作者 Mryuanliu），
  已合并进本插件并做职责分离。
