import type { CliActivity } from '../shared/cliProtocol'
import { AppClient } from './appClient'
import type { Context } from './context'
import { CliError } from './errors'

/**
 * Reading asks only an existing listener, with one deadline for connecting, hello and the answer.
 * undefined: no Yogurt answered, so nothing is being worked on right now.
 */
export async function meetingActivity(ctx: Context, connect = AppClient.connect): Promise<CliActivity[] | undefined> {
  let client: AppClient | undefined
  const deadline = AbortSignal.timeout(600)
  try {
    client = await connect(ctx.profile, { timeoutMs: 200, signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline })
    return (await client.request('activity', {})).meetings
  } catch (error) {
    if (!(error instanceof CliError && error.status === 4)) ctx.err(`Live meeting activity unavailable: ${deadline.aborted ? 'Yogurt did not answer in time.' : String((error as Error).message).replace(/\s+/g, ' ')}\n`)
    return undefined
  } finally { client?.close() }
}
