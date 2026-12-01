// OpusClaude 周额度：把宿主机 opclauded account 的只读 JSON 映射成 Magpie 的 auth.usage 返回值。
//
// 契约来自 OpusClaude 官方安装脚本的 oc_plan_json / oc_plan_print：代理模式下运行 `opclauded account`（无参数），
// OPCLAUDE_PROXY_HOME 默认为 <OpusClaude home>/proxy，标准输出是 account-status 的 JSON；只消费
// plan_name、weekly_pct（数字或数字字符串，0 有效）、weekly_unlimited、days_left、ok。其余字段不读、不推断。
// 周额度只用于展示：窗口固定 aside:true，路由不读它，额度与余额续用由 OpusClaude 自己决定。
// 套餐到期：官方 oc_plan_print 只说“约 N 天后到期”（days_left，0 有效），没有精确日期或续费方式；
// 插件在查询时按本地日历往后数 N 天估算一个日期，经 until 交给 Magpie 原生显示，不给 renew。
import path from "node:path"
import { SafeError, TEXT } from "./errors.mjs"
import { runAccount } from "./launch.mjs"

const MAX_PLAN = 64
const WINDOW = "本周额度"
const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const TEXT_OF = (code) => TEXT[code] ?? TEXT.account_failed

// 返回 null 表示“没有给出合法的已用百分比”，绝不填 0 顶替。
export function parsePercent(v) {
  let n
  if (typeof v === "number") n = v
  else if (typeof v === "string" && v.length <= 32) {
    const s = v.trim()
    if (!NUMERIC.test(s)) return null
    n = Number(s)
  } else return null
  if (!Number.isFinite(n) || n < 0 || n > 100000) return null
  return n
}

// 十进制文本（NUMERIC 的格式）精确表示的非负安全整数；不是时返回 null。在转成 Number 之前按文本判断，
// 所以 "0.99999999999999999"、"-1e-400" 这类舍入后像整数的值不会被接受，"1.000…0" 这类整数也不受长度影响。
// 只把至多 16 位的有效数字转成 Number，不构造巨大的字符串或大整数。
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?)(\d+))?$/
function exactWhole(text) {
  const m = DECIMAL.exec(text)
  if (!m || !NUMERIC.test(text)) return null
  const [, sign, int, frac = "", expSign, expDigits = "0"] = m
  const digits = (int + frac).replace(/^0+/, "")
  if (digits === "") return 0 // 任何形式的零（含 -0、0e-400）
  if (sign === "-") return null
  const trimmed = digits.replace(/0+$/, "")
  // 值 = trimmed × 10^e。指数只有在大到 Number 不再精确时才会舍入，那时 |e| 远超任何文本长度，
  // 结论（小于 1 或超出安全整数）不变；Infinity 同样落进下面两个判断
  const e = (expSign === "-" ? -1 : 1) * Number(expDigits) - frac.length + (digits.length - trimmed.length)
  if (e < 0 || trimmed.length + e > 16) return null
  const n = Number(trimmed + "0".repeat(e))
  return Number.isSafeInteger(n) ? n : null
}

// 返回 null 表示“没有给出合法的剩余天数”：只接受非负安全整数值（JSON 数字或数字字符串），0 有效。
// JSON 数字优先用原文（source，由 parseAccountOutput 的 reviver 取得），因为 JSON.parse 已经把它舍入过；
// 运行时不提供原文时退回检查舍入后的数字。
function parseDaysLeft(v, source) {
  if (typeof v === "number") {
    if (typeof source === "string") return exactWhole(source)
    return Number.isSafeInteger(v) && v >= 0 ? v + 0 : null // -0 记为 0
  }
  if (typeof v !== "string") return null
  return exactWhole(v.trim())
}

// 查询时估算的到期时刻：本地日历上的今天往后数 days 天（保留查询时刻，跨夏令时也落在正确的日期），
// 0 就是今天。返回 RFC 3339（UTC）；超出 Date 的范围或 RFC 3339 的四位年份时返回 ""，按没有到期数据处理。
function untilFromDays(days, now) {
  const d = new Date(now.getTime())
  d.setDate(d.getDate() + days)
  const t = d.getTime()
  if (Number.isNaN(t) || d.getUTCFullYear() > 9999) return ""
  return d.toISOString()
}

// 与官方 oc_plan_print 一致：weekly_unlimited 为真时不看 weekly_pct。
const truthy = (v) => v === true || v === 1 || v === "1" || v === "true"

function planName(v) {
  if (typeof v !== "string") return ""
  const s = v.trim()
  if (s === "" || s.length > MAX_PLAN || /[\x00-\x1f\x7f]/.test(s)) return ""
  return s
}

// 文本 -> { plan, unlimited, used, until }；不是 JSON 对象、ok 为 false、weekly_pct 为负数，或一个可用字段都没有时抛固定错误码。
// 有套餐名但 weekly_pct 缺失或非数字：只给套餐，used 为 null（由调用方不给出窗口）。
// days_left 在查询时刻 now 换算成 until；缺失、非整数、负数或换算不出可表示的日期：until 为 ""（不给到期日期），
// 不影响其余字段。只有它换算成功时也算一个可用字段。
export function parseAccountOutput(text, now = new Date()) {
  const bad = () => new SafeError("account_output_invalid")
  // 只记下 days_left 这个键的 JSON 数字原文（reviver 的 context.source），按所在对象存放，只取顶层那一份；
  // reviver 原样返回每个值，其他字段不受影响
  let d
  const sources = new WeakMap()
  const keep = function (key, value, context) {
    if (key === "days_left" && typeof value === "number") sources.set(this, context?.source)
    return value
  }
  try { d = JSON.parse(text, keep) } catch { throw bad() }
  if (!d || typeof d !== "object" || Array.isArray(d)) throw bad()
  if (d.ok === false) throw new SafeError("account_unavailable")
  const plan = planName(d.plan_name)
  const unlimited = truthy(d.weekly_unlimited)
  const days = parseDaysLeft(d.days_left, sources.get(d))
  const until = days === null ? "" : untilFromDays(days, now)
  if (unlimited) return { plan, unlimited, used: null, until }
  const used = parsePercent(d.weekly_pct)
  // 已用百分比是合法数字却为负：不合理，按输出不合法处理。
  const numeric = typeof d.weekly_pct === "number" || (typeof d.weekly_pct === "string" && NUMERIC.test(d.weekly_pct.trim()) && Number.isFinite(Number(d.weekly_pct)))
  if (used === null && numeric && Number(d.weekly_pct) < 0) throw bad()
  if (!plan && !unlimited && used === null && !until) throw bad()
  return { plan, unlimited, used, until }
}

export function usageFromAccount({ plan, unlimited, used, until = "" }) {
  const out = {}
  if (plan) out.plan = plan
  if (until) out.until = until
  if (unlimited) out.windows = [{ name: WINDOW, aside: true, display: "本周额度不限" }]
  else if (used !== null) out.windows = [{ name: WINDOW, used, aside: true }]
  return out
}

// 查询失败或输出不合法：固定文案，不带原始输出、路径或凭据；signIn: kept，不误标账号需要重新登录。
export function usageFailure(code) {
  return { error: TEXT_OF(code), windows: [], signIn: "kept" }
}

// 周额度必须来自现有宿主代理所用的那一份状态：与官方一致，account 的代理状态目录是
// 显式 proxyHome（插件选项 > 宿主环境的 OPCLAUDE_PROXY_HOME），没有时是确认过的 OpusClaude home 下的 proxy。
export function accountProxyHome(settings) {
  return settings.proxyHome || path.join(settings.opusHome, "proxy")
}

export async function accountUsage(settings, options = {}) {
  const { code, out } = await runAccount(settings, { ...options, proxyHome: accountProxyHome(settings) })
  if (code !== 0) throw new SafeError("account_failed")
  return usageFromAccount(parseAccountOutput(out))
}
