/**
 * Agent tool: task_board_add_tasks. The model-facing counterpart of the
 * board's manual form — an agent (usually a sub-agent that analyzed the
 * conversation) submits a batch of structured tasks, which stage in the host
 * inbox and flow to open board tabs over the SSE route.
 */
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { IngestedStatus, TaskRecord } from './core/tasks.ts'
import { normalizeSteps, normalizeTextField } from './core/tasks.ts'
import type { HostTaskInbox } from './host-inbox.ts'

/** One text content block (the only render shape this tool emits). */
function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/** The wire shape the model sends (title required; the rest optional). */
export interface AddTasksArgs {
  tasks: Array<{
    title?: string
    description?: string
    prompt?: string
    goal?: string
    steps?: string[]
    reviewGate?: string
    status?: IngestedStatus
  }>
}

/** The canonical output value. */
export interface AddTasksResult {
  added: number
  skipped: number
  tasks: Array<{ id: string; title: string; status: string; steps: number; reviewGate: boolean }>
}

/**
 * Normalize one model payload into a staged task record. The host mints the
 * stable id and timestamps; a payload without a usable title is dropped.
 */
export function toTaskRecord(
  payload: AddTasksArgs['tasks'][number],
  now: number,
  id: string,
): TaskRecord | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  if (typeof record.title !== 'string' || record.title.trim() === '') return undefined
  const steps = Array.isArray(record.steps)
    ? normalizeSteps(record.steps.filter((step): step is string => typeof step === 'string'))
    : undefined
  return {
    id,
    title: record.title.trim(),
    description: typeof record.description === 'string' ? record.description.trim() : '',
    prompt: typeof record.prompt === 'string' ? record.prompt.trim() : '',
    goal: normalizeTextField(typeof record.goal === 'string' ? record.goal : undefined),
    steps,
    reviewGate: normalizeTextField(typeof record.reviewGate === 'string' ? record.reviewGate : undefined),
    status: record.status === 'backlog' || record.status === 'running' ? record.status : 'todo',
    createdAt: now,
    updatedAt: now,
    executions: [],
  }
}

/** Tool dependencies. */
export interface AddTasksToolDeps {
  /** The staged-task queue. */
  inbox: HostTaskInbox
  /** Fan newly staged rows out to open board tabs. */
  onAdded: (tasks: TaskRecord[]) => void
  /** Clock; defaults to Date.now. */
  now?: () => number
}

/** The add-tasks tool. */
export function taskBoardAddTasksTool(deps: AddTasksToolDeps) {
  const now = deps.now ?? (() => Date.now())
  return defineTool({
    name: 'task_board_add_tasks',
    description: 'Add one or more tasks to the DSH web GUI task board (看板). Each task lands in a column: 待规划 (backlog), 待办 (todo), or immediately-started real execution (running). '
      + 'Use when the user asks to put conversation tasks, plans, or next steps onto the task board, e.g. "将对话中待完成的任务添加到任务看板中". '
      + 'Prefer submitting the whole batch in one call. Mark a task running only when it should start a real agent session right now (execution spends API quota); everything else goes to todo or backlog. '
      + 'Fields: title (short name), goal (what done means), steps (ordered execution steps), reviewGate (who or what must sign off before the task is done), description (context), prompt (the full instruction sent to the executing agent; defaults to the title when empty).',
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        description: 'The tasks to add (one entry per task; submit them all in one call).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', required: true, description: 'Short task name shown on the card.' },
            description: { type: 'string', description: 'Context, scope, and acceptance notes (optional).' },
            prompt: { type: 'string', description: 'The full instruction sent to the executing agent when this task runs; falls back to the title when empty.' },
            goal: { type: 'string', description: 'The task goal: what "done" means (optional).' },
            steps: { type: 'array', description: 'Ordered execution steps (optional).', items: { type: 'string' } },
            reviewGate: { type: 'string', description: 'Review/approval gate: who or what must sign off before this task is done (optional).' },
            status: { type: 'string', description: "Initial column: 'backlog' (待规划), 'todo' (待办, default), or 'running' (立即开工 — starts a real agent session now and spends API quota).", enum: ['backlog', 'todo', 'running'] },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          added: { type: 'integer', required: true },
          skipped: { type: 'integer', required: true },
          tasks: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                status: { type: 'string', required: true },
                steps: { type: 'integer', required: true },
                reviewGate: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value: { added?: number; skipped?: number; tasks?: Array<{ id: string; title: string; status: string }> }) => {
        const tasks = value.tasks ?? []
        const lines = [
          `added ${value.added ?? 0}, skipped ${value.skipped ?? 0}`,
          ...tasks.map(task => `${task.id} ${task.status} ${task.title}`),
        ]
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      const payloads = Array.isArray((args as AddTasksArgs).tasks) ? (args as AddTasksArgs).tasks : []
      const staged: TaskRecord[] = []
      let invalid = 0
      for (const payload of payloads) {
        const task = toTaskRecord(payload, now(), randomUUID())
        if (task === undefined) invalid++
        else staged.push(task)
      }
      const { added } = deps.inbox.append(staged)
      if (added.length > 0) deps.onAdded(added)
      const result: AddTasksResult = {
        added: added.length,
        skipped: staged.length - added.length + invalid,
        tasks: added.map(task => ({
          id: task.id,
          title: task.title,
          status: task.status,
          steps: task.steps?.length ?? 0,
          reviewGate: task.reviewGate !== undefined,
        })),
      }
      return result
    },
  })
}
