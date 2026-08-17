/**
 * Host route tests: the SSE fan-out, the ack route, and the loopback fence.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { createTask } from '../src/core/tasks.ts'
import { HostTaskInbox } from '../src/host-inbox.ts'
import { makeTaskBoardRoutes, TaskBoardEventsStream, TASK_BOARD_API } from '../src/routes.ts'

/** A tiny response double capturing headers, writes, and close handlers. */
class FakeResponse {
  status: number | undefined
  headers: Record<string, unknown> = {}
  writes: string[] = []
  ended = ''
  handlers = new Map<string, Array<() => void>>()
  writeHead(status: number, headers: Record<string, unknown>): void {
    this.status = status
    this.headers = headers
  }
  write(chunk: string): boolean {
    this.writes.push(chunk)
    return true
  }
  end(payload?: string): void {
    if (payload !== undefined) this.ended = payload
  }
  on(event: string, fn: () => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(fn)
    this.handlers.set(event, list)
  }
  fireClose(): void {
    for (const fn of this.handlers.get('close') ?? []) fn()
  }
}

/** A tiny request double (loopback by default; async body for POSTs). */
function fakeRequest(options: { body?: string; remoteAddress?: string; host?: string; method?: string } = {}): IncomingMessage {
  const req = {
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    headers: {
      host: options.host ?? '127.0.0.1:64474',
      'sec-fetch-site': 'same-origin',
      origin: 'http://127.0.0.1:64474',
    },
    method: options.method ?? 'GET',
    on: () => undefined,
  } as unknown as IncomingMessage & { [Symbol.asyncIterator](): AsyncIterator<Buffer> }
  const body = options.body ?? ''
  req[Symbol.asyncIterator] = async function* () {
    if (body !== '') yield Buffer.from(body)
  }
  return req
}

function sampleTask(id: string) {
  return createTask({ title: 'task ' + id, description: '', prompt: '' }, 1, id)
}

describe('TaskBoardEventsStream', () => {
  it('opens a stream and pushes task frames to it', () => {
    const stream = new TaskBoardEventsStream()
    const res = new FakeResponse()
    stream.open(fakeRequest(), res as unknown as ServerResponse)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/event-stream')
    stream.pushTasks([sampleTask('t-1')], 'snapshot')
    expect(res.writes.join('')).toContain('"type":"snapshot"')
    expect(res.writes.join('')).toContain('t-1')
  })

  it('stops pushing to streams that closed', () => {
    const stream = new TaskBoardEventsStream()
    const res = new FakeResponse()
    stream.open(fakeRequest(), res as unknown as ServerResponse)
    res.fireClose()
    stream.pushTasks([sampleTask('t-1')], 'tasks-added')
    expect(res.writes).toHaveLength(0)
  })
})

describe('makeTaskBoardRoutes', () => {
  it('builds the events and ack exact routes', () => {
    const inbox = new HostTaskInbox()
    const routes = makeTaskBoardRoutes(inbox, new TaskBoardEventsStream())
    expect(routes.map(route => route.path)).toEqual([TASK_BOARD_API.events, TASK_BOARD_API.ack])
  })

  it('events handler sends the staged snapshot on connect', () => {
    const inbox = new HostTaskInbox()
    inbox.append([sampleTask('t-1')])
    const [events] = makeTaskBoardRoutes(inbox, new TaskBoardEventsStream())
    const res = new FakeResponse()
    void events.handler(fakeRequest(), res as unknown as ServerResponse)
    expect(res.status).toBe(200)
    expect(res.writes.join('')).toContain('t-1')
  })

  it('events handler rejects non-loopback requests', () => {
    const inbox = new HostTaskInbox()
    const [events] = makeTaskBoardRoutes(inbox, new TaskBoardEventsStream())
    const res = new FakeResponse()
    void events.handler(fakeRequest({ remoteAddress: '10.0.0.5' }), res as unknown as ServerResponse)
    expect(res.status).toBe(403)
  })

  it('ack handler removes staged ids and answers ok', async () => {
    const inbox = new HostTaskInbox()
    inbox.append([sampleTask('t-1'), sampleTask('t-2')])
    const routes = makeTaskBoardRoutes(inbox, new TaskBoardEventsStream())
    const ack = routes[1]
    const res = new FakeResponse()
    await ack.handler(
      fakeRequest({ method: 'POST', body: JSON.stringify({ ids: ['t-1', 'nope'] }) }),
      res as unknown as ServerResponse,
    )
    expect(res.status).toBe(200)
    expect(JSON.parse(res.ended)).toEqual({ ok: true, remaining: 1 })
    expect(inbox.snapshot().map(task => task.id)).toEqual(['t-2'])
  })

  it('ack handler rejects non-loopback requests', async () => {
    const inbox = new HostTaskInbox()
    const [, ack] = makeTaskBoardRoutes(inbox, new TaskBoardEventsStream())
    const res = new FakeResponse()
    await ack.handler(
      fakeRequest({ method: 'POST', remoteAddress: '10.0.0.5', body: JSON.stringify({ ids: ['t-1'] }) }),
      res as unknown as ServerResponse,
    )
    expect(res.status).toBe(403)
  })
})
