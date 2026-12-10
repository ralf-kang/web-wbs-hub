import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { subscribeProjectEvents } from '@/lib/sse-bus'

export const dynamic = 'force-dynamic'

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    await requireProjectRole(projectId, 'VIEWER')

    const encoder = new TextEncoder()
    let cleanup: (() => void) | null = null

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            )
          } catch {
            // stream closed
          }
        }

        send('connected', { projectId, timestamp: new Date().toISOString() })

        const unsubscribe = subscribeProjectEvents(projectId, (ev) => {
          send('update', ev)
        })

        const heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'))
          } catch {
            clearInterval(heartbeat)
          }
        }, 25000)

        cleanup = () => {
          clearInterval(heartbeat)
          unsubscribe()
        }

        request.signal.addEventListener('abort', () => {
          cleanup?.()
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
      },
      cancel() {
        cleanup?.()
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    })
  } catch (err) {
    return handleApiError(err)
  }
}
