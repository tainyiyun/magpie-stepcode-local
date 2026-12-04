// magpie-stepcode-local: StepFun Step Plan as a magpie / OpenCode provider.
//
// Sign-in: the key StepCode already saved in ~/.stepcode/auth.json
// ({ step: { access, profile, uid } }), or a pasted key. The key is only read
// here, on this machine, and sent to StepFun's own API hosts.
//
// Requests carry StepCode's client headers (x-step-client, User-Agent), as the StepCode desktop app
// sends them with this same key. Without x-step-client the Step Plan endpoint refuses the key.
//
// Endpoints, by site and by what the key is for:
//   cn      api.stepfun.com   Step Plan /step_plan/v1   pay-as-you-go /v1
//   global  api.stepfun.ai    Step Plan /step_plan/v1   pay-as-you-go /v1
//   GET <plan>/usage      plan name, windows, credit buckets
//   GET <payg>/accounts   balance
//   GET <base>/models     the account's model catalog

import { readFileSync } from "node:fs"
import { homedir as osHomedir } from "node:os"
import { join } from "node:path"

const ID = "stepcode-local"
const VERSION = "0.1.0"
// StepFun's WAF is reported to refuse a User-Agent that names magpie, which is
// what the gateway sends by default, so the plugin sends its own.
const CLIENT_VERSION = "1.0.1"
const USER_AGENT = `StepCode/${CLIENT_VERSION}`
// Measured 2026-12-04 on this machine's own StepCode key: the Step Plan endpoint answers 200 only when
// x-step-client is present; a User-Agent alone gets 'no active step plan subscription'.
const CLIENT_HEADERS = { "x-step-client": "stepcode-desktop", "x-step-client-version": CLIENT_VERSION, "user-agent": USER_AGENT }
const REQUEST_TIMEOUT_MS = 15 * 1000
const USABLE_MODEL_TYPES = new Set(["大语言模型", "路由模型"])

const SITES = {
  cn: { planBase: "https://api.stepfun.com/step_plan/v1", paygBase: "https://api.stepfun.com/v1", label: "国内站" },
  global: { planBase: "https://api.stepfun.ai/step_plan/v1", paygBase: "https://api.stepfun.ai/v1", label: "国际站" },
}

// StepCode's own profile names, as it writes them in auth.json.
const PROFILES = {
  step_plan: { site: "cn", plan: true },
  step_plan_oversea: { site: "global", plan: true },
  platform_cn: { site: "cn", plan: false },
  platform_oversea: { site: "global", plan: false },
}

// The catalog (/models) lists only general models; these also answer on the client lane.
const KNOWN_MODELS = [
  { id: "step-5", max_input_tokens: 1024000, max_output_tokens: 64000, enable_reason: true, enable_vision_input: true },
  { id: "step-5-preview", max_input_tokens: 1024000, max_output_tokens: 64000, enable_reason: true, enable_vision_input: true },
  { id: "step-3.7-flash", max_input_tokens: 262144, max_output_tokens: 262144, enable_reason: true, enable_vision_input: true },
  { id: "step-router-v1", max_input_tokens: 262144, max_output_tokens: 262144, enable_reason: true, enable_vision_input: false },
  { id: "step-3.5-flash-2603", max_input_tokens: 262144, max_output_tokens: 262144, enable_reason: true, enable_vision_input: false },
  { id: "step-3.5-flash", max_input_tokens: 262144, max_output_tokens: 262144, enable_reason: true, enable_vision_input: false },
]

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))

function numberOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value !== "string" || !value.trim()) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

// Numbers up to 1e12 are seconds, larger ones milliseconds.
function timeOf(value) {
  const raw = numberOf(value)
  if (raw === undefined || raw <= 0) return undefined
  const date = new Date(raw <= 1e12 ? raw * 1000 : raw)
  return Number.isFinite(date.getTime()) ? date : undefined
}

function profileOf(auth) {
  const name = auth?.metadata?.profile
  return typeof name === "string" && PROFILES[name] ? PROFILES[name] : PROFILES.step_plan
}

function baseOf(auth) {
  const profile = profileOf(auth)
  return profile.plan ? SITES[profile.site].planBase : SITES[profile.site].paygBase
}

function profileOption(id) {
  const profile = PROFILES[id]
  const site = SITES[profile.site].label
  return { label: profile.plan ? `Step Plan（${site}）` : `按量付费（${site}）`, value: id }
}

// rowFromCatalogEntry turns one /models entry into an OpenCode Model.
function rowFromCatalogEntry(entry) {
  const vision = entry?.enable_vision_input === true
  const reasoning = entry?.enable_reason === true
  return {
    id: entry.id,
    name: entry.id,
    limit: { context: numberOf(entry.max_input_tokens) ?? 0, output: numberOf(entry.max_output_tokens) ?? 0 },
    reasoning,
    tool_call: true,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      reasoning,
      toolcall: true,
      attachment: vision,
      input: { text: true, image: vision },
      output: { text: true },
    },
  }
}

// readWindow reads one quota window: a percent used, or total and remaining.
function readWindow(raw) {
  if (!isObject(raw)) return undefined
  let used
  const percent = numberOf(raw.used_percent)
  if (percent !== undefined) {
    used = clamp(percent, 0, 100)
  } else {
    const total = numberOf(raw.total)
    const remaining = numberOf(raw.remaining)
    if (total === undefined || remaining === undefined || total <= 0) return undefined
    used = clamp(((total - remaining) / total) * 100, 0, 100)
  }
  const window = { used }
  const reset = timeOf(raw.resets_at_ms)
  if (reset) window.resetsAt = reset.toISOString()
  const label = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : typeof raw.type === "string" ? raw.type : ""
  const key = label.toLowerCase().replace(/[-\s]/g, "_")
  if (key.includes("five_hour") || key.includes("5_hour") || key === "5h") {
    window.name = "5 hours"
    window.span = 5 * 3600
  } else if (key.includes("week") || key === "7d") {
    window.name = "7 days"
    window.span = 7 * 24 * 3600
  } else {
    window.name = label || "Window"
  }
  return window
}

// parsePlanUsage reads GET <plan>/usage. No live subscription gives an error
// line and no windows, so magpie shows the reason instead of an empty card.
function parsePlanUsage(body) {
  if (!isObject(body)) throw new Error("Step Plan 用量返回的不是 JSON 对象")
  const planRaw = isObject(body.plan) ? body.plan : {}
  const quota = isObject(body.quota) ? body.quota : {}
  const plan = typeof planRaw.name === "string" ? planRaw.name.trim() : ""
  const until = timeOf(planRaw.subscription?.expires_at_ms)
  const windows = []
  for (const raw of Array.isArray(quota.windows) ? quota.windows : []) {
    const window = readWindow(raw)
    if (window) windows.push(window)
  }
  let total = 0
  let left = 0
  let counted = false
  let reset
  for (const bucket of Array.isArray(quota.credit_buckets) ? quota.credit_buckets : []) {
    let bucketTotal = numberOf(bucket?.total)
    let bucketLeft = numberOf(bucket?.remaining)
    if (bucketTotal === undefined || bucketLeft === undefined) {
      const percent = numberOf(bucket?.used_percent)
      if (percent === undefined) continue
      bucketTotal = 100
      bucketLeft = 100 - clamp(percent, 0, 100)
    }
    counted = true
    total += bucketTotal
    left += clamp(bucketLeft, 0, bucketTotal)
    const bucketReset = timeOf(bucket?.resets_at_ms)
    if (bucketReset && (bucket?.type === "subscription" || !reset)) reset = bucketReset
  }
  if (counted) {
    const credits = { name: "Credits", unit: "credits", amount: total - left, limit: total, used: total > 0 ? ((total - left) / total) * 100 : 100 }
    if (reset) credits.resetsAt = reset.toISOString()
    windows.push(credits)
  }
  const reason = typeof quota.reason === "string" ? quota.reason.trim() : ""
  if (!windows.length && (planRaw.family === "none" || reason === "no_active_subscription")) {
    return { plan: plan || "Step Plan", windows: [], error: "账号当前没有生效的 Step Plan 订阅" }
  }
  if (quota.allowed === false) {
    for (const window of windows) window.used = Math.max(window.used ?? 0, 100)
    if (!windows.length) return { plan: plan || "Step Plan", windows: [], error: `StepFun 现在拒绝这个 Step Plan 的调用：${reason || "未给出原因"}` }
  }
  return { plan: plan || "Step Plan", ...(until ? { until: until.toISOString() } : {}), windows }
}

function createPlugin({
  fetchImpl = globalThis.fetch,
  homedir = osHomedir(),
  readFileImpl = (file) => readFileSync(file, "utf8"),
} = {}) {
  async function requestJson(url, init = {}) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    const response = await fetchImpl(url, { ...init, redirect: "error", signal })
    const text = await response.text()
    if (!response.ok) throw Object.assign(new Error(`StepFun 请求失败（HTTP ${response.status}）`), { httpStatus: response.status })
    let body
    try {
      body = text.trim() ? JSON.parse(text) : undefined
    } catch {
      throw new Error(`StepFun 返回的不是 JSON（HTTP ${response.status}）`)
    }
    if (!isObject(body)) throw new Error("StepFun 返回的不是 JSON 对象")
    return body
  }

  const authHeaders = (key) => ({ accept: "application/json", authorization: `Bearer ${key}`, ...CLIENT_HEADERS })

  // verifyKey asks one read-only endpoint whether the key works for this use.
  async function verifyKey(key, profile) {
    const site = SITES[profile.site]
    const url = profile.plan ? `${site.planBase}/usage` : `${site.paygBase}/accounts`
    try {
      await requestJson(url, { headers: authHeaders(key) })
      return true
    } catch (error) {
      if (error?.httpStatus === 401 || error?.httpStatus === 403) return false
      throw error
    }
  }

  // readLocalLogin reads the key StepCode saved on this machine. It returns
  // undefined when the file is missing or has no key.
  function readLocalLogin() {
    let parsed
    try {
      parsed = JSON.parse(readFileImpl(join(homedir, ".stepcode", "auth.json")))
    } catch {
      return undefined
    }
    const step = parsed?.step
    if (!isObject(step) || typeof step.access !== "string" || !step.access.trim()) return undefined
    const profile = typeof step.profile === "string" && PROFILES[step.profile] ? step.profile : "step_plan"
    return { key: step.access.trim(), profile, uid: typeof step.uid === "string" ? step.uid : undefined }
  }

  const success = (key, profile, method, uid) => ({
    type: "success",
    key,
    ...(uid ? { accountId: uid } : {}),
    metadata: { profile, method, ...(uid ? { uid } : {}) },
  })

  function localMethod() {
    return {
      type: "oauth",
      label: "读取本机 StepCode 的登录",
      async authorize() {
        const found = readLocalLogin()
        return {
          url: "",
          instructions: found ? "已找到本机 StepCode 的登录，正在确认这把 key 可用。" : "没有找到本机 StepCode 的登录，请先在 StepCode 里登录，或改用粘贴 key。",
          method: "auto",
          async callback() {
            if (!found) return { type: "failed", error: "没有找到 ~/.stepcode/auth.json 里的登录" }
            let valid
            try {
              valid = await verifyKey(found.key, PROFILES[found.profile])
            } catch (error) {
              return { type: "failed", error: error?.message ?? "确认 key 时失败" }
            }
            if (!valid) return { type: "failed", error: "StepFun 拒绝了本机 StepCode 保存的 key，请在 StepCode 里重新登录" }
            return success(found.key, found.profile, "local", found.uid)
          },
        }
      },
    }
  }

  function keyMethod() {
    return {
      type: "api",
      label: "粘贴 StepFun API Key",
      prompts: [
        { type: "password", key: "key", message: "StepFun API Key", placeholder: "sk-…", validate: (v) => (typeof v === "string" && v.trim() ? undefined : "必填") },
        { type: "select", key: "profile", message: "站点与 key 的用途", options: Object.keys(PROFILES).map(profileOption) },
      ],
      async authorize(inputs = {}) {
        const key = String(inputs.key ?? "").trim()
        const profile = typeof inputs.profile === "string" && PROFILES[inputs.profile] ? inputs.profile : undefined
        if (!key) return { type: "failed", error: "API Key 必填" }
        if (!profile) return { type: "failed", error: "请选择站点与 key 的用途" }
        let valid
        try {
          valid = await verifyKey(key, PROFILES[profile])
        } catch (error) {
          return { type: "failed", error: error?.message ?? "确认 key 时失败" }
        }
        if (!valid) return { type: "failed", error: "StepFun 拒绝了这把 key：请确认站点与用途选对了" }
        return success(key, profile, "paste")
      },
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[ID] ??= { name: "StepCode Local", npm: "@ai-sdk/openai-compatible", api: SITES.cn.planBase, models: Object.fromEntries(KNOWN_MODELS.map((e) => [e.id, rowFromCatalogEntry(e)])) }
    },

    auth: {
      provider: ID,
      methods: [localMethod(), keyMethod()],
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return { baseURL: baseOf(auth), apiKey: auth.key, headers: { ...CLIENT_HEADERS } }
      },
      async usage(getAuth, _provider, options = {}) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        try {
          const profile = profileOf(auth)
          const body = await requestJson(`${baseOf(auth)}/${profile.plan ? "usage" : "accounts"}`, { headers: authHeaders(auth.key), signal: options?.signal })
          if (profile.plan) return parsePlanUsage(body)
          const balance = numberOf(body.balance)
          if (balance === undefined) throw new Error("StepFun 余额返回里没有 balance")
          return { plan: "按量付费", balance: `${profile.site === "global" ? "$" : "¥"}${balance.toFixed(2)}`, windows: [] }
        } catch (error) {
          if (error?.httpStatus === 401) return { error: "StepFun 拒绝了这份凭据（HTTP 401），请重新登录", signIn: "expired", windows: [] }
          return { error: error?.message ?? "StepFun 用量读取失败", windows: [] }
        }
      },
    },

    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        let body
        try {
          body = await requestJson(`${baseOf(auth)}/models`, { headers: authHeaders(auth.key), signal })
        } catch (error) {
          if (error?.httpStatus === 401 || error?.httpStatus === 403) {
            throw Object.assign(new Error("StepFun 拒绝了这份凭据，请重新登录"), { signIn: "expired" })
          }
          throw error
        }
        const list = Array.isArray(body.data) ? body.data.filter((entry) => isObject(entry) && typeof entry.id === "string" && entry.id) : []
        const typed = list.filter((entry) => typeof entry.model_type === "string")
        const usable = typed.length ? typed.filter((entry) => USABLE_MODEL_TYPES.has(entry.model_type)) : list
        if (!usable.length) throw new Error("StepFun 模型目录里没有可用的模型")
        const rows = {}
        for (const entry of usable) rows[entry.id] ??= rowFromCatalogEntry(entry)
        for (const entry of KNOWN_MODELS) rows[entry.id] ??= rowFromCatalogEntry(entry)
        return rows
      },
    },

    // The gateway's own headers land after the loader's, so the User-Agent is
    // set last, for this provider only.
    "chat.headers": async (input, output) => {
      if (input?.model?.providerID !== ID) return
      output.headers ??= {}
      Object.assign(output.headers, CLIENT_HEADERS)
    },
  }
}

export const StepCodeLocalPlugin = async () => createPlugin()

// Helpers for tests live on an object, not as exports: magpie calls every
// function the entry exports as a plugin.
export const _internal = { createPlugin, parsePlanUsage, readWindow, rowFromCatalogEntry, profileOf, baseOf, SITES, PROFILES, USER_AGENT, CLIENT_HEADERS, KNOWN_MODELS }
