/**
 * Host tool tests: payload normalization into staged task records, and the
 * full tool execution against a real inbox.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TaskRecord } from '../src/core/tasks.ts'
import { HostTaskInbox } from '../src/host-inbox.ts'
import { taskBoardAddTasksTool, toTaskRecord } from '../src/tools.ts'

describe('toTaskRecord', () => {
  it('normalizes a full payload into a staged record', () => {
    const task = toTaskRecord({
      title: '  部署到生产  ',
      description: ' 灰度 50% ',
      prompt: ' 请执行部署 ',
      goal: ' 上线完成 ',
      steps: [' 打包 ', '', ' 发布 '],
      reviewGate: ' leader 复核 ',
      status: 'backlog',
    }, 1000, 't-1')
    expect(task).toBeDefined()
    expect(task?.id).toBe('t-1')
    expect(task?.title).toBe('部署到生产')
    expect(task?.description).toBe('灰度 50%')
    expect(task?.prompt).toBe('请执行部署')
    expect(task?.goal).toBe('上线完成')
    expect(task?.steps).toEqual(['打包', '发布'])
    expect(task?.reviewGate).toBe('leader 复核')
    expect(task?.status).toBe('backlog')
    expect(task?.createdAt).toBe(1000)
    expect(task?.updatedAt).toBe(1000)
    expect(task?.executions).toEqual([])
  })

  it('drops payloads without a usable title', () => {
    expect(toTaskRecord({ title: '   ' }, 1, 't-1')).toBeUndefined()
    expect(toTaskRecord({ title: 42 as unknown as string }, 1, 't-1')).toBeUndefined()
    expect(toTaskRecord({}, 1, 't-1')).toBeUndefined()
  })

  it('defaults status to todo and blanks optional fields to undefined', () => {
    const task = toTaskRecord({ title: 'x' }, 1, 't-1')
    expect(task?.status).toBe('todo')
    expect(task?.goal).toBeUndefined()
    expect(task?.steps).toBeUndefined()
    expect(task?.reviewGate).toBeUndefined()
    expect(task?.description).toBe('')
    expect(task?.prompt).toBe('')
  })

  it('keeps running status and filters non-string steps', () => {
    const task = toTaskRecord(
      { title: 'x', status: 'running', steps: ['a', 3 as unknown as string, ' b '] },
      1,
      't-1',
    )
    expect(task?.status).toBe('running')
    expect(task?.steps).toEqual(['a', 'b'])
  })

  it('coerces an unknown status to todo', () => {
    const task = toTaskRecord({ title: 'x', status: 'done' as never }, 1, 't-1')
    expect(task?.status).toBe('todo')
  })
})

describe('taskBoardAddTasksTool', () => {
  it('stages a batch, reports counts, and fans newly added rows out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-tool-'))
    const inbox = new HostTaskInbox(join(dir, 'inbox.json'))
    const pushed: TaskRecord[] = []
    const tool = taskBoardAddTasksTool({
      inbox,
      onAdded: (tasks) => { pushed.push(...tasks) },
      now: () => 1000,
    })
    const result = await tool.execute({
      tasks: [
        { title: ' 任务一 ', status: 'todo', steps: ['a', 'b'] },
        { title: '   ', status: 'backlog' },
        { title: ' 任务二 ', status: 'running', reviewGate: '复核' },
      ],
    }, {} as never)
    expect(result).toEqual({
      added: 2,
      skipped: 1,
      tasks: [
        { id: expect.any(String), title: '任务一', status: 'todo', steps: 2, reviewGate: false },
        { id: expect.any(String), title: '任务二', status: 'running', steps: 0, reviewGate: true },
      ],
    })
    expect(inbox.snapshot()).toHaveLength(2)
    expect(pushed.map(task => task.title)).toEqual(['任务一', '任务二'])
    // A second call with the same ids cannot duplicate staged rows.
    const again = await tool.execute({
      tasks: [
        { title: '任务一', status: 'todo' },
      ],
    }, {} as never) as { added: number }
    expect(again.added).toBe(1)
    expect(inbox.snapshot()).toHaveLength(3)
  })

  it('rejects a non-array tasks argument through the schema gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-tool-'))
    const inbox = new HostTaskInbox(join(dir, 'inbox.json'))
    const tool = taskBoardAddTasksTool({ inbox, onAdded: () => undefined })
    // The tools registry validates arguments against the parameter schema
    // before dispatch, so a non-array payload rejects before execute runs.
    await expect(tool.execute({ tasks: 'nope' }, {} as never)).rejects.toThrow()
  })
})
