/**
 * Agent bridge (browser half): subscribes the board to the host's SSE task
 * stream so tasks ingested through task_board_add_tasks land on the board
 * without a page reload.
 *
 * The host opens every connection with a snapshot frame (re-delivering rows
 * staged while this tab was closed or un-acked) and pushes 'tasks-added'
 * frames as the tool stages more. Rows are applied through the controller's
 * idempotent ingest, and every delivered id is acked so the host drops it
 * from its staging queue. EventSource reconnects on its own; the ack failure
 * path simply leaves rows staged for the next snapshot.
 */
import type { BoardController } from '../core/controller.ts'
import { isTaskRecord } from '../core/store.ts'
import type { TaskRecord } from '../core/tasks.ts'

/** Route paths (shared spelling with the host half). */
const API = {
  events: '/api/dsh-task-board/events',
  ack: '/api/dsh-task-board/ack',
} as const

/**
 * Subscribe the controller to the host task stream.
 * @param controller - the board controller rows are ingested into.
 * @returns a disposer closing the stream.
 */
export function startAgentBridge(controller: BoardController): () => void {
  const source = new EventSource(API.events)

  const ack = (ids: string[]): void => {
    if (ids.length === 0) return
    void fetch(API.ack, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    }).catch((error: unknown) => {
      // Ack failures only leave rows staged; the next snapshot re-delivers
      // them and the ingest dedupe keeps a re-apply harmless.
      console.error('[dsh-task-board] task ack failed (host will re-deliver)', error)
    })
  }

  source.onmessage = (event: MessageEvent<string>) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(event.data)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const frame = parsed as { type?: unknown; tasks?: unknown }
    if (frame.type !== 'snapshot' && frame.type !== 'tasks-added') return
    if (!Array.isArray(frame.tasks)) return
    const tasks = frame.tasks.filter(isTaskRecord)
    if (tasks.length === 0) return
    controller.ingestTasks(tasks as TaskRecord[])
    // Ack every delivered id: rows already on the board were skipped by the
    // merge, and dropping them from the host staging queue is still correct.
    ack(tasks.map(task => task.id))
  }

  return () => { source.close() }
}
