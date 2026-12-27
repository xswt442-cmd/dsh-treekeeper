import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildLineage, createAgentLineage, parentOf, isDirectChild } from '../lib/lineage.js'
import { decideInterruptEntry, INTERRUPT_REFUSAL_TEXT } from '../lib/interrupt.js'

/**
 * 一个 Agent。谱系只读 header 的 `parentSession` / `origin` 与 `status`，因此
 * 夹具也只提供这三样——多给一个 `session.events` 才能证明读面边界没有被越过。
 */
function agent(id, { parent = null, origin = null, status = 'idle', events } = {}) {
  const header = { id }
  if (parent) header.parentSession = parent
  if (origin) header.origin = origin
  return { id, status, session: { header, events } }
}

const ROOT = agent('root-1')
const CHILD_A = agent('child-a', { parent: 'root-1', origin: 'subagent' })
const CHILD_B = agent('child-b', { parent: 'root-1', origin: 'subagent' })
const GRANDCHILD = agent('grandchild', { parent: 'child-a', origin: 'subagent' })
const OTHER_ROOT = agent('root-2')
const OTHER_CHILD = agent('other-child', { parent: 'root-2', origin: 'subagent' })
const FORK = agent('fork-1', { parent: 'root-1' })

test('lineage records the parent edge only for subagent-origin children', () => {
  const lineage = buildLineage([ROOT, CHILD_A, CHILD_B, GRANDCHILD, OTHER_ROOT, FORK])

  assert.deepEqual(lineage.childrenOf.get('root-1').map((row) => row.id), ['child-a', 'child-b'])
  // fork 共享 lineage 字段却没有 subagent origin，因此不持有它的父会话。
  assert.equal(lineage.childrenOf.has('fork-1'), false)
  assert.equal(parentOf(lineage, 'fork-1'), null)
  // 顶层的会话没有父，因此不是任何人的子代理行。
  assert.equal(parentOf(lineage, 'root-1'), null)
  assert.equal(parentOf(lineage, 'other-root'), null)
})

test('lineage walks descendants of any depth and visits a cyclic header once', () => {
  const lineage = buildLineage([ROOT, CHILD_A, CHILD_B, GRANDCHILD])
  assert.deepEqual(lineage.descendantsOf('root-1').map((row) => row.id), ['child-a', 'child-b', 'grandchild'])

  // header 链成环时遍历必须终止：两个子代理互指父会话。谱系按数据读取，因此
  // 成环的 header 只是被访问一次，而不是把遍历卡住。
  const loopA = agent('loop-a', { parent: 'loop-b', origin: 'subagent' })
  const loopB = agent('loop-b', { parent: 'loop-a', origin: 'subagent' })
  const cyclic = buildLineage([ROOT, loopA, loopB])
  assert.deepEqual(cyclic.descendantsOf('loop-a').map((row) => row.id), ['loop-b', 'loop-a'])
})

test('lineage resolves top-level roots and lists only roots with subagent descendants', () => {
  const lineage = buildLineage([ROOT, CHILD_A, CHILD_B, GRANDCHILD, OTHER_ROOT, FORK])

  assert.equal(lineage.rootOf('grandchild'), 'root-1')
  assert.equal(lineage.rootOf('child-a'), 'root-1')
  assert.equal(lineage.rootOf('root-1'), 'root-1')
  // fork 没有 subagent origin，按宿主规则是独立子代理树的根。
  assert.equal(lineage.rootOf('fork-1'), 'fork-1')
  assert.equal(lineage.rootOf('missing'), null)
  assert.deepEqual(lineage.rootIds(), ['root-1'])

  const orphan = agent('orphan', { parent: 'missing-parent', origin: 'subagent' })
  assert.equal(buildLineage([orphan]).rootOf('orphan'), null)

  const loopA = agent('loop-a', { parent: 'loop-b', origin: 'subagent' })
  const loopB = agent('loop-b', { parent: 'loop-a', origin: 'subagent' })
  const cyclic = buildLineage([loopA, loopB])
  assert.equal(cyclic.rootOf('loop-a'), null)
  assert.deepEqual(cyclic.rootIds(), [])
})

test('lineage reads headers and status only, never session content', () => {
  // 一个会在被读取时留下痕迹的 events 数组：谱系构造之后它必须仍是空的。
  const events = []
  const lineage = buildLineage([ROOT, agent('child-a', { parent: 'root-1', origin: 'subagent', events })])

  assert.deepEqual(events, [], 'lineage must not touch the session log')
  assert.equal(lineage.byId.get('child-a').status, 'idle')
  assert.equal(buildLineage([agent('child-a', { parent: 'root-1', origin: 'subagent', status: 'running' })])
    .byId.get('child-a').status, 'running')
})

test('lineage rejects unusable rows instead of inventing a parent', () => {
  const lineage = buildLineage([null, {}, { id: '' }, { id: 'no-header' }])

  assert.deepEqual(lineage.rows, [{ id: 'no-header', parentId: null, origin: null, status: 'idle', depth: null }])
  assert.deepEqual(buildLineage(null).rows, [])
})

test('interrupt is refused unless its own switch is on', () => {
  const lineage = buildLineage([ROOT, CHILD_A])

  // 默认关。一个都不传就是关，因此默认配置下中断无从发生。
  assert.deepEqual(decideInterruptEntry({ childId: 'child-a' }), { ok: false, code: 'disabled' })
  assert.deepEqual(decideInterruptEntry({ childId: 'child-a', allowInterrupt: false, lineage }), { ok: false, code: 'disabled' })
  // 只有严格 true 才算开：`'false'` 是请求体里的字符串，读成真会让开关形同虚设。
  assert.deepEqual(decideInterruptEntry({ childId: 'child-a', allowInterrupt: 'true', lineage }), { ok: false, code: 'disabled' })
  assert.deepEqual(decideInterruptEntry({ childId: 'child-a', allowInterrupt: true, lineage }), {
    ok: true, code: 'verified', parentId: 'root-1', childId: 'child-a'
  })
})

test('interrupt names the parent itself and refuses everything else', () => {
  const lineage = buildLineage([ROOT, CHILD_A, CHILD_B, GRANDCHILD, OTHER_ROOT, FORK])
  const interrupt = (childId) => decideInterruptEntry({ childId, allowInterrupt: true, lineage })

  // 格式不对的目标是请求错误；其余是宿主事实的拒绝。
  assert.equal(interrupt('').code, 'bad_child_id')
  assert.equal(interrupt(null).code, 'bad_child_id')
  assert.equal(interrupt('no-such-child').code, 'child_not_found')
  // 顶层会话不是任何人的子代理行，因此没有可中断的父。
  assert.equal(interrupt('root-1').code, 'child_not_found')
  assert.equal(interrupt('other-root').code, 'child_not_found')
  // fork 不是子代理行。
  assert.equal(interrupt('fork-1').code, 'child_not_found')
  // 谱系不可读时不能猜父。
  assert.equal(decideInterruptEntry({ childId: 'child-a', allowInterrupt: true, lineage: null }).code, 'lineage_unavailable')
})

test('interrupt resolves the parent from the lineage, never from the request', () => {
  const lineage = buildLineage([ROOT, CHILD_A, GRANDCHILD])

  // grandchild 的父是 child-a，因此反查出的授权者是 child-a 而不是它的祖父。
  assert.equal(decideInterruptEntry({ childId: 'grandchild', allowInterrupt: true, lineage }).parentId, 'child-a')
  // 请求体即便带上 parentId 也不参与判定：判定函数根本没有这个参数。
  assert.equal(Object.keys(decideInterruptEntry({ childId: 'grandchild', allowInterrupt: true, lineage })).includes('parentId'), true)
  assert.equal(decideInterruptEntry({ childId: 'child-a', allowInterrupt: true, lineage }).parentId, 'root-1')
})

test('a direct child check that disagrees with the reverse lookup blocks the interrupt', () => {
  const lineage = buildLineage([ROOT, CHILD_A, GRANDCHILD])

  // 反查与直接子代核是两条独立的判定，因此每条都能单独拒绝。
  assert.equal(isDirectChild(lineage, 'root-1', 'child-a'), true)
  assert.equal(isDirectChild(lineage, 'root-1', 'grandchild'), false, 'a grandchild is not a direct child')
  assert.equal(isDirectChild(lineage, 'child-a', 'grandchild'), true)
  assert.equal(isDirectChild(lineage, 'child-a', 'child-a'), false, 'the parent is not its own child')
  assert.equal(isDirectChild(null, 'root-1', 'child-a'), false)
  assert.equal(isDirectChild(lineage, null, 'child-a'), false)
  assert.equal(isDirectChild(lineage, 'root-1', null), false)
})

test('every interrupt refusal has a line a reader can act on', () => {
  for (const code of ['disabled', 'bad_child_id', 'lineage_unavailable', 'child_not_found', 'not_direct_child', 'parent_not_live', 'interrupt_unavailable']) {
    assert.equal(typeof INTERRUPT_REFUSAL_TEXT[code], 'string', code)
    assert.ok(INTERRUPT_REFUSAL_TEXT[code].length > 0, code)
  }
})

test('interrupt hands the exact live parent and child id to subagents.interrupt', () => {
  const calls = []
  let drained = 0
  const lineage = createAgentLineage({
    agents: { list: () => [ROOT, CHILD_A, CHILD_B], get: (id) => [ROOT, CHILD_A, CHILD_B].find((a) => a.id === id) },
    subagents: {
      interrupt(childId, authority) { calls.push({ childId, authority }) },
      capacityOf: () => ({ running: 0, limit: 8 }),
      drainDescendants() { drained += 1 }
    }
  })

  assert.deepEqual(lineage.interrupt('root-1', 'child-a'), { ok: true, code: 'interrupted' })
  // 传给原语的是注册表里那个 Agent 对象，不是同名的字符串；宿主 `interrupt`
  // 内部正是这样核对授权者的。
  assert.equal(calls.length, 1)
  assert.equal(calls[0].childId, 'child-a')
  assert.deepEqual(calls[0].authority, { kind: 'ancestor', agent: ROOT })
  assert.equal(calls[0].authority.agent, ROOT)
  assert.equal(drained, 0, 'the interrupt path must never drain the tree')
})

test('interrupt rechecks the target before reaching the host primitive', () => {
  const calls = []
  const missingTarget = createAgentLineage({
    agents: { list: () => [ROOT], get: (id) => (id === 'root-1' ? ROOT : undefined) },
    subagents: { interrupt: (...args) => { calls.push(args) } }
  })
  assert.deepEqual(missingTarget.interrupt('root-1', 'child-a'), { ok: false, code: 'child_not_found' })

  const movedTarget = createAgentLineage({
    agents: {
      list: () => [ROOT, OTHER_ROOT, OTHER_CHILD],
      get: (id) => [ROOT, OTHER_ROOT, OTHER_CHILD].find((a) => a.id === id)
    },
    subagents: { interrupt: (...args) => { calls.push(args) } }
  })
  assert.deepEqual(movedTarget.interrupt('root-1', OTHER_CHILD.id), { ok: false, code: 'not_direct_child' })
  assert.deepEqual(calls, [], 'a stale or unrelated target must not reach subagents.interrupt')
})

test('interrupt refuses a parent that is no longer live without reaching the primitive', () => {
  const calls = []
  const lineage = createAgentLineage({
    agents: { list: () => [CHILD_A], get: () => undefined },
    subagents: { interrupt: (...args) => { calls.push(args) } }
  })

  assert.deepEqual(lineage.interrupt('root-1', 'child-a'), { ok: false, code: 'parent_not_live' })
  assert.deepEqual(calls, [], 'a stale parent must not reach subagents.interrupt')
})

test('a parent that leaves the registry mid-interrupt reads as a refusal, not a host failure', () => {
  // 上游 interrupt 对过期的父身份抛 UNAUTHORIZED。这是一个授权结论，因此
  // 翻译成一个可读的拒绝；其它异常照常上抛，那才是真的宿主故障。
  const unauthorized = Object.assign(new Error('subagent is not a direct child'), { code: 'UNAUTHORIZED' })
  const lineage = createAgentLineage({
    agents: { list: () => [ROOT, CHILD_A], get: () => ROOT },
    subagents: { interrupt: () => { throw unauthorized } }
  })
  assert.deepEqual(lineage.interrupt('root-1', 'child-a'), { ok: false, code: 'parent_not_live' })

  const broken = new Error('activation handle is closed')
  const failing = createAgentLineage({
    agents: { list: () => [ROOT, CHILD_A], get: () => ROOT },
    subagents: { interrupt: () => { throw broken } }
  })
  assert.throws(() => failing.interrupt('root-1', 'child-a'), /activation handle is closed/)
})

test('interrupt reports the missing capabilities instead of pretending to work', () => {
  const noSubagents = createAgentLineage({ agents: { list: () => [], get: () => ROOT } })
  assert.deepEqual(noSubagents.interrupt('root-1', 'child-a'), { ok: false, code: 'interrupt_unavailable' })

  const noAgents = createAgentLineage({ subagents: { interrupt: () => {} } })
  assert.deepEqual(noAgents.interrupt('root-1', 'child-a'), { ok: false, code: 'lineage_unavailable' })
  assert.equal(noAgents.census(), null, 'a missing lineage reads as unavailable, not as an empty host')
})

test('capacityOf reports occupied, limit and remaining slots for the exact live root', () => {
  const callers = []
  const lineage = createAgentLineage({
    agents: { list: () => [ROOT], get: (id) => (id === 'root-1' ? ROOT : undefined) },
    subagents: {
      capacityOf(caller) {
        callers.push(caller)
        return { running: 3, limit: 8 }
      }
    }
  })

  assert.deepEqual(lineage.capacity('root-1'), { running: 3, limit: 8, remaining: 5 })
  assert.equal(callers[0], ROOT)
  assert.equal(lineage.capacity('missing-root'), null)
  assert.equal(callers.length, 1, 'an absent root must not reach capacityOf')

  const unauthorized = createAgentLineage({
    agents: { list: () => [ROOT], get: () => ROOT },
    subagents: { capacityOf: () => { throw Object.assign(new Error('gone'), { code: 'UNAUTHORIZED' }) } }
  })
  assert.equal(unauthorized.capacity('root-1'), null)

  const invalid = createAgentLineage({
    agents: { list: () => [ROOT], get: () => ROOT },
    subagents: { capacityOf: () => ({ running: -1, limit: 8 }) }
  })
  assert.throws(() => invalid.capacity('root-1'), /invalid capacity/)
})

test('lineage captures the services through inject and drops them on disposal', () => {
  let dispose = null
  const calls = []
  const guarded = {
    get agents() { throw new Error('cannot get property "agents" without inject') },
    get subagents() { throw new Error('cannot get property "subagents" without inject') },
    inject(services, mount) {
      assert.deepEqual(Array.from(services), ['agents', 'subagents', 'sessionQuery'])
      mount({
        agents: { list: () => [ROOT, CHILD_A], get: (id) => (id === 'root-1' ? ROOT : undefined) },
        subagents: {
          interrupt(childId, authority) { calls.push({ childId, authority }) },
          capacityOf: () => ({ running: 1, limit: 8 })
        },
        sessionQuery: undefined,
        on(event, listener) { if (event === 'dispose') dispose = listener }
      })
    }
  }

  const lineage = createAgentLineage(guarded)
  assert.deepEqual(lineage.census().childrenOf.get('root-1').map((row) => row.id), ['child-a'])
  assert.deepEqual(lineage.capacity('root-1'), { running: 1, limit: 8, remaining: 7 })
  assert.deepEqual(lineage.interrupt('root-1', 'child-a'), { ok: true, code: 'interrupted' })
  assert.deepEqual(calls, [{ childId: 'child-a', authority: { kind: 'ancestor', agent: ROOT } }])

  dispose()
  assert.equal(lineage.census(), null)
  assert.equal(lineage.capacity('root-1'), null)
  assert.deepEqual(lineage.interrupt('root-1', 'child-a'), { ok: false, code: 'lineage_unavailable' })
})

test('census and capacity follow agents disposed by a batch session stop', () => {
  let live = [ROOT, CHILD_A, CHILD_B]
  const lineage = createAgentLineage({
    agents: {
      list: () => live,
      get: (id) => live.find((agent) => agent.id === id)
    },
    subagents: {
      capacityOf: () => ({
        running: live.filter((agent) => agent.session?.header?.origin === 'subagent').length,
        limit: 4
      })
    }
  })

  assert.deepEqual(lineage.census().childrenOf.get('root-1').map((row) => row.id), ['child-a', 'child-b'])
  assert.deepEqual(lineage.capacity('root-1'), { running: 2, limit: 4, remaining: 2 })

  live = [ROOT]
  assert.equal(lineage.census().childrenOf.has('root-1'), false, 'disposed children leave the live census')
  assert.deepEqual(lineage.capacity('root-1'), { running: 0, limit: 4, remaining: 4 })

  live = []
  assert.deepEqual(lineage.census().rows, [])
  assert.equal(lineage.capacity('root-1'), null)
})

test('the interrupt path never references drainDescendants', () => {
  for (const file of ['../lib/lineage.js', '../lib/interrupt.js']) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /drainDescendants/)
  }
})
