// magpie-modelscope-hub —— 一个插件包，两块魔搭站点，各自「能调用 + 能签到」。
//
// 为什么是「一个包、两个 provider」而不是「一个 provider 通吃两站」：
// magpie host.js 的 info() 列出 provider 的模型时，只用 accountsOf(readAuth(),
// id)[0] —— 也就是**第一个账号** —— 的身份去问一次 provider.models 钩子。
// 一个 provider 里混装国内站和国际站的令牌，模型列表就只会反映第一个账号那
// 个站，另一个站的账号一调用就是 401。分两个 provider 各有自己的模型目录、
// 用量卡和签到，互不串味，而安装、卸载、升级仍然是一个插件。

import { AI, CN, PROTOCOLS, apiBase, providerIdOf, providerNameOf, wireOf } from "./src/sites.mjs"
import { fallbackEntries, modelsFor } from "./src/models.mjs"
import { checkinFor } from "./src/checkin.mjs"
import { dropLive, noteCall, resetLive, usageFor } from "./src/usage.mjs"
import { resetModelsCache } from "./src/models.mjs"
import { rateOf } from "./src/catalog.mjs"
import { requestModel, withCredit, withUsageOption } from "./src/credit.mjs"

// 魔搭的方块标（models.dev 那份），内联成 data URI：不联网也能画出来。
const ICON =
  "data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCA0MCA0MCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHBhdGggZD0iTTYuNzc4MjUgMTAuNDk5OUgxNC4zMzMzVjE0LjI3ODJIMTAuNTU1MVYxOC4wNTVINi43NzgyNVYxNC45ODY1SDMuNzA4MzNWMTguMDU1SDYuNzc4MjVWMjEuODMzM0gzVjE0LjI3ODJINi43NzgyNVYxMC40OTk5Wk02Ljc3ODI1IDIxLjgzMzNIMTAuNTU1MVYyNS42MTE1SDE0LjMzMzNWMjkuMzg4NEg2Ljc3ODI1VjIxLjgzMzNaTTE0LjMzMzMgMTguMDU1SDE4LjExMTZWMjEuODMzM0gxNC4zMzMzVjE4LjA1NVpNMjEuODg4NCAyMS44MzMzVjI1LjYxMTVIMTguMTExNlYyMS44MzMzSDIxLjg4ODRaTTIxLjg4ODQgMjEuODMzM1YxOC4wNTVIMjUuNjY2N1YyMS44MzMzSDIxLjg4ODRaIiBmaWxsPSJjdXJyZW50Q29sb3IiLz4KPHBhdGggZD0iTTMzLjIyMTggMjEuODMzM1YxOC4wNTVIMjkuNDQ1VjE0LjI3ODJIMjUuNjY2N1YxMC40OTk5SDMzLjIyMThWMTQuMjc4MkgzNy4wMDAxVjIxLjgzMzNIMzMuMjIxOFpNMzMuMjIxOCAxOC4wNTVIMzYuMjkxOFYxNC45ODY1SDMzLjIyMThWMTguMDU1WiIgZmlsbD0iY3VycmVudENvbG9yIi8+CjxwYXRoIGQ9Ik0zMy4yMjE4IDIxLjgzMzNWMjkuMzg4NEgyNS42NjY3VjI1LjYxMTZIMjkuNDQ1VjIxLjgzMzNIMzMuMjIxOFoiIGZpbGw9ImN1cnJlbnRDb2xvciIvPgo8L3N2Zz4K"

// 一个站点的插件实例：config / auth（含 loader、usage、checkin）/ provider。
//
// protocol 见 sites.mjs 的 PROTOCOLS。同一个站三份实例，对外三个 provider
// id，各自一条协议；但内部查表（目录、用量缓存、账单）仍然按站点算 ——
// instance 只多带一个 providerId，profile.id 没变，缓存不会被拆成三份。
function makePlugin(profile, protocol = "chat") {
  const wire = wireOf(protocol)
  const providerId = providerIdOf(profile, protocol)
  const instance = { ...profile, providerId }

  return async function plugin(input = {}) {
    const client = input?.client
    return {
      // 先声明 provider 与兜底模型：登录之前、/models 拉不到时，选择器里也有东西。
      // 这份来自 catalog 里确认可调的那些，不再是一份写死的名单。
      config: async (cfg) => {
        cfg.provider ??= {}
        cfg.provider[providerId] ??= {
          name: providerNameOf(profile, protocol),
          npm: wire.npm,
          api: apiBase(profile),
          models: fallbackEntries(profile, protocol),
        }
      },

      auth: {
        provider: providerId,
        icon: ICON,
        methods: [{ type: "api", label: profile.keyLabel, placeholder: profile.keyHint }],

        // 推理请求：按账号令牌转发到该站的 API-Inference。
        // 答案本身原样交回，只额外说清它对「登录」意味着什么：
        //   401 令牌被拒（expired）
        //   402 魔粒用完（kept，同时丢弃用量缓存，下一张卡立刻停用）
        //   403 模型无权限 / 429 网关限流（kept，都不是登录问题）
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}
          return {
            baseURL: apiBase(profile),
            async fetch(input, init) {
              const headers = new Headers(init?.headers)
              headers.set("authorization", `Bearer ${auth.key}`)
              // Anthropic 的实现按官方习惯发 x-api-key。站点认哪个都行，
              // 两个都带上：它先看 authorization，认不出还有 x-api-key。
              if (protocol === "anthropic") headers.set("x-api-key", auth.key)
              const prepared = withUsageOption(input, init)
              // 魔粒记账只做在 chat 那一条：include_usage 和 usage.credit 都是
              // OpenAI chat 的形态，往 messages / responses 的响应里补会改坏
              // 上游原样的 usage 块。
              const rate = protocol === "chat" ? rateOf(profile, requestModel(prepared)) : undefined
              const res = await fetch(input, { ...prepared, headers })
              if (res.status === 200) {
                if (protocol !== "chat") return res
                noteCall(profile, auth.key)
                // 按次计费、单价已知：把这一笔的魔粒写进 usage.credit，
                // magpie 的用量页就能逐条显示（WorkBuddy 的 credit 同一个字段）。
                if (rate !== undefined) return withCredit(res, rate)
                return res
              }
              if (res.status === 401) return withSignIn(res, "expired")
              if (res.status === 403) return withSignIn(res, "kept")
              if (res.status === 402) {
                dropLive(profile, auth.key)
                return withSignIn(res, "kept")
              }
              if (res.status === 429) return withSignIn(res, "kept")
              return res
            },
          }
        },

        usage: (getAuth) => getAuth().then((auth) => usageFor(instance, auth)),
        checkin: (getAuth) => getAuth().then((auth) => checkinFor(instance, auth, client)),
      },

      provider: {
        id: providerId,
        models: (given, { auth, signal } = {}) => modelsFor(profile, given?.models, auth, signal, protocol),
      },
    }
  }
}

function withSignIn(res, state) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", state)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

export const ModelScopeCnPlugin = makePlugin(CN)
export const ModelScopeAiPlugin = makePlugin(AI)

// 同一批模型的另两条路。两个站的 /v1/messages 与 /v1/responses 都在线，
// 所以同一个模型能按协议拆成三个 provider：Codex 那类要 Responses 的客户端
// 接 -gpt，Claude Code 那类要 Messages 的接 -anthropic。
// 代价是每个 provider 单独登录一次令牌 —— magpie 的账号归 provider，没法共用。
export const ModelScopeCnAnthropicPlugin = makePlugin(CN, "anthropic")
export const ModelScopeCnGptPlugin = makePlugin(CN, "gpt")
export const ModelScopeAiAnthropicPlugin = makePlugin(AI, "anthropic")
export const ModelScopeAiGptPlugin = makePlugin(AI, "gpt")

// magpie 会把入口模块里每个导出函数都当成一个插件实例调用，所以测试用的
// 工具只能挂在这个对象上，不能单独导出成函数。
export const _internal = {
  CN,
  AI,
  PROTOCOLS,
  makePlugin,
  providerIdOf,
  resetLive,
  resetModelsCache,
  withSignIn,
  withCredit,
  requestModel,
  withUsageOption,
}
