/**
 * Host-side task inbox: the durable staging queue between the agent bridge
 * tool and the browser board.
 *
 * The task ledger lives in the browser (localStorage) and the agent tools run
 * in the host process, so ingested tasks need somewhere to wait until a board
 * tab picks them up. This queue is that waiting room: the tool appends rows
 * here (persisted to disk, so a host restart cannot lose staged work), the
 * SSE route fans them out, and the browser acks ids after applying them to
 * the board. Un-acked rows are re-delivered to every tab that (re)connects,
 * and the browser-side merge dedupes by id, so re-delivery is always safe.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type { TaskRecord } from './core/tasks.ts'
import { parseLedger } from './core/store.ts'

/** Default inbox path (~/.dsh/dsh-task-board-inbox.json). */
export function defaultInboxPath(): string {
  const home = process.env.HOME ?? homedir()
  return join(home, '.dsh', 'dsh-task-board-inbox.json')
}

/** File-backed queue of agent-ingested tasks awaiting browser pickup. */
export class HostTaskInbox {
  private tasks: TaskRecord[]

  /**
   * @param filePath - the inbox document path (tests inject a temp file).
   */
  constructor(private readonly filePath: string = defaultInboxPath()) {
    this.tasks = this.read()
  }

  /** The staged rows in ledger order. */
  snapshot(): TaskRecord[] {
    return this.tasks
  }

  /**
   * Stage rows for browser pickup. Ids already staged are skipped (the tool
   * may re-add after a delivery the browser never acked).
   * @returns the rows that were actually appended.
   */
  append(tasks: readonly TaskRecord[]): { added: TaskRecord[] } {
    const present = new Set(this.tasks.map(task => task.id))
    const added = tasks.filter(task => !present.has(task.id))
    if (added.length === 0) return { added: [] }
    this.tasks = [...this.tasks, ...added]
    this.write()
    return { added }
  }

  /**
   * Drop acked ids (the browser has them on the board).
   * @returns the remaining staged count.
   */
  ack(ids: readonly string[]): number {
    if (ids.length === 0) return this.tasks.length
    const acked = new Set(ids)
    const next = this.tasks.filter(task => !acked.has(task.id))
    if (next.length === this.tasks.length) return this.tasks.length
    this.tasks = next
    this.write()
    return next.length
  }

  private read(): TaskRecord[] {
    if (!existsSync(this.filePath)) return []
    try {
      return parseLedger(readFileSync(this.filePath, 'utf8'))
    } catch (error) {
      console.error('[dsh-task-board] inbox read failed; starting empty', error)
      return []
    }
  }

  private write(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(this.filePath, JSON.stringify(this.tasks, null, 2))
    } catch (error) {
      // Write failures only skip persistence; in-memory staging stays live.
      console.error('[dsh-task-board] inbox write failed (staging skipped)', error)
    }
  }
}
