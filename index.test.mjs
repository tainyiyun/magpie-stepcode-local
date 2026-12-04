import assert from "node:assert/strict"
import { test } from "node:test"
import { _internal } from "./index.mjs"

const { createPlugin, parsePlanUsage, rowFromCatalogEntry, profileOf, baseOf, USER_AGENT } = _internal

const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
const home = (step) => ({ homedir: "/h", readFileImpl: () => JSON.stringify({ step }) })

test("parsePlanUsage: windows and credits", () => {
  const result = parsePlanUsage({
    plan: { name: "Pro", subscription: { expires_at_ms: 1790000000000 } },
    quota: {
      allowed: true,
      windows: [{ name: "five_hour", used_percent: 37, resets_at_ms: 1780000000000 }, { name: "weekly", used_percent: 10 }],
      credit_buckets: [{ type: "subscription", total: 1000, remaining: 400, resets_at_ms: 1780000000000 }],
    },
  })
  assert.equal(result.plan, "Pro")
  assert.equal(result.windows.length, 3)
  assert.deepEqual([result.windows[0].name, result.windows[0].span, result.windows[0].used], ["5 hours", 18000, 37])
  assert.equal(result.windows[1].name, "7 days")
  assert.deepEqual([result.windows[2].amount, result.windows[2].limit, result.windows[2].used], [600, 1000, 60])
  assert.ok(result.until)
})

test("parsePlanUsage: no subscription gives a reason, not an empty card", () => {
  const result = parsePlanUsage({ plan: { family: "none" }, quota: { reason: "no_active_subscription" } })
  assert.deepEqual(result.windows, [])
  assert.match(result.error, /没有生效/)
  assert.throws(() => parsePlanUsage([]), /JSON/)
})

test("parsePlanUsage: allowed=false marks windows spent", () => {
  const result = parsePlanUsage({ plan: { name: "Pro" }, quota: { allowed: false, reason: "x", windows: [{ name: "5h", used_percent: 20 }] } })
  assert.equal(result.windows[0].used, 100)
})

test("profile and base default to the Chinese Step Plan", () => {
  assert.equal(baseOf({}), "https://api.stepfun.com/step_plan/v1")
  assert.equal(baseOf({ metadata: { profile: "platform_oversea" } }), "https://api.stepfun.ai/v1")
  assert.equal(profileOf({ metadata: { profile: "nope" } }).plan, true)
})

test("rowFromCatalogEntry maps vision and reasoning", () => {
  const row = rowFromCatalogEntry({ id: "m", max_input_tokens: "1000", max_output_tokens: 100, enable_reason: true, enable_vision_input: true })
  assert.deepEqual(row.limit, { context: 1000, output: 100 })
  assert.deepEqual(row.modalities.input, ["text", "image"])
  assert.equal(row.capabilities.reasoning, true)
})

test("local sign-in: verifies the key, saves profile and uid", async () => {
  const seen = []
  const hooks = createPlugin({ ...home({ access: "sk-test", profile: "step_plan_oversea", uid: "u1" }), fetchImpl: async (url, init) => (seen.push([url, init.headers]), json({})) })
  const flow = await hooks.auth.methods[0].authorize()
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-test")
  assert.equal(result.accountId, "u1")
  assert.equal(result.metadata.profile, "step_plan_oversea")
  assert.equal(seen[0][0], "https://api.stepfun.ai/step_plan/v1/usage")
  assert.equal(seen[0][1]["user-agent"], USER_AGENT)
  assert.ok(!USER_AGENT.toLowerCase().includes("magpie"))
})

test("local sign-in: missing file and refused key fail with a reason", async () => {
  const none = createPlugin({ homedir: "/h", readFileImpl: () => { throw new Error("ENOENT") } })
  const flow = await none.auth.methods[0].authorize()
  assert.equal((await flow.callback()).type, "failed")
  const refused = createPlugin({ ...home({ access: "sk-bad" }), fetchImpl: async () => json({}, 401) })
  assert.match((await (await refused.auth.methods[0].authorize()).callback()).error, /拒绝/)
})

test("pasted key: needs key and profile, then verifies", async () => {
  const hooks = createPlugin({ fetchImpl: async () => json({ balance: 1 }) })
  const method = hooks.auth.methods[1]
  assert.equal((await method.authorize({ key: "", profile: "platform_cn" })).type, "failed")
  assert.equal((await method.authorize({ key: "sk-1" })).type, "failed")
  const ok = await method.authorize({ key: " sk-1 ", profile: "platform_cn" })
  assert.deepEqual([ok.type, ok.key, ok.metadata.profile], ["success", "sk-1", "platform_cn"])
})

test("models: keeps chat and router models, first duplicate wins", async () => {
  const hooks = createPlugin({
    fetchImpl: async () => json({ data: [{ id: "a", model_type: "大语言模型", max_input_tokens: 10 }, { id: "tts", model_type: "语音模型" }, { id: "a", model_type: "大语言模型", max_input_tokens: 99 }, { id: "r", model_type: "路由模型" }] }),
  })
  const rows = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "k" } })
  const keys = Object.keys(rows)
  assert.deepEqual(keys.slice(0, 2), ["a", "r"])
  assert.ok(!keys.includes("tts"))
  assert.ok(keys.includes("step-5") && keys.includes("step-3.5-flash"))
  assert.equal(rows.a.limit.context, 10)
})

test("models: 401 marks the sign-in expired; no key returns the declared list", async () => {
  const hooks = createPlugin({ fetchImpl: async () => json({}, 401) })
  await assert.rejects(hooks.provider.models({ models: {} }, { auth: { type: "api", key: "k" } }), (e) => e.signIn === "expired")
  const declared = { x: 1 }
  assert.equal(await hooks.provider.models({ models: declared }, {}), declared)
})

test("usage: plan, balance, and a refused key", async () => {
  const plan = createPlugin({ fetchImpl: async () => json({ plan: { name: "Pro" }, quota: { windows: [{ name: "5h", used_percent: 5 }] } }) })
  assert.equal((await plan.auth.usage(async () => ({ type: "api", key: "k" }))).windows.length, 1)
  const payg = createPlugin({ fetchImpl: async () => json({ balance: 12.5 }) })
  assert.equal((await payg.auth.usage(async () => ({ type: "api", key: "k", metadata: { profile: "platform_oversea" } }))).balance, "$12.50")
  const refused = createPlugin({ fetchImpl: async () => json({}, 401) })
  assert.equal((await refused.auth.usage(async () => ({ type: "api", key: "k" }))).signIn, "expired")
})

test("loader and chat.headers use the plugin's own client name", async () => {
  const hooks = createPlugin()
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "k", metadata: { profile: "platform_cn" } }))
  assert.equal(loaded.baseURL, "https://api.stepfun.com/v1")
  assert.equal(loaded.headers["user-agent"], USER_AGENT)
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
  const out = { headers: { "user-agent": "magpie/1" } }
  await hooks["chat.headers"]({ model: { providerID: "stepcode-local" } }, out)
  assert.equal(out.headers["user-agent"], USER_AGENT)
  const other = { headers: { "user-agent": "magpie/1" } }
  await hooks["chat.headers"]({ model: { providerID: "openai" } }, other)
  assert.equal(other.headers["user-agent"], "magpie/1")
})
