// 子代理的驻留级判定。驻留事实写在 `subagentTiming` 投影里，经
// `sessionQuery.observeSession(childId)` 读——上游客户端自己就用它算时长。DSH 的
// `activity` 只回答「这个子会话还挂在 store 里吗」：一个 turn 早已结束、inbox 空、
// 但 Activation 仍驻留的子代理，在那个字段上与真在跑的那一行没有区别。
//
// 三种判定都是可观测事实，不是告警：
//
//   running         投影里有未闭合的 turn（`active`）。
//   idle-resident   turn 已结算，Agent 仍存活——它占着容量槽，且可以被
//                   `send_message` 继续。这不是异常，是设计。
//   idle-parked     子会话不再挂在 store 里，容量槽已经归还；它只是持久记录
//                   里的一行。
//
// 只有实际空闲时长超过用户可配阈值才升级为 finding，措辞用「驻留 / 空闲」而不叫
// 泄漏：驻留本身是设计，空闲的子代理可以被继续对话。
//
// 判定不到时不猜：缺 sessionQuery、投影读不出来时，那一行不带判定。

import { FINDING_RULE_DESCRIPTION } from './shared.js'

/** 三种可观测的驻留级。`unknown` 表示这一行没有可依据的判定。 */
export const RESIDENCY = Object.freeze(['running', 'idle-resident', 'idle-parked', 'unknown'])

/**
 * 从 `subagentTiming` 投影值判定驻留级。
 *
 * @param {{live: boolean, timing: object|null}} facts
 * @returns {'running'|'idle-resident'|'idle-parked'|'unknown'}
 */
export function residencyOf({ live, timing }) {
  // 不在 agents 注册表里的子会话已经不在 store 中，容量槽已经归还——这由它在册
  // 的来源本身说明，不需要投影来证明。因此这一档先判。
  if (!live) return 'idle-parked'
  if (timing === null || typeof timing !== 'object') return 'unknown'
  // 未闭合的 turn 是最硬的证据：`active` 只在 turn/end 之前存在。
  if (timing.active && Number.isFinite(timing.active.since)) return 'running'
  // 投影读到了却没有开放的 turn，说明最后一个 turn 已经结算，而它仍是存活的
  // Agent，因此占着容量槽。
  return 'idle-resident'
}

/**
 * 这一行已经花了多少 turn 时间（毫秒）。
 *
 * 投影只回答得了累计量：`settledMs` 是已完成 turn 的累计时长，当前 turn 的时长
 * 由 `now - active.since` 得出。它没有记录「最后一个 turn 何时结束」，因此空闲了
 * 多久算不出来——阈值判定因此不建立在空闲时长上，而是建立在这个累计量上：一个
 * 被反复唤醒的驻留子代会累积出可观的时长。
 *
 * @param {object|null} timing - `subagentTiming` 投影值
 * @param {number} now
 * @returns {number|null} 可算出的累计时长；算不出时为 null
 */
export function residencyBusyMs(timing, now) {
  if (timing === null || typeof timing !== 'object') return null
  if (timing.active && Number.isFinite(timing.active.since)) return Math.max(0, now - timing.active.since)
  return Number.isFinite(timing.settledMs) ? timing.settledMs : null
}

/**
 * 这一行已经空闲了多久（毫秒）。`subagentTiming.lastTurnEndedAt` 是最后一个
 * 已关闭 turn 的结束时刻；投影没有记录它时不推测空闲时长。
 *
 * @param {object|null} timing - `subagentTiming` 投影值
 * @param {number} now
 * @returns {number|null} 实际空闲时长；运行中或缺少结束时刻时为 null
 */
export function residencyIdleMs(timing, now) {
  if (timing === null || typeof timing !== 'object') return null
  if (timing.active && Number.isFinite(timing.active.since)) return null
  if (!Number.isFinite(timing.lastTurnEndedAt)) return null
  return Math.max(0, now - timing.lastTurnEndedAt)
}

/**
 * 一条驻留判定的置信度。与进程发现共用同一套三档词表，判据也是同一件事：证据
 * 从哪来。
 *
 *   exact       agents 谱系与 timing 投影都在：子代确实存活，且 turn 状态是投影
 *               读出来的事实。
 *   indicative  只有 catalog 行：子代理在持久记录里，但这一轮没有读到它的投影，
 *               结论因此只到「它在册」这一层。
 */
export function residencyConfidence({ fromLineage, hasTiming }) {
  return fromLineage && hasTiming ? 'exact' : 'indicative'
}

/**
 * 把跨会话谱系与 catalog 行合成一批带驻留级的判定行。
 *
 * 性能边界：只对 agents 里活着的子代读投影。为一个不在注册表里的子会话读投影，
 * 会替它把持久化会话重新准备回内存——那正是 `idle-parked` 这一档要说明的状态，
 * 不该由一次普查把它变活。`listDescendants` 的诊断行没有子会话可读，直接跳过。
 *
 * @param {object} sources
 * @param {Array} [sources.lineageRows] - buildLineage() 的行（全部存活）
 * @param {Array} [sources.catalogRows] - listDescendants() 的行（可能已不在册）
 * @param {(id: string, signal?: AbortSignal) => Promise<object|null>} readTiming - 投影读取
 * @param {{now?: number, signal?: AbortSignal}} opts
 */
export async function classifyResidency({ lineageRows = [], catalogRows = [], readTiming }, { now = Date.now(), signal } = {}) {
  const out = []
  const seen = new Set()

  // 先走 agents 谱系：这些是存活的子代，也是唯一值得读投影的一批。
  for (const row of Array.isArray(lineageRows) ? lineageRows : []) {
    if (!row || row.origin !== 'subagent' || row.parentId === null) continue
    if (seen.has(row.id)) continue
    seen.add(row.id)
    const timing = typeof readTiming === 'function' ? await readTiming(row.id, signal) : null
    if (signal && signal.aborted) return sortResidencyRows(out)
    out.push(residencyRow({ id: row.id, parentId: row.parentId, live: true, timing, now }))
  }

  // 再补 catalog 行：不在谱系里的行说明这个子会话已经不在 store 中，容量槽已经
  // 归还。它在册是事实（indicative），但不必为它读投影。
  for (const row of Array.isArray(catalogRows) ? catalogRows : []) {
    if (!row || row.kind === 'diagnostic') continue
    if (typeof row.id !== 'string' || !row.id || seen.has(row.id)) continue
    seen.add(row.id)
    out.push(residencyRow({
      id: row.id,
      parentId: typeof row.parentId === 'string' ? row.parentId : null,
      live: false,
      timing: null,
      now
    }))
  }

  return sortResidencyRows(out)
}

function residencyRow({ id, parentId, live, timing, now }) {
  const residency = residencyOf({ live, timing })
  return {
    id,
    parentId,
    residency,
    // 有谱系且读到了投影才是确证。缺 sessionQuery 时 `hasTiming` 为 false，这一
    // 行停在 indicative，而不是假装它空闲。
    confidence: residencyConfidence({ fromLineage: live, hasTiming: timing !== null }),
    busyMs: residencyBusyMs(timing, now),
    idleMs: residencyIdleMs(timing, now),
    lastTurnEndedAt: timing && Number.isFinite(timing.lastTurnEndedAt) ? timing.lastTurnEndedAt : null,
    settledMs: timing && Number.isFinite(timing.settledMs) ? timing.settledMs : null,
    lastTurnCompleted: timing && typeof timing.lastTurnCompleted === 'boolean' ? timing.lastTurnCompleted : null
  }
}

/**
 * 一批判定行里的计数。容量按顶层根由 `capacityOf` 单独报告，这里只汇总由投影
 * 观测出的驻留、运行、空闲与无判定数量。
 */
export function residencySummary(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean)
  return {
    resident: list.filter((row) => row.residency === 'running' || row.residency === 'idle-resident').length,
    running: list.filter((row) => row.residency === 'running').length,
    idle: list.filter((row) => row.residency === 'idle-resident' || row.residency === 'idle-parked').length,
    unknown: list.filter((row) => row.residency === 'unknown').length
  }
}

/**
 * 按实际空闲时长从长到短排列判定行；没有 `lastTurnEndedAt` 的行排在最后。
 * 返回新数组，不修改调用方的输入。
 */
export function sortResidencyRows(rows) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
    const aIdle = a && Number.isFinite(a.idleMs) ? a.idleMs : -1
    const bIdle = b && Number.isFinite(b.idleMs) ? b.idleMs : -1
    return bIdle - aIdle
  })
}

/**
 * 超过实际空闲阈值的驻留行升级为一条发现。措辞是「驻留 / 空闲」而不是泄漏：
 * 驻留本身是设计，空闲的子代可以被 `send_message` 继续。只有空闲时长越过用户
 * 可配阈值的行才进入这里，因此这一块默认是空的。
 *
 * @param {Array} rows - classifyResidency() 的输出
 * @param {{thresholdMs: number}} opts
 */
export function residencyFindings(rows, { thresholdMs }) {
  const list = Array.isArray(rows) ? rows : []
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return []
  return list
    .filter((row) => row && row.residency === 'idle-resident'
      && Number.isFinite(row.idleMs) && row.idleMs > thresholdMs)
    .map((row) => ({
      type: 'residency',
      rule: 'subagent.idle-resident',
      provenance: { rule: 'subagent.idle-resident', description: FINDING_RULE_DESCRIPTION['subagent.idle-resident'] },
      // 驻留判定没有 OS 进程，因此 pids 为空：它永远不会成为树杀目标。
      pids: [],
      key: `session:${row.id}`,
      detail: `subagent is resident and idle for ${Math.round(row.idleMs / 60000)} min`,
      evidence: {
        sessionId: row.id,
        parentSessionId: row.parentId,
        residency: row.residency,
        idleMs: row.idleMs,
        lastTurnEndedAt: row.lastTurnEndedAt,
        busyMs: row.busyMs,
        settledMs: row.settledMs
      },
      confidence: row.confidence,
      ownership: {
        scope: 'session',
        via: 'none',
        rootLabel: null,
        depth: null,
        session: row.parentId,
        job: null
      }
    }))
}
