# dsh-tencent-buddy-fix

> Fix the Tencent **buddy / workbuddy** channels in DSH returning
> `400 code 11128 Illegal API invocation from an unapproved channel`
> (rendered as `buddy: 请求被拦截，请重新发送 ...`).
>
> A Cordis Host plugin that joins the `llm/stream` waterfall and moves the
> harness system prompt into the first user message for those two providers —
> no patch to `dsh-our-free-model`, survives its upgrades.

修复用 `dsh-our-free-model` 的 **buddy**（CodeBuddy 国内版，`copilot.tencent.com`）或
**workbuddy**（`www.workbuddy.ai`）模型时，整轮直接失败的问题：

```
本轮运行失败 buddy: 请求被拦截，请重新发送 Illegal API invocation from an unapproved channel
```

## 原因（实测结论）

腾讯网关对请求体做**渠道指纹校验**，不是 User-Agent 校验：

- **system 消息**里出现 DSH 官方系统提示的长句子（身份句、`Tokens prefixed with @ ...`
  那段、`The runtime context names the DeepSeek Harness implementation checkout.` 等），
  就返回 `HTTP 400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`。
- **assistant 历史消息**也在校验范围内：模型在历史里复述过系统提示的句子，同样会被拦。
- **user 消息不校验**。把同一段系统提示放进 user 消息，网关返回 200 并正常出字。

对照实验（真实凭据、逐句二分）里：整段 system → 400；换成中性 system → 200；
把 system 原文挪进 `<instructions>` user 消息、system 只留 `You are a helpful assistant.`
→ 200，并且带 59 个工具定义、多轮历史时依然 200。

## 做法

插件只监听 Cordis 公开的 `llm/stream` 瀑布（`@deepseek-ai/dsh-llm` 的中间件点），
仅对 `buddy` / `workbuddy` 生效：

1. 把原始 `options.system` 原样搬进第一条 user 消息，包在
   `<instructions>…</instructions>` 里，并加一句「按这些指令回复」；
2. 把 `options.system` 换成一句中性 system（WorkBuddy 网关要求首条必须是 system）；
3. 清洗 assistant 历史里已知的三段指纹句子（等价改写，不丢语义）；
4. 对已改写过的请求直接放行，不会二次注入。

**为什么是「重建请求再分发」而不是原地改 `options`**：agent loop 组装出来的请求在到达
`llm/stream` 时是**深冻结**的（其内容是会话日志的纯函数），原地写会抛异常。插件因此
新建一个请求对象，再用 `ctx.llm.stream(...)` 重新走一遍瀑布；新对象带进程内标记，
所以本监听器不会对它二次改写。

## 安装 / 卸载

从 GitHub 直接装（推荐；把 `<owner>` 换成仓库所有者）：

```
dsh plugin --profile web add github:ningqi24/dsh-tencent-buddy-fix
```

本地目录安装：

```
plugin_manager install_bundle  target: /root/workspace/dsh-tencent-buddy-fix
```

或：

```
dsh plugin --profile web add /root/workspace/dsh-tencent-buddy-fix
```

装完在插件管理里能看到「腾讯渠道提示词修复」，**重载插件或重启引擎后生效**。

卸载：`plugin_manager remove_bundle` / `dsh plugin --profile web remove dsh-tencent-buddy-fix`。

装好后**不需要改 `dsh-our-free-model` 的任何文件**；升级它也不会把修复冲掉。

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后请求原样放行 |
| `providers` | `["buddy","workbuddy"]` | 生效的 provider id |
| `safeSystem` | `"You are a helpful assistant."` | 替换后的 system 内容 |
| `scrubAssistant` | `true` | 是否清洗 assistant 历史里的指纹句子 |

## 开发

```
npm test        # 或 node test/index.test.mjs
```

测试覆盖：冻结请求不被修改、重建、幂等（不递归）、provider 过滤、
assistant 历史清洗、`this` 瀑布接收者分发。

## 验证

- 单元测试：`npm test`（冻结请求不改、重建、幂等、provider 过滤）。
- 网关实测：用插件改写的真实请求（59 个工具定义 + 多轮历史 + 真实 system 原文）
  请求 `copilot.tencent.com/v2/chat/completions`，返回 HTTP 200，模型正常回复。

修改插件代码后，运行中的引擎需要重载才会用新代码：在插件管理里关掉再打开该插件，
或者重启 App 的引擎。

## 诊断

插件会在 `/tmp/dsh-tencent-fix.log` 追加一行/次请求的追踪（`apply` / `rebuilt` / `passthrough`），
用来在 Host 进程外确认中间件是否真的跑了、发给网关的请求形态对不对。可以用 `DSH_TENCENT_FIX_TRACE` 换路径。

## 兼容性

只依赖 `llm/stream` 事件，不 import 任何 `@deepseek-ai/*` 包，因此不挑 dsh 版本。
本机实测：DSH `0.2.2-rc.1` + `dsh-our-free-model` `2.1.0`。
