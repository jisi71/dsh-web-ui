/**
 * Host loader entry for the task-board plugin.
 *
 * The board's UI is browser work (DOM, localStorage, driving the client
 * runtime's session services over the wire), but the host half owns the
 * agent-facing surfaces: a runtime skill that teaches agents the
 * conversation-to-board ingest flow, and — behind the agentBridge switch —
 * the task_board_add_tasks tool plus the SSE/ack route pair that delivers
 * agent-ingested tasks to open board tabs.
 *
 * The ingest instructions ride a skill instead of a system-prompt section on
 * purpose: a system-prompt section would bill its full text against every
 * agent conversation, while a skill costs each conversation only its catalog
 * line (name + description) and loads the full instructions only when the
 * agent activates it. All surfaces re-sync on settings edits without a
 * restart.
 */

import type { Context } from '@deepseek-ai/cordis'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SkillRegistration } from '@deepseek-ai/dsh-skill'
import z from 'schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import { HostTaskInbox } from './host-inbox.ts'
import { makeTaskBoardRoutes, TaskBoardEventsStream } from './routes.ts'
import { taskBoardAddTasksTool } from './tools.ts'

export const inject = ['tools', 'webServer', 'skills']

/**
 * Settings namespace of the board's skill capability — the section the
 * web settings surface edits. Spelled here rather than imported: the browser
 * half spells the same value and must not depend on a Host package.
 */
export const TASK_BOARD_SETTINGS_NAMESPACE = settingsNamespace('task-board')

/** Skill name (kebab-case, third-party namespace-free). */
export const TASK_BOARD_INGEST_SKILL_NAME = 'task-board-ingest'

/** The one-line catalog routing line every agent sees (the always-on cost). */
export const TASK_BOARD_INGEST_SKILL_DESCRIPTION = '把对话中的待办任务、计划与执行步骤整理成结构化任务并写入 DSH Web GUI 任务看板（含任务名/目标/执行步骤/审核门禁/初始状态）。当用户说「把对话中的任务加入任务看板」「将待完成的任务添加到任务看板」「梳理对话并建任务」时使用此技能。'

/** Extra routing guidance appended to the catalog line. */
export const TASK_BOARD_INGEST_SKILL_WHEN_TO_USE = '用户要求在对话中产出任务规划后将其收录进看板时；任务看板插件（dsh-task-board）已安装即可用。'

/**
 * The full skill body — loaded into context only when the skill is
 * activated. It describes the sub-agent flow, the structured task fields,
 * the status semantics, and the submit tool.
 */
export const TASK_BOARD_INGEST_SKILL_CONTENT = [
  '# 把对话任务收录进任务看板',
  '',
  '当用户要求把当前对话中讨论出的待办事项、任务规划或执行步骤收录进 DSH 任务看板时，按以下流程执行。',
  '',
  '## 流程',
  '',
  '1. 派生一个上下文干净的子 agent（fresh subagent，不带本对话既有上下文），把本对话中与任务相关的原始素材（讨论结论、计划、执行步骤、验收要求、需要谁来把关等）整理后交给它。',
  '2. 让子 agent 把每一项待办整理成一个结构化任务，字段要求：',
  '   - title（任务名）：简短、动作明确',
  '   - goal（目标）：这个任务达成什么才算完成',
  '   - steps（执行步骤）：有序列表，每步可执行',
  '   - reviewGate（审核门禁）：完成前需要谁或什么把关（没有则省略）',
  '   - description（描述）：背景、范围与验收补充',
  '   - prompt（执行指令）：交给执行 agent 的完整指令；留空则用标题',
  '   - status（初始状态）：backlog（待规划）、todo（待办）、running（立即开工）',
  '3. 由子 agent 调用工具 task_board_add_tasks，一次性提交全部任务。',
  '4. 任务会落到看板对应列；running 的任务会立即启动真实执行（消耗 API 额度，仅在确需立即开工时使用）。',
  '',
  '## 注意',
  '',
  '- 若子 agent 环境无法调用工具，让它返回结构化 JSON，由你代为调用 task_board_add_tasks。',
  '- 同一批任务一次调用提交；工具按任务 id 去重，重复提交不会重复落板。',
  '- GUI 标签页未打开时任务暂存宿主，页面打开后自动落板。',
  '- 任务详情页会展示目标、执行步骤与审核门禁；执行记录与结果也在详情页。',
].join('\n')

/** The skill registration (invocation defaults permit both surfaces). */
export function ingestSkillRegistration(announceToAgent: boolean): SkillRegistration {
  return {
    name: TASK_BOARD_INGEST_SKILL_NAME,
    description: TASK_BOARD_INGEST_SKILL_DESCRIPTION,
    whenToUse: TASK_BOARD_INGEST_SKILL_WHEN_TO_USE,
    content: TASK_BOARD_INGEST_SKILL_CONTENT,
    source: 'bundled',
    invocation: {
      // announceToAgent=false keeps the skill out of model catalogs: agents
      // then learn about the ingest flow only when the user mentions it (the
      // user-facing invocation stays available either way).
      modelInvocable: announceToAgent,
      userInvocable: true,
    },
  }
}

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /**
   * When true (default), the ingest skill is advertised in agent skill
   * catalogs. Set false to keep it out of model catalogs; the user can still
   * invoke the skill explicitly.
   */
  announceToAgent?: boolean
  /** Master switch for the plugin (browser half + host surfaces). */
  enabled?: boolean
  /**
   * When true (default), the host registers the task_board_add_tasks tool and
   * the SSE/ack route pair, so agents can ingest conversation tasks into the
   * board. Set false to keep the board manual-only.
   */
  agentBridge?: boolean
}

export const Config: z<Config> = z.object({
  announceToAgent: z.boolean().default(true),
  enabled: z.boolean().default(true),
  agentBridge: z.boolean().default(true),
})

/** Schema default, re-read for hand-built test contexts (the loader applies them normally). */
const DEFAULT_ANNOUNCE = true
const DEFAULT_AGENT_BRIDGE = true

/** The fully-resolved surface switches (no optional fields downstream). */
interface ResolvedConfig {
  announceToAgent: boolean
  enabled: boolean
  agentBridge: boolean
}

/**
 * Register the board's host surfaces — the ingest skill, the agent bridge
 * tool, and the SSE/ack route pair — gated on the composition entry (and the
 * live settings value once the web settings surface is served). Every
 * surface re-registers whenever the source changes, so a settings edit takes
 * effect without a restart.
 * @param ctx - the plugin context (tools/webServer/skills injected).
 * @param config - resolved plugin config (schema defaults applied by the loader).
 */
export function apply(ctx: Context, config?: Config): void {
  // The live source the surfaces read: the settings section once the web
  // settings surface is served, the composition entry otherwise
  // (installSettingsSection swaps it when the namespace registers).
  let current: () => Config = () => config ?? {}
  const resolve = (): ResolvedConfig => {
    const value = current()
    return {
      announceToAgent: value.announceToAgent ?? DEFAULT_ANNOUNCE,
      enabled: value.enabled ?? true,
      agentBridge: value.agentBridge ?? DEFAULT_AGENT_BRIDGE,
    }
  }

  // The agent bridge: staged-task queue, SSE fan-out, routes, and the tool.
  const inbox = new HostTaskInbox()
  const eventsStream = new TaskBoardEventsStream()
  const routes = makeTaskBoardRoutes(inbox, eventsStream)
  const tool = taskBoardAddTasksTool({
    inbox,
    onAdded: (tasks) => { eventsStream.pushTasks(tasks, 'tasks-added') },
  })

  let disposeSkill: (() => void) | undefined
  let disposeRoutes: (() => void) | undefined
  let disposeTool: (() => void) | undefined

  // Register (or drop) every surface to match the current source. Each group
  // is kept under one disposer: re-registering first tears the old one down
  // so a duplicate-name registration never throws.
  const sync = (): void => {
    if (disposeSkill !== undefined) {
      disposeSkill()
      disposeSkill = undefined
    }
    if (disposeRoutes !== undefined) {
      disposeRoutes()
      disposeRoutes = undefined
    }
    if (disposeTool !== undefined) {
      disposeTool()
      disposeTool = undefined
    }
    const value = resolve()
    if (!value.enabled) return
    disposeSkill = ctx.skills.register(ingestSkillRegistration(value.announceToAgent))
    if (!value.agentBridge) return
    disposeRoutes = ctx.effect(
      () => {
        const disposers = routes.map(route => ctx.webServer.register(route))
        return () => { for (const dispose of disposers) dispose() }
      },
      'dsh-task-board: routes',
    )
    disposeTool = ctx.effect(
      () => {
        const disposer = ctx.tools.register(tool)
        return () => { disposer() }
      },
      'dsh-task-board: tools',
    )
  }

  installSettingsSection(ctx, TASK_BOARD_SETTINGS_NAMESPACE, Config, config ?? {}, {
    setSource: (source) => { current = source },
    onChange: sync,
  })

  // Initial registration from the composition entry (covers deployments with
  // no settings service, whose installSettingsSection never fires its hooks).
  sync()
}
