import { EventEmitter } from 'node:events'

export interface ProjectEvent {
  type: 'tasks_updated' | 'comment_added' | 'comment_updated' | 'reference_added' | 'reference_deleted' | 'project_updated'
  projectId: string
  actorId: string
  actorName: string
  taskId?: string
  summary?: string
  timestamp: string
}

const globalForBus = globalThis as unknown as {
  wbsEventBus: EventEmitter | undefined
}

function getBus(): EventEmitter {
  if (!globalForBus.wbsEventBus) {
    const emitter = new EventEmitter()
    emitter.setMaxListeners(200)
    globalForBus.wbsEventBus = emitter
  }
  return globalForBus.wbsEventBus
}

export function emitProjectEvent(event: ProjectEvent): void {
  getBus().emit(`project:${event.projectId}`, event)
}

export function subscribeProjectEvents(
  projectId: string,
  listener: (event: ProjectEvent) => void
): () => void {
  const bus = getBus()
  const channel = `project:${projectId}`
  bus.on(channel, listener)
  return () => {
    bus.off(channel, listener)
  }
}
