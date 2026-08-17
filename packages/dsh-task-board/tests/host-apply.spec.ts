/**
 * Host apply smoke test: the cordis wiring around the ingest skill, the
 * agent tool, and the SSE/ack routes — registration, config gating, live
 * settings re-sync, and teardown. Uses a minimal fake cordis context so the
 * full apply() path runs without a live harness.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply, TASK_BOARD_INGEST_SKILL_NAME, type Config } from '../src/index.ts'

interface FakeSurface {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registered: any[]
}

/** One fake cordis context carrying the surfaces apply() touches. */
function fakeContext(entry: Config = {}) {
  const skills: FakeSurface = { registered: [] }
  const tools: FakeSurface = { registered: [] }
  const routes: FakeSurface = { registered: [] }
  const watchers: Array<() => void> = []
  let source: Config = entry

  const scope = {
    get: (): Config => source,
    watch: (fn: () => void): (() => void) => {
      watchers.push(fn)
      return () => { /* keep the watcher; the fake lives for the test */ }
    },
  }

  const child = {
    settings: {
      register: () => scope,
    },
    effect: (fn: () => (() => void) | void): (() => void) => {
      const inner = fn()
      return () => { inner?.() }
    },
  }

  const ctx = {
    // The settings wiring reads ctx.fiber.state to detect teardown; the fake
    // stays in the running state (0) for the whole test.
    fiber: { state: 0 },
    inject: (deps: string[], callback: (childCtx: typeof child) => void): void => {
      expect(deps).toEqual(['settings'])
      callback(child)
    },
    skills: {
      register: (skill: unknown): (() => void) => {
        skills.registered.push(skill)
        return () => { skills.registered.pop() }
      },
    },
    tools: {
      register: (tool: unknown): (() => void) => {
        tools.registered.push(tool)
        return () => { tools.registered.pop() }
      },
    },
    webServer: {
      register: (route: unknown): (() => void) => {
        routes.registered.push(route)
        return () => { routes.registered.pop() }
      },
    },
    effect: (fn: () => (() => void) | void): (() => void) => {
      const inner = fn()
      return () => { inner?.() }
    },
  }

  return {
    ctx: ctx as unknown as Context,
    skills,
    tools,
    routes,
    /** Simulate a committed settings edit (the settings surface fires the scope watcher). */
    setSource(next: Config): void {
      source = next
      for (const watcher of [...watchers]) watcher()
    },
  }
}

describe('apply', () => {
  it('registers the ingest skill, the tool, and both routes by default', () => {
    const fake = fakeContext()
    apply(fake.ctx)
    expect(fake.skills.registered).toHaveLength(1)
    const skill = fake.skills.registered[0]
    expect(skill.name).toBe(TASK_BOARD_INGEST_SKILL_NAME)
    expect(skill.description).toContain('任务看板')
    expect(skill.content).toContain('task_board_add_tasks')
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    expect(fake.tools.registered).toHaveLength(1)
    expect(fake.tools.registered[0].name).toBe('task_board_add_tasks')
    expect(fake.routes.registered.map((route: { path: string }) => route.path)).toEqual([
      '/api/dsh-task-board/events',
      '/api/dsh-task-board/ack',
    ])
  })

  it('registers nothing when the plugin is disabled', () => {
    const fake = fakeContext({ enabled: false })
    apply(fake.ctx, { enabled: false })
    expect(fake.skills.registered).toHaveLength(0)
    expect(fake.tools.registered).toHaveLength(0)
    expect(fake.routes.registered).toHaveLength(0)
  })

  it('keeps the skill but drops tool and routes when agentBridge is off', () => {
    const fake = fakeContext({ agentBridge: false })
    apply(fake.ctx, { agentBridge: false })
    expect(fake.skills.registered).toHaveLength(1)
    expect(fake.tools.registered).toHaveLength(0)
    expect(fake.routes.registered).toHaveLength(0)
  })

  it('hides the skill from model catalogs when announceToAgent is off', () => {
    const fake = fakeContext({ announceToAgent: false })
    apply(fake.ctx, { announceToAgent: false })
    const skill = fake.skills.registered[0]
    expect(skill.invocation).toEqual({ modelInvocable: false, userInvocable: true })
  })

  it('re-syncs surfaces on a live settings edit', () => {
    const fake = fakeContext()
    apply(fake.ctx)
    expect(fake.skills.registered).toHaveLength(1)
    fake.setSource({ enabled: false })
    expect(fake.skills.registered).toHaveLength(0)
    expect(fake.tools.registered).toHaveLength(0)
    expect(fake.routes.registered).toHaveLength(0)
    fake.setSource({})
    expect(fake.skills.registered).toHaveLength(1)
    expect(fake.tools.registered).toHaveLength(1)
    expect(fake.routes.registered).toHaveLength(2)
  })

  it('honors the composition entry over defaults', () => {
    const fake = fakeContext({ announceToAgent: false })
    apply(fake.ctx, { announceToAgent: false })
    const skill = fake.skills.registered[0]
    expect(skill.invocation.modelInvocable).toBe(false)
  })
})
