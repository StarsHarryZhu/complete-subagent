/**
 * `switch_child_model`: a parent moves one of its subagents to another listed
 * model, and the subagent continues its own conversation there, the way a user
 * switches models in a chat. Meant first for a child stopped because its model
 * is out of quota (see `outages.ts`), it also serves a child that does poorly.
 *
 * The host fixes a step's model when the step starts, so the choice is recorded
 * for the child's next step: at once for a live child, or as the child comes
 * back to life (`agent/created`) for one the host has put away. A message from
 * the parent then wakes the child, which keeps its session, binding, and grants.
 * @module complete-subagent/host/switch-tool
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { modelKey } from '../shared/settings.ts'
import type { ChildModel } from '../shared/settings.ts'
import { chooseRoute } from './models.ts'
import type { Route } from './models.ts'
import type { ModelOutages } from './outages.ts'
import type { BindingStore } from './store.ts'
import { SWITCH_TOOL } from './types.ts'
import type { AgentLike, AgentsLike, LlmLike, SessionControllerLike, SubagentsLike } from './types.ts'

/** What the tool reads. */
export interface SwitchToolDeps {
  readonly store: BindingStore
  readonly outages: ModelOutages
  readonly subagents: SubagentsLike
  /** The LLM runtime, read at call time because it is optional. */
  readonly llm: () => LlmLike | undefined
  /** Live agents, to switch a child at once. */
  readonly agents: () => AgentsLike | undefined
  /** 0.2.1-rc.5's session controller, which records a selection where `agent.model` is missing. */
  readonly sessionController: () => SessionControllerLike | undefined
  /** Routes waiting for children the host has put away, applied when each comes back. */
  readonly pendingRoutes: Map<string, Route>
}

/** The arguments of one call. */
interface SwitchArgs {
  readonly agent_id: string
  readonly model: string
  readonly reasoning_effort?: string
  readonly message?: string
}

/**
 * Record a route for an agent's next step, on any supported host.
 * @param agent - a live agent.
 * @param route - provider, model, and the effort when one is chosen.
 * @param sessionController - the session controller, for 0.2.1-rc.5.
 * @throws when the host offers neither way.
 */
export function selectRoute(agent: AgentLike, route: Route, sessionController: SessionControllerLike | undefined): void {
  const selection = { provider: route.provider, model: route.model, ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort } }
  if (typeof agent.model?.select === 'function') {
    agent.model.select(selection)
    return
  }
  const select = sessionController?.agents?.selectForNextRequest
  if (typeof select !== 'function') throw new Error('This host cannot change a subagent\'s model.')
  select.call(sessionController?.agents, agent, selection)
}

/**
 * Build the tool for the current model list, which its `model` parameter names.
 * @param models - the settings' model list.
 * @param deps - shared state and services.
 * @returns a registry-ready definition.
 */
export function createSwitchTool(models: readonly ChildModel[], deps: SwitchToolDeps): ToolDefinition {
  return defineTool({
    name: SWITCH_TOOL,
    description: 'Move one of your subagents to another model it may run, and have it continue its own conversation there, '
      + 'from where it stopped, with everything it did so far. Use it when your context says a subagent stopped because its model '
      + 'cannot serve it now (out of quota or rate-limited), or when the error it failed with lies with its model or that model\'s service, '
      + 'instead of delegating the task again; or when a subagent plainly does poorly on its model. Pick a model whose notes fit the task; when none does, ask your user first and switch only with their permission. '
      + 'Its result reaches you as usual when it finishes.',
    parameters: {
      agent_id: { type: 'string', required: true, description: 'The subagent id returned when you started it.' },
      model: {
        type: 'string',
        required: true,
        ...models.length === 0 ? {} : { enum: models.map(modelKey) },
        description: 'The new model as "provider/model", one of those the delegation tools list.',
      },
      reasoning_effort: { type: 'string', description: 'The reasoning effort id on the new model, among those it allows; omitted, its default.' },
      message: { type: 'string', description: 'Anything the subagent should know as it continues; it is told about the switch either way.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agent_id: { type: 'string', required: true },
          model: { type: 'string', required: true },
          reasoning_effort: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Moved subagent ${value.agent_id} to ${value.model}${value.reasoning_effort === undefined ? '' : ` (effort ${value.reasoning_effort})`}. `
          + 'It continues its own conversation; its result reaches you when it finishes.',
      }],
    },
    isConcurrencySafe: () => true,
    async execute(raw, exec) {
      const args = raw as SwitchArgs
      const parent = exec.agent as AgentLike | undefined
      if (parent === undefined) throw new Error(`${SWITCH_TOOL} requires a calling agent`)
      const child = typeof args.agent_id === 'string' ? args.agent_id.trim() : ''
      const binding = deps.store.get(child)
      if (binding?.parent !== parent.id || binding.inherited === true) {
        throw new Error(`"${child}" is not a subagent you started with \`delegate\` or \`delegate_fork\`.`)
      }
      if (deps.outages.refused(child).has(args.model)) {
        throw new Error(`${args.model} already refused this subagent; choose another model, or leave it if none is left.`)
      }
      const route = await chooseRoute({
        parent,
        models,
        request: { model: args.model, reasoning_effort: args.reasoning_effort },
        llm: deps.llm(),
        signal: exec.signal,
        ownModel: false,
      })
      if (route === undefined) throw new Error('No model is listed for subagents, so there is nothing to switch to.')
      exec.signal.throwIfAborted()
      const before = deps.outages.get(child)
      const live = deps.agents()?.get(child)
      if (live === undefined) deps.pendingRoutes.set(child, route)
      else selectRoute(live, route, deps.sessionController())
      const effort = route.reasoningEffort === undefined ? '' : ` (effort ${route.reasoningEffort})`
      const reason = before === undefined ? 'your parent chose it' : `${before.model} could not serve you`
      const note = args.message?.trim()
      const text = `[model switch] You now run on ${modelKey(route)}${effort}, because ${reason}. Continue your task from where you stopped; `
        + `everything you did so far is above.${note === undefined || note === '' ? '' : ` Your parent adds: ${note}`}`
      try {
        await deps.subagents.sendMessage(parent, child, [{ type: 'text', text }], { signal: exec.signal })
      } catch (error) {
        deps.pendingRoutes.delete(child)
        throw error
      }
      deps.outages.resolve(child)
      deps.outages.switched(child, modelKey(route))
      return { agent_id: child, model: modelKey(route), ...route.reasoningEffort === undefined ? {} : { reasoning_effort: route.reasoningEffort } }
    },
  })
}
