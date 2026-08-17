/**
 * The /api/dsh-task-board route family: the SSE fan-out that delivers
 * agent-ingested tasks to open board tabs, and the ack route that lets a tab
 * confirm it has written them to the board ledger.
 *
 * The routes carry a loopback-only trust fence (plus browser same-origin
 * markers), mirroring the pairing routes' fence: the SSE stream reveals task
 * content to anything that connects, and the ack route deletes staged rows,
 * so LAN-exposed dsh web deployments must not serve them to strangers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { TaskRecord } from './core/tasks.ts'
import type { HostTaskInbox } from './host-inbox.ts'

/** Route paths (shared spelling with the browser half). */
export const TASK_BOARD_API = {
  events: '/api/dsh-task-board/events',
  ack: '/api/dsh-task-board/ack',
} as const

/** Cap on JSON request bodies (the ack payload is a short id list). */
const MAX_JSON_BODY_BYTES = 64 * 1024

/** Loopback literal check plus browser same-origin markers (mirrors the pairing routes' fence). */
function isLoopbackRequest(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (hostUrl.hostname !== '127.0.0.1' && hostUrl.hostname !== 'localhost' && hostUrl.hostname !== '[::1]') return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/** One JSON response. */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(payload)
}

/** Read a JSON request body (undefined when too large or unparseable). */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > MAX_JSON_BODY_BYTES) return undefined
    chunks.push(buffer)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** One open board-tab stream. */
interface BoardStream {
  res: ServerResponse
  closed: boolean
}

/** The SSE fan-out from host to browser board tabs. */
export class TaskBoardEventsStream {
  private readonly streams = new Set<BoardStream>()

  /** Open one stream; the response is owned to completion. */
  open(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const stream: BoardStream = { res, closed: false }
    this.streams.add(stream)
    const close = (): void => {
      if (stream.closed) return
      stream.closed = true
      this.streams.delete(stream)
    }
    res.on('close', close)
    req.on('close', close)
  }

  /** Push one tasks frame to every open stream (contained per stream). */
  pushTasks(tasks: readonly TaskRecord[], type: 'snapshot' | 'tasks-added'): void {
    const frame = `data: ${JSON.stringify({ type, tasks })}\n\n`
    for (const stream of this.streams) {
      try {
        stream.res.write(frame)
      } catch {
        stream.closed = true
        this.streams.delete(stream)
      }
    }
  }
}

/**
 * Build the /api/dsh-task-board routes (exact paths).
 * @param inbox - the staged-task queue.
 * @param stream - the SSE fan-out.
 */
export function makeTaskBoardRoutes(inbox: HostTaskInbox, stream: TaskBoardEventsStream): WebRoute[] {
  return [
    {
      kind: 'exact',
      path: TASK_BOARD_API.events,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        // A snapshot frame opens every connection, so tasks staged while the
        // tab was closed (or un-acked) are re-delivered on reconnect.
        stream.open(req, res)
        stream.pushTasks(inbox.snapshot(), 'snapshot')
      },
    },
    {
      kind: 'exact',
      path: TASK_BOARD_API.ack,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await readJsonBody(req)
        const ids = Array.isArray(body?.ids)
          ? (body.ids as unknown[]).filter((id): id is string => typeof id === 'string')
          : []
        const remaining = inbox.ack(ids)
        writeJson(res, 200, { ok: true, remaining })
      },
    },
  ]
}
