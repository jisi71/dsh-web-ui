/**
 * Host inbox tests: staging queue append/ack, disk persistence across
 * instances, and corrupt-document tolerance.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createTask } from '../src/core/tasks.ts'
import { HostTaskInbox } from '../src/host-inbox.ts'

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-inbox-'))
  return join(dir, 'inbox.json')
}

function sampleTask(id: string) {
  return createTask({ title: 'task ' + id, description: '', prompt: '' }, 1, id)
}

describe('HostTaskInbox', () => {
  it('starts empty when no file exists', () => {
    const inbox = new HostTaskInbox(tempFile())
    expect(inbox.snapshot()).toEqual([])
  })

  it('stages rows and persists them to disk', () => {
    const path = tempFile()
    const inbox = new HostTaskInbox(path)
    const { added } = inbox.append([sampleTask('t-1'), sampleTask('t-2')])
    expect(added.map(task => task.id)).toEqual(['t-1', 't-2'])
    // A fresh instance re-reads the staged rows from the file.
    const reloaded = new HostTaskInbox(path)
    expect(reloaded.snapshot().map(task => task.id)).toEqual(['t-1', 't-2'])
  })

  it('skips ids already staged', () => {
    const inbox = new HostTaskInbox(tempFile())
    inbox.append([sampleTask('t-1')])
    const { added } = inbox.append([sampleTask('t-1'), sampleTask('t-2')])
    expect(added.map(task => task.id)).toEqual(['t-2'])
    expect(inbox.snapshot()).toHaveLength(2)
  })

  it('acks staged ids and persists the removal', () => {
    const path = tempFile()
    const inbox = new HostTaskInbox(path)
    inbox.append([sampleTask('t-1'), sampleTask('t-2')])
    const remaining = inbox.ack(['t-1'])
    expect(remaining).toBe(1)
    const reloaded = new HostTaskInbox(path)
    expect(reloaded.snapshot().map(task => task.id)).toEqual(['t-2'])
  })

  it('ack with unknown ids leaves the queue untouched', () => {
    const inbox = new HostTaskInbox(tempFile())
    inbox.append([sampleTask('t-1')])
    expect(inbox.ack(['nope'])).toBe(1)
    expect(inbox.snapshot()).toHaveLength(1)
  })

  it('tolerates a corrupt inbox file (starts empty, keeps staging live)', () => {
    const path = tempFile()
    writeFileSync(path, '{not json')
    const inbox = new HostTaskInbox(path)
    expect(inbox.snapshot()).toEqual([])
    inbox.append([sampleTask('t-1')])
    const reloaded = new HostTaskInbox(path)
    expect(reloaded.snapshot().map(task => task.id)).toEqual(['t-1'])
  })

  it('drops invalid staged rows on reload instead of crashing', () => {
    const path = tempFile()
    writeFileSync(path, JSON.stringify([{ id: 'x', title: 42 }]))
    const inbox = new HostTaskInbox(path)
    expect(inbox.snapshot()).toEqual([])
    rmSync(path)
  })
})
