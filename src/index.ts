/**
 * complete-subagent host plugin.
 *
 * Adds its own delegation tools beside the official ones: `delegate` (a fresh
 * child) and `delegate_fork` (a child that inherits the conversation). The
 * `cwd` a parent passes becomes the child's sub-workspace, `writable_paths`
 * grants more up front, and the child may modify nothing else (besides temp
 * directories). For anything else it asks with `request_write_access`; the
 * parent answers with `answer_write_request`, and can grant or revoke at any
 * time with `grant_write_access` / `revoke_write_access`. A parent may also
 * pick the child's model and reasoning effort among those the user lists in
 * the settings. Children run on the host's subagent runtime; the fence narrows
 * the sandbox policy the host already enforces, and anything a confined agent
 * starts by other means is confined the same way. A bundle that mounts the
 * plugin for its own agent preset sets `presets`, and agents of other presets
 * then see none of it; it may also set `childPreset`, the preset `delegate`
 * children run, `ownModel: false`, which keeps those children on the listed
 * models, and the list itself at run time through the `completeSubagent` service.
 *
 * A parent that may choose among listed models also gets `model_notes_set`,
 * which fills the model notes table every parent on this machine shares; the
 * delegation tools show each listed model's note and ask for research on the
 * models without one (see `host/notes.ts`). It also gets `switch_child_model`:
 * when a child stops because its model is out of quota, the parent's context
 * says so, and the parent moves the child to another listed model, where it
 * continues its own conversation (see `host/outages.ts`).
 *
 * A package that carries its own copy instead of mounting a row calls
 * {@link embed}: that copy keeps its files in the package's own folder, provides
 * no service, and registers its tools and prompt texts only in the contexts it
 * is given (the package's presets), so it and an installed copy never meet.
 * @module complete-subagent
 */

import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, PLUGIN_ID, modelKey, readChildPreset, readMaxDepth, readModels, readOwnModel, readPresets, readTimeout } from './shared/settings.ts'
import type { ChildModel, ChildModelInput } from './shared/settings.ts'
import { withinCall } from './host/call-scope.ts'
import { canStart, createDelegateTool } from './host/delegate.ts'
import { routeOf } from './host/models.ts'
import type { Route } from './host/models.ts'
import { createNotesTool } from './host/notes-tool.ts'
import { ModelNotes, defaultNotesFile } from './host/notes.ts'
import { ModelOutages, outageContext } from './host/outages.ts'
import { createSwitchTool, selectRoute } from './host/switch-tool.ts'
import { isLegacyHost, ToolRestrictions } from './host/legacy.ts'
import { Fence, patchResolve } from './host/policy.ts'
import { childContext, pendingContext } from './host/prompt.ts'
import { RequestBroker } from './host/requests.ts'
import { claimPresets, isClaimed, presetScope, sessionPreset } from './host/scope.ts'
import { BindingStore, defaultStoreDirectory } from './host/store.ts'
import { createAnswerTool, createGrantTool, createRequestTool, createRevokeTool } from './host/tools.ts'
import { ANSWER_TOOL, DELEGATE_TOOLS, GRANT_TOOL, NOTES_TOOL, REQUEST_TOOL, REVOKE_TOOL, SWITCH_TOOL } from './host/types.ts'
import type {
  AgentLike,
  AgentPresetsLike,
  AgentsLike,
  DelegateTool,
  LlmLike,
  SandboxPolicyServiceLike,
  SessionControllerLike,
  SessionEventLike,
  SessionLike,
  SessionProjectionsLike,
  SubagentsLike,
  ToolCallLike,
  WorkingDirectoryLike,
} from './host/types.ts'

export const name = PLUGIN_ID
export const inject = ['tools', 'subagents', 'sandboxPolicy', 'workingDirectory', 'systemPrompt']

export interface Config {
  /** Seconds a parent has to answer a write-access request before it counts as denied. */
  requestTimeoutSeconds: Volatile<number>
  /** Models a parent may choose for a child, with the efforts each allows. */
  models: Volatile<ChildModel[]>
  /** Agent presets whose agents the plugin serves; empty serves every agent. */
  presets: string[]
  /** Agent preset `delegate` children run; empty keeps the parent's. */
  childPreset: string
  /** False keeps `delegate` children off the parent's own model when models are listed. */
  ownModel: boolean
  /** How deep delegation may go from a top-level session; 0 uses the host's subagent setting. */
  maxDepth: number
}

/** `ctx.completeSubagent`: what a bundle that mounts this plugin can change at run time. */
export interface CompleteSubagentService {
  /**
   * Replace the `models` setting until the row reloads, so call it whenever the
   * service appears. Does nothing on a copy without `childPreset`: that is a
   * standalone install, whose list belongs to the user's normal sessions.
   * @param models - the models a parent may choose for a child, in order.
   */
  setChildModels(models: readonly ChildModelInput[]): void
}

/** What a package that carries its own copy decides. */
export interface EmbedOptions {
  /** Where the copy keeps its bindings and its model notes. */
  readonly dataDirectory: string
  /** The agent presets it serves; other copies in this process leave them alone. */
  readonly presets: readonly string[]
  /** The preset `delegate` children run. */
  readonly childPreset: string
  /** How deep delegation may go from a top-level session; 0 uses the host's subagent setting. */
  readonly maxDepth?: number
  /** Tools kept from the agents of a preset, by preset id. */
  readonly withhold?: Readonly<Record<string, readonly string[]>>
}

/** An embedded copy; its children run only the models set here. */
export interface EmbeddedSubagents extends CompleteSubagentService {
  /**
   * Register the tools and prompt texts in one context, for the presets' own
   * scope. They go with that context or with the copy, whichever ends first.
   * @param ctx - a context with the `tools` and `systemPrompt` services.
   * @returns takes them out again.
   */
  mount(ctx: Context): () => void
}

export const Config: z<Config> = z.object({
  requestTimeoutSeconds: z.natural().min(MIN_TIMEOUT_SECONDS).default(DEFAULT_TIMEOUT_SECONDS)
    .description('Seconds a parent agent has to answer a write-access request before it counts as denied').volatile(),
  models: z.array(z.object({
    provider: z.string().min(1).required(),
    model: z.string().min(1).required(),
    reasoningEfforts: z.array(z.string().min(1)).default([]),
  })).default([])
    .description('Models a parent may choose for a child; an empty effort list allows every effort the model supports').volatile(),
  presets: z.array(z.string().min(1)).default([])
    .description('Agent presets whose agents get the tools and prompt texts; empty means every preset'),
  childPreset: z.string().default('')
    .description('Agent preset that children started with delegate run; empty keeps the parent\'s. delegate_fork children always keep it'),
  ownModel: z.boolean().default(true)
    .description('Whether delegate children may run the parent\'s own model. Off, with models listed, they run the first listed model unless the parent names another; delegate_fork children are not affected'),
  maxDepth: z.natural().default(0)
    .description('How deep delegation may go from a top-level session (1: children only, 2: their children too); 0 uses the host\'s subagent setting'),
}) as unknown as z<Config>

/** `AssembleContext` fields the prompt providers read. */
interface AssemblyLike {
  readonly agent?: AgentLike
  readonly scope?: object
}

/** The services this plugin reads, beyond what cordis types. */
interface HostContext {
  readonly tools: {
    register(definition: ToolDefinition, options?: { when?: (context: { agent: AgentLike }) => boolean }): () => void
    get(name: string, scope?: object): ToolDefinition | undefined
    /** Checks each `when` before a step; missing from a host that ignores `when`. */
    readonly resolve?: unknown
  }
  readonly subagents: SubagentsLike
  readonly sandboxPolicy: SandboxPolicyServiceLike
  readonly workingDirectory: WorkingDirectoryLike
  readonly systemPrompt: {
    context(context: { name: string; order: number; text: (context: AssemblyLike) => string; interpolate?: boolean; required?: boolean }): () => void
    getContextOrder(name: 'SUBAGENT_DELEGATION'): number
  }
  get(name: 'llm'): LlmLike | undefined
  get(name: 'agentPresets'): AgentPresetsLike | undefined
  get(name: 'sessionProjections'): SessionProjectionsLike | undefined
  get(name: 'agents'): AgentsLike | undefined
  get(name: 'sessionController'): SessionControllerLike | undefined
  provide(name: 'completeSubagent', value: CompleteSubagentService): () => void
  // oxlint-disable-next-line typescript/no-explicit-any -- host events are typed by packages this plugin does not import.
  on(name: string, listener: (...args: any[]) => unknown): () => void
}

/** The agent an assembly is for: `agent` when the host sets it, else the agent scope key. */
function agentOf(context: AssemblyLike): AgentLike | undefined {
  if (context.agent !== undefined) return context.agent
  const scope = context.scope as Partial<AgentLike> | undefined
  return typeof scope?.id === 'string' && scope.session !== undefined ? scope as AgentLike : undefined
}

/** A live config value, or undefined when `apply` was called without the loader. */
function live(value: { get(): unknown } | undefined): unknown {
  return value?.get()
}

/** One context the tools and prompt texts are registered in. */
interface Site {
  readonly host: HostContext
  /** The model list its delegation tools were built for. */
  key?: string
  tools: (() => void)[]
  readonly rest: (() => void)[]
}

/**
 * Install the fence, the delegation tools, the write-access tools, and the
 * guidance, and provide the `completeSubagent` service.
 * @param ctx - the plugin context; the services in {@link inject} are present.
 * @param config - loaded settings.
 */
export function apply(ctx: Context, config: Config): void {
  const copy = start(ctx, config)
  if (copy === undefined) return
  copy.mount(ctx)
  try {
    (ctx as unknown as HostContext).provide('completeSubagent', { setChildModels: list => copy.setChildModels(list) })
  } catch (error) {
    // Another loaded copy already holds this name; that is a known limit, not a reason to stop.
    ctx.logger.warn(`${PLUGIN_ID}: providing the service failed: ${String(error)}`)
  }
}

/**
 * Run a copy of the plugin for a package's own presets: the fence, requests, and
 * model switching start at once; the tools and prompt texts appear where
 * {@link EmbeddedSubagents.mount} puts them.
 * @param ctx - a context with the services in {@link inject}; its end stops the copy.
 * @param options - what the package decides.
 * @returns the copy, or undefined when this host cannot carry the fence.
 */
export function embed(ctx: Context, options: EmbedOptions): EmbeddedSubagents | undefined {
  const { presets, childPreset, maxDepth = 0 } = options
  return start(ctx, { presets: [...presets], childPreset, maxDepth, ownModel: false }, options)
}

/**
 * Start everything but the registrations.
 * @param ctx - the copy's context.
 * @param config - the settings; a missing one has its default.
 * @param own - set for a copy a package carries.
 * @returns the running copy, or undefined when it stays disabled.
 */
function start(ctx: Context, config: Partial<Config> | undefined, own?: EmbedOptions): EmbeddedSubagents | undefined {
  const host = ctx as unknown as HostContext
  const timeoutMs = (): number => readTimeout(live(config?.requestTimeoutSeconds)) * 1000
  const childPreset = readChildPreset(config?.childPreset)
  const maxDepth = readMaxDepth(config?.maxDepth)
  let bundleModels: ChildModel[] | undefined
  const models = (): ChildModel[] => bundleModels ?? readModels(live(config?.models))
  const presetSources = {
    agentPresets: () => host.get('agentPresets'),
    sessionProjections: () => host.get('sessionProjections'),
  }
  const serves = presetScope(readPresets(config?.presets), presetSources)
  const legacy = isLegacyHost(host.tools)
  const store = new BindingStore(own === undefined ? defaultStoreDirectory() : join(own.dataDirectory, 'children'))
  const notes = new ModelNotes(own === undefined ? defaultNotesFile() : join(own.dataDirectory, 'model-notes.json'))
  const outages = new ModelOutages()
  const pendingRoutes = new Map<string, Route>()
  const broker = new RequestBroker()
  const resolvePolicy = (session: AgentLike['session']) => host.sandboxPolicy.resolve({ session })
  const warn = (message: string): void => {
    try {
      ctx.logger.warn(message)
    } catch {
      // A host call must not fail because its warning could not be logged.
    }
  }
  // The host calls these for every session of every preset, and a throw would
  // fail a step or stop an agent from starting. A plugin failure stays here.
  const guarded = <T>(label: string, fallback: T, run: () => T): T => {
    try {
      return run()
    } catch (error) {
      warn(`${PLUGIN_ID}: ${label} failed: ${String(error)}`)
      return fallback
    }
  }
  const fence = new Fence({ store, workingDirectory: host.workingDirectory, warn })

  let restore: () => void
  try {
    restore = patchResolve(host.sandboxPolicy, (policy, request) => fence.narrow(policy, request))
  } catch (error) {
    warn(`${PLUGIN_ID} is disabled: ${String(error)}`)
    return undefined
  }
  ctx.effect(() => restore)
  if (own !== undefined) ctx.effect(() => claimPresets(own.presets))
  // This listener adds no failure of its own; what `next` throws is the host's pipeline and stays its to handle.
  host.on('tools/execute', (call: ToolCallLike, next: () => Promise<unknown>) => withinCall(call, next))

  // A child that a confined agent starts by other means (the official tools,
  // a workflow) shares that agent's access instead of the whole project. Only
  // a served parent passes it on; a child judged without its live parent is
  // judged by its own preset, which it took from that parent. When the parent's
  // preset cannot be read, the child is confined rather than freed.
  host.on('agent/created', ({ agent }: { agent: AgentLike }) => {
    guarded('storing an inherited binding', undefined, () => {
      const { origin, parentSession } = agent.session.header
      if (origin !== 'subagent' || parentSession === undefined) return
      if (store.get(agent.id) !== undefined || store.get(parentSession) === undefined) return
      if (!guarded('reading the parent preset', true, () => serves((host.get('agents')?.get(parentSession) ?? agent).session))) return
      store.set({ version: 1, child: agent.id, parent: parentSession, workspace: null, grants: [], inherited: true })
    })
    // A child the host put away comes back for the parent's message: give it the model the parent switched it to before its first step.
    const route = pendingRoutes.get(agent.id)
    if (route !== undefined) {
      pendingRoutes.delete(agent.id)
      guarded('switching a returning subagent\'s model', undefined, () => selectRoute(agent, route, host.get('sessionController')))
    }
  })

  // A child of this plugin whose turn ended in an error waits for its parent, which is told what the error was.
  host.on('session/event', (session: SessionLike, event: SessionEventLike) => {
    if (event.type !== 'turn/end' && event.type !== 'turn/start') return
    guarded('following a subagent\'s turn', undefined, () => {
      const binding = store.get(session.id)
      if (binding === undefined || binding.inherited === true) return
      if (event.type === 'turn/start') {
        outages.resolve(session.id)
        return
      }
      const reason = event.data?.reason
      if (reason?.kind === 'completed') outages.finished(session.id)
      if (reason?.kind !== 'error' || reason.error === undefined) return
      const agent = host.get('agents')?.get(session.id)
      const config = session.requestHeader?.()?.config
      const route = agent === undefined ? undefined : routeOf(agent)
      const model = outages.runsOn(session.id) ?? (route !== undefined ? modelKey(route)
        : config?.provider !== undefined && config.model !== undefined ? modelKey({ provider: config.provider, model: config.model }) : 'its model')
      outages.record({ child: session.id, parent: binding.parent, model, failure: reason.error, at: Date.now() })
    })
  })

  const tools = Object.keys(DELEGATE_TOOLS) as DelegateTool[]
  const canDelegate = (agent: AgentLike): boolean => serves(agent.session)
    && tools.some(tool => host.tools.get(tool, agent) !== undefined && canStart(host.subagents, tool, agent, maxDepth))
  const conditions = {
    delegate: (agent: AgentLike): boolean => serves(agent.session) && canStart(host.subagents, 'delegate', agent, maxDepth),
    delegate_fork: (agent: AgentLike): boolean => serves(agent.session) && canStart(host.subagents, 'delegate_fork', agent, maxDepth),
    [REQUEST_TOOL]: (agent: AgentLike): boolean => {
      const binding = store.get(agent.id)
      return binding !== undefined && binding.inherited !== true && serves(agent.session)
    },
    [ANSWER_TOOL]: (agent: AgentLike): boolean => canDelegate(agent) || (broker.pendingFor(agent.id).length > 0 && serves(agent.session)),
    [GRANT_TOOL]: canDelegate,
    [REVOKE_TOOL]: canDelegate,
    [NOTES_TOOL]: (agent: AgentLike): boolean => models().length > 0 && canDelegate(agent),
    [SWITCH_TOOL]: (agent: AgentLike): boolean => models().length > 0 && canDelegate(agent),
  }
  type ToolName = keyof typeof conditions
  const withheld = (tool: string, agent: AgentLike): boolean => own?.withhold !== undefined
    && own.withhold[sessionPreset(agent.session, presetSources) ?? '']?.includes(tool) === true
  const visible = (tool: ToolName, agent: AgentLike): boolean => guarded(`the visibility check of ${tool}`, false, () => conditions[tool](agent) && !withheld(tool, agent))

  // The schemas list the configured models, so settings changes rebuild the tools; notes are read live.
  const deps = {
    store,
    fence,
    broker,
    subagents: host.subagents,
    workingDirectory: host.workingDirectory,
    resolvePolicy,
    timeoutMs,
    llm: () => host.get('llm'),
    childPreset,
    ownModel: readOwnModel(config?.ownModel),
    notes,
    maxDepth,
  }
  const sites = new Set<Site>()
  let disposed = false
  const buildDelegation = (list: readonly ChildModel[]): [ToolName, ToolDefinition][] => [
    ...tools.map(tool => [tool, createDelegateTool(tool, list, deps)] as [ToolName, ToolDefinition]),
    [NOTES_TOOL, createNotesTool(list, { notes, llm: deps.llm })],
    [SWITCH_TOOL, createSwitchTool(list, {
      store,
      outages,
      subagents: host.subagents,
      llm: deps.llm,
      agents: () => host.get('agents'),
      sessionController: () => host.get('sessionController'),
      pendingRoutes,
    })],
  ]
  const register = (site: Site, tool: ToolName, definition: ToolDefinition): (() => void) =>
    site.host.tools.register(definition, { when: ({ agent }) => visible(tool, agent) })
  /** Bring the delegation tools of every site up to the current model list. */
  const refresh = (): void => {
    const list = models()
    const key = JSON.stringify(list)
    const stale = [...sites].filter(site => site.key !== key)
    if (stale.length === 0) return
    // Build first, so a definition that fails to build leaves the old tools in place.
    const definitions = buildDelegation(list)
    for (const site of stale) {
      for (const dispose of site.tools.splice(0)) dispose()
      site.key = key
      for (const [tool, definition] of definitions) site.tools.push(register(site, tool, definition))
    }
  }
  const remove = (site: Site): void => {
    if (!sites.delete(site)) return
    for (const dispose of [...site.tools.splice(0), ...site.rest.splice(0)]) dispose()
  }
  const mount = (target: Context): (() => void) => {
    if (disposed) return () => {}
    const site: Site = { host: target as unknown as HostContext, tools: [], rest: [] }
    sites.add(site)
    target.effect(() => () => remove(site))
    refresh()
    site.rest.push(
      register(site, REQUEST_TOOL, createRequestTool(deps)),
      register(site, ANSWER_TOOL, createAnswerTool(deps)),
      register(site, GRANT_TOOL, createGrantTool(deps)),
      register(site, REVOKE_TOOL, createRevokeTool(deps)),
      ...mountContexts(site.host),
    )
    if (legacy) for (const agent of guarded('listing the live agents', [], () => host.get('agents')?.list?.() ?? [])) sync(agent)
    return () => remove(site)
  }
  ctx.effect(() => () => {
    disposed = true
    for (const site of sites) remove(site)
  })
  host.on('loader/volatile-update', () => {
    guarded('rebuilding the delegation tools', undefined, refresh)
  })

  // This host drops `when`, so the same conditions become per-agent filters. A
  // step reads its tools before `agent/pre-step`, so a change seen there takes
  // effect on the agent's next step; a new agent is filtered before its first.
  // An embedded copy's tools exist only for the agents it serves, and those of a
  // preset it claimed are not for any other copy to filter.
  let sync = (_agent: AgentLike): void => {}
  if (legacy) {
    const restrictions = new ToolRestrictions(Object.keys(conditions), (tool, agent) => visible(tool as ToolName, agent))
    sync = (agent) => {
      if (sites.size === 0 || (own === undefined ? isClaimed(agent.session, presetSources) : !serves(agent.session))) return
      guarded('updating the tool filter', undefined, () => restrictions.sync(agent))
    }
    ctx.effect(() => () => {
      guarded('lifting the tool filters', undefined, () => restrictions.dispose())
    })
    host.on('agent/created', ({ agent }: { agent: AgentLike }) => sync(agent))
    host.on('agent/pre-step', ({ agent }: { agent: AgentLike }, next: () => Promise<unknown>) => {
      sync(agent)
      return next()
    })
    host.on('agent-preset/selected', (sessionId: string) => {
      const agent = guarded('finding the agent of a preset selection', undefined, () => host.get('agents')?.get(sessionId))
      if (agent !== undefined) sync(agent)
    })
    host.on('agent/disposed', ({ agent }: { agent: AgentLike }) => restrictions.forget(agent))
  }

  const mountContexts = (site: HostContext): (() => void)[] => [site.systemPrompt.context({
    name: `${name}:child`,
    order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 1,
    interpolate: false,
    required: true,
    text: context => guarded('the child context', '', () => {
      const agent = agentOf(context)
      const binding = agent === undefined || !serves(agent.session) ? undefined : fence.bindingOf(agent.session)
      return binding === undefined ? '' : childContext(binding, !legacy)
    }),
  }), site.systemPrompt.context({
    name: `${name}:requests`,
    order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 2,
    interpolate: false,
    required: true,
    text: context => guarded('the requests context', '', () => {
      const agent = agentOf(context)
      return agent === undefined || !serves(agent.session) ? '' : pendingContext(broker.pendingFor(agent.id))
    }),
  }), site.systemPrompt.context({
    name: `${name}:outages`,
    order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 3,
    interpolate: false,
    required: true,
    text: context => guarded('the outages context', '', () => {
      const agent = agentOf(context)
      return agent === undefined || !serves(agent.session) ? '' : outageContext(outages.pendingFor(agent.id), models(), child => outages.refused(child))
    }),
  })]

  return {
    mount,
    setChildModels(list) {
      if (childPreset === undefined || disposed) return
      bundleModels = readModels(list)
      guarded('rebuilding the delegation tools', undefined, refresh)
    },
  }
}
