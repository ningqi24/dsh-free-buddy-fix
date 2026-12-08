/**
 * dsh-go 原生面板：把修复效果显示在 App 里。
 *
 * 纯 Host 插件本来不需要原生界面，但市场会提示「未声明 dsh-go 原生协议」。
 * 这个面板解决了那个提示，同时给用户一个能看见的地方：两个渠道各自的
 * 改写 / 补头次数，以及开关状态。
 *
 * 只在装了 dsh-go 桥接的主机上出现（手机本机引擎有）；其他主机没有
 * `ctx.dshGo`，`ctx.inject(['dshGo'])` 就不会激活，不影响插件其余部分。
 *
 * @module lib/native-panel
 */

/**
 * @typedef {object} PanelStats
 * @property {boolean} enabled - 总开关。
 * @property {boolean} intlEnabled - 国际版 fetch 防护开关。
 * @property {string[]} providers - 走提示词改写的 provider。
 * @property {number} rebuilt - 国内版改写次数。
 * @property {number} passthrough - 不处理的请求数。
 * @property {number} failed - 改写失败次数。
 * @property {() => object} intlState - 国际版防护的实时计数。
 */

/** 面板 id，与 manifest 里的 contributes.panels 对应。 */
const PANEL_ID = 'status'

/**
 * 把数字格式化成面板显示用的短文本。
 *
 * @param {number} value
 * @returns {string}
 */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
}

/**
 * 读取 dsh-go 原生面板的挂载信息（仅供 manifest 生成与测试使用）。
 *
 * @returns {{panels: Array<Record<string, unknown>>}}
 */
export function nativeContributions() {
  return {
    panels: [
      {
        id: PANEL_ID,
        title: { zh: '渠道修复状态', en: 'Channel fix status' },
        icon: 'wrench',
        placement: ['session.tab', 'features'],
      },
    ],
  }
}

/**
 * 把面板挂到 dsh-go App 上。
 *
 * 面板每秒刷新一次计数（数字很小，代价可以忽略），并且在被关闭时清掉定时器。
 * 文案随 `caps.locale` 在中文与英文之间切换。
 *
 * @param {object} ctx - 已注入 `dshGo` 的 Cordis 上下文。
 * @param {PanelStats} stats - 插件维护的实时计数。
 */
export function mountNativePanel(ctx, stats) {
  ctx.dshGo.panel(PANEL_ID, {
    view: (scope, caps) => {
      const zh = !String(caps?.locale ?? '').startsWith('en')
      const intl = stats.intlState()
      const guardInstalled = intl?.installed === true
      const counters = intl?.stats ?? {}

      /** @type {Array<Record<string, unknown>>} */
      const children = [
        {
          type: 'callout',
          tone: stats.enabled && stats.intlEnabled ? 'good' : 'warn',
          text: !stats.enabled
            ? zh ? '插件已停用，请求原样放行。' : 'Disabled: requests pass through unchanged.'
            : stats.intlEnabled
              ? zh ? '两个渠道的修复都已开启。' : 'Both channel fixes are active.'
              : zh ? '仅国内版改写已开启，国际版防护已关闭。' : 'Domestic rewrite is on; the international guard is off.',
        },
        {
          type: 'keyValue',
          items: [
            [zh ? '国内版改写' : 'Domestic rewrites', count(stats.rebuilt)],
            [zh ? '原样放行' : 'Passed through', count(stats.passthrough)],
            [zh ? '改写失败' : 'Rewrite failures', count(stats.failed)],
            [
              zh ? '国际版防护' : 'International guard',
              guardInstalled ? (zh ? '已安装' : 'installed') : zh ? '未安装' : 'not installed',
            ],
            [zh ? '补头次数' : 'Headers injected', count(counters.identityAdded)],
            [zh ? '补 system 次数' : 'System messages added', count(counters.systemAdded)],
            [zh ? '国际版请求总数' : 'International requests', count(counters.total)],
          ],
        },
        {
          type: 'text',
          tone: 'muted',
          text: stats.providers.length > 0
            ? (zh ? `生效 provider：${stats.providers.join('、')}` : `Active providers: ${stats.providers.join(', ')}`)
            : zh ? '没有配置任何 provider。' : 'No providers configured.',
        },
      ]

      return {
        type: 'stack',
        title: zh ? '腾讯渠道修复状态' : 'Tencent channel fix status',
        children,
      }
    },
    data: (scope, emit) => {
      const push = () => {
        const intl = stats.intlState()
        emit({
          enabled: stats.enabled,
          intlEnabled: stats.intlEnabled,
          rebuilt: stats.rebuilt,
          passthrough: stats.passthrough,
          failed: stats.failed,
          providers: stats.providers,
          guardInstalled: intl?.installed === true,
        })
      }
      push()
      const timer = setInterval(push, 1000)
      return () => clearInterval(timer)
    },
    actions: {
      refresh: () => ({ refresh: true }),
    },
  })
}
