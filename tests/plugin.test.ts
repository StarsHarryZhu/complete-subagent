import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, embed, inject, name } from '../src/index.ts'
import type { CompleteSubagentService } from '../src/index.ts'
import { currentCall, withinCall } from '../src/host/call-scope.ts'
import { BindingStore, defaultStoreDirectory } from '../src/host/store.ts'
import type { ChildModel } from '../src/shared/settings.ts'
import type { ActivationSpecLike, AgentLike, LlmLike, SandboxPolicy, SandboxPolicyRequest, SessionLike, StartRequestLike, TextBlock, ToolCallLike } from '../src/host/types.ts'
import { childAgent, fakeWorkingDirectory, parentAgent, tempDir } from './helpers.ts'

type Listener = (...args: any[]) => unknown
type Provider = { name: string; text: (context: { agent?: AgentLike }) => string }
type Registered = { definition: { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }; when?: (context: { agent: AgentLike }) => boolean }

/** A live config field the way the loader hands it to `apply`. */
function volatile<T>(value: T) {
  return { value, get() { return this.value } }
}

/**
 * A fake host with just the services and events the plugin uses, and a subagent
 * runtime that creates the child inside the start call. The child runs the
 * agent preset the start selects, else its parent's, as the host records it in
 * the child's header. It reads the start's task at the top level, as hosts from
 * 0.2.2-rc.2 do; with `nestedStart` it reads it under `request`, as older ones
 * do. With `legacy` it behaves like 0.2.1-rc.5: the start is nested, the registry
 * has no `presetForSession`, and `tools.register` drops `when`, leaving per-agent
 * restrictions as the only way to hide a tool.
 */
function fakeHost(root: string, options: { ownResolve?: boolean; failStart?: boolean; providers?: string[]; legacy?: boolean; nestedStart?: boolean } = {}) {
  const legacy = options.legacy === true
  const nestedStart = legacy || options.nestedStart === true
  const failing = new Set<string>()
  const listeners = new Map<string, Listener[]>()
  const disposers: (() => void)[] = []
  const warnings: string[] = []
  class PolicyService {
    resolve(request: SandboxPolicyRequest = {}): SandboxPolicy {
      return { mode: 'workspace-write', workspaceRoot: request.session?.header.cwd ?? root }
    }
  }
  const sandboxPolicy = options.ownResolve === true
    ? { resolve: (request: SandboxPolicyRequest = {}) => new PolicyService().resolve(request) }
    : new PolicyService()
  const tools = new Map<string, Registered>()
  const providers = new Map<string, Provider>()
  const workingDirectory = fakeWorkingDirectory()
  const emit = async (event: string, ...args: unknown[]) => {
    for (const handler of listeners.get(event) ?? []) await handler(...args)
  }
  const listener = (event: string): Listener => {
    const found = listeners.get(event)?.[0]
    if (found === undefined) throw new Error(`no ${event} listener`)
    return found
  }
  const policyOf = (agent: AgentLike) => (sandboxPolicy as PolicyService).resolve({ session: agent.session })
  // Like the host runtime: create the child under the reserved id (which emits
  // agent/created before its first step), then report it.
  const started: { spec: ActivationSpecLike; policyAtCreation: SandboxPolicy }[] = []
  const messages: string[] = []
  const presets = new Map<string, string>()
  const agents = new Map<string, AgentLike>()
  const filters = new Map<string, Set<string>[]>()
  // Tools a preset registered in its own scope: its agents see those instead of global ones of the same name.
  const scopes = new Map<string, Map<string, Registered>>()
  const seen = (tool: string, agent?: AgentLike): Registered | undefined =>
    (agent === undefined || scopes.size === 0 ? undefined : scopes.get(presets.get(agent.id) ?? '')?.get(tool)) ?? tools.get(tool)
  const denied = (tool: string, id: string) => (filters.get(id) ?? []).some(filter => filter.has(tool))
  let presetReads = 0
  let projectionReads = 0
  const agentPresets = legacy ? {} : {
    presetForSession(session: SessionLike) {
      presetReads++
      return presets.get(session.id) ?? null
    },
  }
  const sessionProjections = {
    stateOf(session: SessionLike, key: string) {
      projectionReads++
      return key === 'agentPreset' ? presets.get(session.id) ?? null : undefined
    },
  }
  /** Make an agent live, optionally running a preset. */
  const live = (agent: AgentLike, preset?: string): AgentLike => {
    agents.set(agent.id, agent)
    if (preset !== undefined) presets.set(agent.id, preset)
    if (legacy) {
      Object.assign(agent, {
        ctx: {
          tools: {
            restrict({ deny }: { deny: readonly string[] }) {
              for (const tool of deny) if (seen(tool, agent) === undefined) throw new Error(`unknown global tool ${tool}`)
              const filter = new Set(deny)
              filters.set(agent.id, [...filters.get(agent.id) ?? [], filter])
              return () => filters.set(agent.id, (filters.get(agent.id) ?? []).filter(other => other !== filter))
            },
          },
        },
      })
    }
    return agent
  }
  const subagents = {
    async sendMessage(_sender: AgentLike, _target: string, content: TextBlock[]) {
      messages.push(content.map(block => block.text).join(''))
    },
    getProvider: (provider: string) => (options.providers ?? ['spawn', 'fork']).includes(provider) ? { name: provider } : undefined,
    resolveMaxDepth: () => 1,
    async startActivation(spec: ActivationSpecLike) {
      if (options.failStart === true) {
        started.push({ spec, policyAtCreation: { mode: 'read-only', workspaceRoot: '' } })
        throw new Error('backend refused')
      }
      // Like the real hosts, each generation reads only its own shape: a missing parent fails on its id.
      const task: Partial<StartRequestLike> = nestedStart ? spec.request : { cwd: spec.cwd, prompt: spec.prompt, parent: spec.parent, agentPreset: spec.agentPreset, agentOptions: spec.agentOptions, maxDepth: spec.maxDepth }
      const parent = task.parent as AgentLike
      const child: AgentLike = {
        id: spec.childId,
        ...task.agentOptions === undefined ? {} : { options: task.agentOptions },
        session: { id: spec.childId, header: { id: spec.childId, cwd: parent.session.header.cwd, parentSession: parent.id, origin: 'subagent', delegationDepth: 1 } },
      }
      workingDirectory.directories.set(child.id, task.cwd ?? root)
      live(child, task.agentPreset ?? presets.get(parent.id))
      await emit('agent/created', { agent: child, source: 'new' })
      started.push({ spec, policyAtCreation: policyOf(child) })
      return { childId: child.id }
    },
  }
  const preflights: unknown[] = []
  const llm: LlmLike = {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } }),
    resolveCallConfig: async (config) => { preflights.push(config); return config },
  }
  const services = new Map<string, unknown>()
  // 0.2.1-rc.5's internal agent controller, the only way to pick a model there.
  const controllerSelections: [string, unknown][] = []
  const sessionController = { agents: { selectForNextRequest: (agent: AgentLike, selection: unknown) => { controllerSelections.push([agent.id, selection]) } } }
  const ctx = {
    logger: { warn: (message: string) => warnings.push(message) },
    provide(service: string, value: unknown) {
      if (failing.has('provide')) throw new Error(`service "${service}" has been registered`)
      services.set(service, value)
      const dispose = () => services.delete(service)
      disposers.push(dispose)
      return dispose
    },
    effect(effect: () => unknown) {
      const dispose = effect()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    },
    on(event: string, handler: Listener) {
      listeners.set(event, [...listeners.get(event) ?? [], handler])
      return () => undefined
    },
    get(service: string) {
      if (failing.has(service)) throw new Error(`${service} failed`)
      const registry = { get: (id: string) => agents.get(id), list: () => [...agents.values()] }
      return ({ llm, agentPresets, sessionProjections, agents: registry, ...legacy ? { sessionController } : {} } as Record<string, unknown>)[service]
    },
    tools: {
      register(definition: Registered['definition'], registration: { when?: Registered['when'] } = {}) {
        if (failing.has('register')) throw new Error('register failed')
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        const entry = { definition, ...legacy ? {} : registration }
        tools.set(definition.name, entry)
        return () => { if (tools.get(definition.name) === entry) tools.delete(definition.name) }
      },
      get: (tool: string, scope?: AgentLike) => scope !== undefined && denied(tool, scope.id) ? undefined : seen(tool, scope)?.definition,
      ...legacy ? {} : { resolve: async () => undefined },
    },
    subagents,
    sandboxPolicy,
    workingDirectory,
    systemPrompt: {
      context(provider: Provider) {
        providers.set(provider.name, provider)
        return () => providers.delete(provider.name)
      },
      getContextOrder: () => 120,
    },
  }
  /** A preset's own context: what it registers is its agents' only, and goes when it ends. */
  const presetScope = (preset: string) => {
    const own = new Map<string, Registered>()
    const texts = new Map<string, Provider>()
    const ends: (() => void)[] = []
    scopes.set(preset, own)
    return {
      tools: own,
      texts,
      ctx: {
        ...ctx,
        effect: (effect: () => () => void) => { ends.push(effect()) },
        tools: {
          ...ctx.tools,
          register(definition: Registered['definition'], registration: { when?: Registered['when'] } = {}) {
            if (own.has(definition.name)) throw new Error(`duplicate tool ${definition.name} in ${preset}`)
            own.set(definition.name, { definition, ...legacy ? {} : registration })
            return () => own.delete(definition.name)
          },
        },
        systemPrompt: {
          ...ctx.systemPrompt,
          context(provider: Provider) {
            texts.set(provider.name, provider)
            return () => texts.delete(provider.name)
          },
        },
      },
      end: () => { for (const end of ends.splice(0)) end() },
    }
  }
  /** Run a tool call the way the executor does: the body inside tools/execute. */
  const call = async (tool: string, agent: AgentLike, args: unknown): Promise<unknown> => {
    const registered = seen(tool, agent)
    if (registered === undefined) throw new Error(`${tool} is not registered`)
    const execution: ToolCallLike = { callId: 'call-1', name: tool, arguments: args, agent, signal: new AbortController().signal }
    return listener('tools/execute')(execution, () => registered.definition.execute(args, { ...execution, rootCallId: 'call-1' }))
  }
  return {
    ctx, presetScope, warnings, tools, providers, workingDirectory, listener, started, preflights, call, emit, messages, presets, live, failing, filters, services, controllerSelections,
    /** The host puts a settled child away; it comes back through `agent/created`. */
    putAway: (id: string) => agents.delete(id),
    service: () => services.get('completeSubagent') as CompleteSubagentService,
    agent: (id: string) => agents.get(id) as AgentLike,
    presetReads: () => presetReads,
    projectionReads: () => projectionReads,
    resolve: policyOf,
    text: (provider: string, agent: AgentLike) => providers.get(provider)?.text({ agent }) ?? '',
    visible: (tool: string, agent: AgentLike) => legacy
      ? seen(tool, agent) !== undefined && !denied(tool, agent.id)
      : seen(tool, agent)?.when?.({ agent }) ?? seen(tool, agent) !== undefined,
    dispose: () => disposers.reverse().forEach(dispose => dispose()),
  }
}

const config = (models: ChildModel[] = [], presets?: string[], childPreset?: string, ownModel?: boolean) => ({
  requestTimeoutSeconds: volatile(600),
  models: volatile(models),
  ...presets === undefined ? {} : { presets },
  ...childPreset === undefined ? {} : { childPreset },
  ...ownModel === undefined ? {} : { ownModel },
})
const ALL_TOOLS = ['delegate', 'delegate_fork', 'request_write_access', 'answer_write_request', 'grant_write_access', 'revoke_write_access'] as const
const PARENT_TOOLS = ALL_TOOLS.filter(tool => tool !== 'request_write_access')
const properties = (definition: { parameters: unknown } | undefined) => (definition?.parameters as { properties: Record<string, { enum?: string[] }> }).properties

describe('the plugin', () => {
  let previousHome: string | undefined
  beforeEach(() => {
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = tempDir()
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  it('declares its name and the services it injects', () => {
    expect(name).toBe('complete-subagent')
    expect(inject).toEqual(['tools', 'subagents', 'sandboxPolicy', 'workingDirectory', 'systemPrompt'])
  })

  it('starts a child that is fenced from its first step, and restores everything on dispose', async () => {
    const root = tempDir()
    const host = fakeHost(root)
    apply(host.ctx as never, config() as never)
    const parent = parentAgent('p1', root)
    expect([...host.tools.keys()].sort()).toEqual(['answer_write_request', 'delegate', 'delegate_fork', 'grant_write_access', 'model_notes_set', 'request_write_access', 'revoke_write_access', 'switch_child_model'])
    expect(properties(host.tools.get('delegate')?.definition).model).toBeUndefined()
    expect(host.tools.get('delegate')?.definition.description).toMatch(/^Delegate a self-contained task/u)

    const result = await host.call('delegate', parent, { description: 'Write docs', prompt: 'go', cwd: 'sub', writable_paths: ['README.md'] })
    const [{ spec, policyAtCreation }] = host.started
    expect(result).toEqual({ kind: 'activation', subagentId: spec.childId })
    const task = { cwd: join(root, 'sub'), prompt: [{ type: 'text', text: 'go' }], parent, maxDepth: 1 }
    expect(spec).toMatchObject({ provider: 'spawn', label: 'Write docs', delivery: 'parent', ...task })
    expect(spec.request).toEqual(task)
    expect(spec.agentOptions).toBeUndefined()
    expect(spec.agentPreset).toBeUndefined()
    expect(existsSync(join(root, 'sub'))).toBe(true)
    expect(policyAtCreation.workspaceRoot).toBe(join(root, 'sub'))

    const child = childAgent(spec.childId, parent)
    expect(host.resolve(child).workspaceRoot).toBe(join(root, 'sub'))
    expect(host.resolve(parent).workspaceRoot).toBe(root)
    expect(host.text('complete-subagent:child', child)).toContain(`Sub-workspace: ${join(root, 'sub')}.`)
    expect(host.text('complete-subagent:child', child)).toContain(join(root, 'README.md'))
    expect(host.text('complete-subagent:child', parent)).toBe('')
    for (const [tool, forParent, forChild] of [
      ['request_write_access', false, true],
      ['answer_write_request', true, true],
      ['grant_write_access', true, true],
      ['revoke_write_access', true, true],
      // Nothing to choose among, so nothing to note or switch to.
      ['model_notes_set', false, false],
      ['switch_child_model', false, false],
    ] as const) {
      expect(host.visible(tool, parent), tool).toBe(forParent)
      expect(host.visible(tool, child), tool).toBe(forChild)
    }

    const execution: ToolCallLike = { callId: 'x', name: 'write', arguments: {}, agent: parent, signal: new AbortController().signal }
    expect(await host.listener('tools/execute')(execution, async () => currentCall())).toBe(execution)

    host.dispose()
    expect(host.resolve(child).workspaceRoot).toBe(root)
    expect(host.tools.size).toBe(0)
    expect(host.providers.size).toBe(0)
  })

  it('starts the same child on a host that reads the task under `request`, as before 0.2.2-rc.2', async () => {
    const root = tempDir()
    const host = fakeHost(root, { nestedStart: true })
    apply(host.ctx as never, config([{ provider: 'ds', model: 'pro' }]) as never)
    const parent = parentAgent('p1', root)
    const result = await host.call('delegate', parent, { description: 'Write docs', prompt: 'go', cwd: 'sub', model: 'ds/pro' })
    const [{ spec, policyAtCreation }] = host.started
    expect(result).toEqual({ kind: 'activation', subagentId: spec.childId })
    expect(spec.request).toEqual({ cwd: join(root, 'sub'), prompt: [{ type: 'text', text: 'go' }], parent, agentOptions: { provider: 'ds', model: 'pro' }, maxDepth: 1 })
    expect(policyAtCreation.workspaceRoot).toBe(join(root, 'sub'))
    expect(host.resolve(childAgent(spec.childId, parent)).workspaceRoot).toBe(join(root, 'sub'))
  })

  it('starts a fork on the fork backend, with the chosen model and effort', async () => {
    const root = tempDir()
    const host = fakeHost(root)
    apply(host.ctx as never, config([{ provider: 'ds', model: 'pro', reasoningEfforts: ['high', 'max'] }]) as never)
    const parent: AgentLike = { ...parentAgent('p1', root), options: { provider: 'ds', model: 'flash', reasoningEffort: 'max' } }
    expect(properties(host.tools.get('delegate_fork')?.definition).model?.enum).toEqual(['ds/pro'])
    await host.call('delegate_fork', parent, { description: 'Review', prompt: 'look', model: 'ds/pro', reasoning_effort: 'high' })
    expect(host.started[0].spec).toMatchObject({ provider: 'fork', request: { agentOptions: { provider: 'ds', model: 'pro', reasoningEffort: 'high' } } })
    expect(host.started[0].spec.request.cwd).toBeUndefined()
    expect(host.started[0].policyAtCreation.workspaceRoot).not.toBe(root)
    await expect(host.call('delegate', parent, { description: 'x', prompt: 'y', model: 'ds/pro', reasoning_effort: 'low' })).rejects.toThrow(/Choose one of: high, max/u)
    expect(host.started).toHaveLength(1)
  })

  it('rebuilds the delegation tools when the model settings change', async () => {
    const host = fakeHost(tempDir())
    const settings = config()
    apply(host.ctx as never, settings as never)
    const before = host.tools.get('delegate')?.definition
    await host.emit('loader/volatile-update')
    expect(host.tools.get('delegate')?.definition).toBe(before)
    settings.models.value = [{ provider: 'ds', model: 'pro', reasoningEfforts: [] }]
    await host.emit('loader/volatile-update')
    expect(host.tools.get('delegate')?.definition).not.toBe(before)
    expect(properties(host.tools.get('delegate')?.definition).model?.enum).toEqual(['ds/pro'])
    expect(host.tools.get('delegate')?.definition.description).toContain('- ds/pro: any effort it supports')
  })

  it('hides the delegation tools without a backend or at the depth limit', () => {
    const root = tempDir()
    const host = fakeHost(root, { providers: ['spawn'] })
    apply(host.ctx as never, config() as never)
    const parent = parentAgent('p1', root)
    const deep: AgentLike = { ...childAgent('c1', parent), session: { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 } } }
    expect(host.visible('delegate', parent)).toBe(true)
    expect(host.visible('delegate_fork', parent)).toBe(false)
    expect(host.visible('delegate', deep)).toBe(false)
    expect(host.visible('grant_write_access', deep)).toBe(false)
  })

  it('lets a bundle set its own depth limit over the host\'s, and passes it to the start', async () => {
    const root = tempDir()
    const host = fakeHost(root, { providers: ['spawn'] })
    apply(host.ctx as never, { ...config(), maxDepth: 2 } as never)
    const parent = parentAgent('p1', root)
    const child: AgentLike = { ...childAgent('c1', parent), session: { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 } } }
    const grandchild: AgentLike = { ...childAgent('g1', child), session: { id: 'g1', header: { id: 'g1', origin: 'subagent', parentSession: 'c1', delegationDepth: 2 } } }
    expect(host.visible('delegate', parent)).toBe(true)
    expect(host.visible('delegate', child)).toBe(true)
    expect(host.visible('grant_write_access', child)).toBe(true)
    expect(host.visible('delegate', grandchild)).toBe(false)
    await host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })
    expect(host.started[0].spec).toMatchObject({ maxDepth: 2 })
    expect(host.started[0].spec.request).toMatchObject({ maxDepth: 2 })
  })

  it('keeps the host\'s depth limit when its own is 0', () => {
    const root = tempDir()
    const host = fakeHost(root, { providers: ['spawn'] })
    apply(host.ctx as never, { ...config(), maxDepth: 0 } as never)
    const parent = parentAgent('p1', root)
    const child: AgentLike = { ...childAgent('c1', parent), session: { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 } } }
    expect(host.visible('delegate', parent)).toBe(true)
    expect(host.visible('delegate', child)).toBe(false)
  })

  it('forgets the binding when the child fails to start', async () => {
    const root = tempDir()
    const host = fakeHost(root, { failStart: true })
    apply(host.ctx as never, config() as never)
    const parent = parentAgent('p1', root)
    await expect(host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })).rejects.toThrow(/backend refused/u)
    const child = childAgent(host.started[0].spec.childId, parent)
    expect(host.resolve(child).workspaceRoot).toBe(root)
  })

  it('confines a child that a confined agent starts by other means, and nothing else', async () => {
    const root = tempDir()
    const host = fakeHost(root)
    apply(host.ctx as never, config() as never)
    const parent = parentAgent('p1', root)
    await host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })
    const child = childAgent(host.started[0].spec.childId, parent)
    const official = childAgent('official-grandchild', child)
    await host.emit('agent/created', { agent: official, source: 'new' })
    expect(host.resolve(official).workspaceRoot).toBe(join(root, 'sub'))
    expect(host.visible('request_write_access', official)).toBe(false)
    expect(host.text('complete-subagent:child', official)).toContain('cannot ask for more')

    const unrelated = childAgent('official-child', parent)
    await host.emit('agent/created', { agent: unrelated, source: 'new' })
    expect(host.resolve(unrelated).workspaceRoot).toBe(root)
    await host.emit('agent/created', { agent: parentAgent('top', root), source: 'new' })
    expect(host.resolve(parentAgent('top', root)).workspaceRoot).toBe(root)
  })

  describe('with the presets setting', () => {
    it('serves every agent when it is empty, without asking the preset registry', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], []) as never)
      const parent = host.live(parentAgent('p1', root), 'standard')
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, parent), tool).toBe(true)
      await host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })
      const child = childAgent(host.started[0].spec.childId, parent)
      expect(host.resolve(child).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.visible('request_write_access', child)).toBe(true)
      expect(host.text('complete-subagent:child', child)).toContain(`Sub-workspace: ${join(root, 'sub')}.`)
      const official = childAgent('official-grandchild', child)
      await host.emit('agent/created', { agent: official, source: 'new' })
      expect(host.resolve(official).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.presetReads()).toBe(0)
    })

    it('serves agents of the listed presets and their children', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const parent = host.live(parentAgent('p1', root), 'dsh-assisstant')
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, parent), tool).toBe(true)
      expect(host.visible('request_write_access', parent)).toBe(false)

      await host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })
      const child = childAgent(host.started[0].spec.childId, parent)
      expect(host.resolve(child).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.visible('request_write_access', child)).toBe(true)
      expect(host.text('complete-subagent:child', child)).toContain(`Sub-workspace: ${join(root, 'sub')}.`)

      const asked = host.call('request_write_access', child, { paths: ['../notes.md'], reason: 'r' })
      await vi.waitFor(() => expect(host.messages).toHaveLength(1))
      const id = /wr-[0-9a-f]+/u.exec(host.messages[0])?.[0]
      expect(host.text('complete-subagent:requests', parent)).toContain(`${id}`)
      await host.call('answer_write_request', parent, { request_id: id, decision: 'deny' })
      await expect(asked).resolves.toMatchObject({ decision: 'deny' })

      // A child the confined one starts by other means stays confined, even one
      // started with another preset, which then sees none of the plugin.
      const inherited = host.live(childAgent('g1', child), 'dsh-assisstant')
      await host.emit('agent/created', { agent: inherited, source: 'new' })
      expect(host.resolve(inherited).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.text('complete-subagent:child', inherited)).toContain('cannot ask for more')
      const elsewhere = host.live(childAgent('g2', child), 'standard')
      await host.emit('agent/created', { agent: elsewhere, source: 'new' })
      expect(host.resolve(elsewhere).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.text('complete-subagent:child', elsewhere)).toBe('')
      for (const tool of ALL_TOOLS) expect(host.visible(tool, elsewhere), tool).toBe(false)
    })

    it('leaves agents of other presets alone: no tools, no prompt texts, no bindings', async () => {
      const root = tempDir()
      // Bindings left from a time the plugin served every preset: an outsider's
      // own child, bound before the plugin reads the store.
      new BindingStore(defaultStoreDirectory()).set({ version: 1, child: 'o1-kid', parent: 'o1', workspace: null, grants: [] })
      const host = fakeHost(root)
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const outsider = host.live(parentAgent('o1', root), 'standard')
      const unrecorded = host.live(parentAgent('n1', root))
      const kid = host.live(childAgent('o1-kid', outsider), 'standard')
      for (const agent of [outsider, unrecorded, kid]) {
        for (const tool of ALL_TOOLS) expect(host.visible(tool, agent), `${tool} for ${agent.id}`).toBe(false)
        expect(host.text('complete-subagent:child', agent)).toBe('')
      }

      const asked = host.call('request_write_access', kid, { paths: ['../notes.md'], reason: 'r' })
      await vi.waitFor(() => expect(host.messages).toHaveLength(1))
      expect(host.text('complete-subagent:requests', outsider)).toBe('')
      expect(host.visible('answer_write_request', outsider)).toBe(false)
      const id = /wr-[0-9a-f]+/u.exec(host.messages[0])?.[0]
      await host.call('answer_write_request', outsider, { request_id: id, decision: 'deny' })
      await expect(asked).resolves.toMatchObject({ decision: 'deny' })

      for (const [id, parent] of [['o1-other', outsider], ['o1-grandkid', kid]] as const) {
        const started = host.live(childAgent(id, parent), 'standard')
        await host.emit('agent/created', { agent: started, source: 'new' })
        expect(host.resolve(started).workspaceRoot).toBe(root)
        expect(new BindingStore(defaultStoreDirectory()).get(id)).toBeUndefined()
      }
    })
  })

  describe('with the childPreset setting', () => {
    it('starts delegate children on that preset, where they ask a router parent for access', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], ['dsh-assisstant', 'dsh-assisstant-worker'], 'dsh-assisstant-worker') as never)
      const router = host.live(parentAgent('p1', root), 'dsh-assisstant')
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, router), tool).toBe(true)

      await host.call('delegate', router, { description: 'x', prompt: 'y', cwd: 'sub' })
      const { spec } = host.started[0]
      expect(spec.request.agentPreset).toBe('dsh-assisstant-worker')
      const worker = childAgent(spec.childId, router)
      expect(host.presets.get(worker.id)).toBe('dsh-assisstant-worker')
      expect(host.resolve(worker).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.visible('request_write_access', worker)).toBe(true)
      expect(host.text('complete-subagent:child', worker)).toContain(`Sub-workspace: ${join(root, 'sub')}.`)

      const asked = host.call('request_write_access', worker, { paths: ['../notes.md'], reason: 'r' })
      await vi.waitFor(() => expect(host.messages).toHaveLength(1))
      const id = /wr-[0-9a-f]+/u.exec(host.messages[0])?.[0]
      expect(host.text('complete-subagent:requests', router)).toContain(`${id}`)
      await host.call('answer_write_request', router, { request_id: id, decision: 'allow' })
      await expect(asked).resolves.toMatchObject({ decision: 'allow', granted: [{ path: join(root, 'notes.md'), kind: 'file' }] })
    })

    it('never selects a preset for delegate_fork children, or when it is empty', async () => {
      const root = tempDir()
      const forking = fakeHost(root)
      apply(forking.ctx as never, config([], [], 'dsh-assisstant-worker') as never)
      const parent = forking.live(parentAgent('p1', root), 'dsh-assisstant')
      await forking.call('delegate_fork', parent, { description: 'x', prompt: 'y' })
      expect(forking.started[0].spec).toMatchObject({ provider: 'fork' })
      expect(forking.started[0].spec.request.agentPreset).toBeUndefined()

      const empty = fakeHost(root)
      apply(empty.ctx as never, config([], [], '  ') as never)
      await empty.call('delegate', empty.live(parentAgent('p2', root), 'dsh-assisstant'), { description: 'x', prompt: 'y' })
      expect(empty.started[0].spec.request.agentPreset).toBeUndefined()
    })
  })

  describe('with the ownModel setting off', () => {
    const PRO: ChildModel = { provider: 'ds', model: 'pro', reasoningEfforts: ['high'] }
    const MINI: ChildModel = { provider: 'ds', model: 'mini', reasoningEfforts: [] }
    const onRoute = (id: string, root: string) => {
      const parent = parentAgent(id, root)
      return { ...parent, session: { ...parent.session, requestHeader: () => ({ config: { provider: 'ds', model: 'flash', reasoningEffort: 'max' } }) } }
    }

    it('starts delegate children on the first listed model and refuses the parent\'s own', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([PRO, MINI], [], '', false) as never)
      const parent = onRoute('p1', root)
      await host.call('delegate', parent, { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toEqual({ provider: 'ds', model: 'pro' })
      await host.call('delegate', parent, { description: 'd', prompt: 'go', model: 'ds/mini', reasoning_effort: 'low' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toEqual({ provider: 'ds', model: 'mini', reasoningEffort: 'low' })
      await host.call('delegate', parent, { description: 'd', prompt: 'go', reasoning_effort: 'high' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toEqual({ provider: 'ds', model: 'pro', reasoningEffort: 'high' })
      const before = host.started.length
      await expect(host.call('delegate', parent, { description: 'd', prompt: 'go', model: 'ds/flash' })).rejects.toThrow('must be one of ["ds/pro","ds/mini"]')
      expect(host.started).toHaveLength(before)
      const definition = host.tools.get('delegate')?.definition
      expect(definition?.description).not.toContain('your own model;')
      expect(definition?.description).toContain('never your own')
      expect(JSON.stringify(properties(definition).model)).not.toContain('your own')
    })

    it('leaves delegate_fork as it was', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([PRO], [], '', false) as never)
      const parent = onRoute('p1', root)
      await host.call('delegate_fork', parent, { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toBeUndefined()
      await host.call('delegate_fork', parent, { description: 'd', prompt: 'go', reasoning_effort: 'low' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toEqual({ provider: 'ds', model: 'flash', reasoningEffort: 'low' })
      expect(host.tools.get('delegate_fork')?.definition.description).toContain('omit `model` to give the child your own model')
    })

    it('inherits the parent\'s model while the list is empty', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], [], '', false) as never)
      await host.call('delegate', onRoute('p1', root), { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toBeUndefined()
      expect(host.tools.get('delegate')?.definition.description).toContain('Model: the child uses your own model.')
    })
  })

  describe('the model notes table', () => {
    const MODELS: ChildModel[] = [
      { provider: 'ds', model: 'pro', reasoningEfforts: [] },
      { provider: 'ds', model: 'flash', reasoningEfforts: ['low', 'high'] },
    ]
    const notesFile = () => join(process.env.DSH_HOME as string, 'plugin-data', 'complete-subagent', 'model-notes.json')

    it('records a checked note, shows it under the model, and keeps it for a later start', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config(MODELS, undefined, 'worker', false) as never)
      const parent = parentAgent('p1', root)
      expect(host.visible('model_notes_set', parent)).toBe(true)
      expect(properties(host.tools.get('model_notes_set')?.definition).model?.enum).toEqual(['ds/pro', 'ds/flash'])
      expect(host.tools.get('delegate')?.definition.description).toContain('No notes yet on ds/pro, ds/flash.')
      const definitions = ['delegate', 'delegate_fork', 'model_notes_set'].map(tool => host.tools.get(tool)?.definition)

      const base = { model: 'ds/pro', strengths: 'Deep reasoning', weaknesses: 'Slow and dear' }
      await expect(host.call('model_notes_set', parent, { ...base, model: 'ds/other' })).rejects.toThrow(/one of \["ds\/pro","ds\/flash"\]/u)
      await expect(host.call('model_notes_set', parent, { ...base, effort_hard: 'ultra' })).rejects.toThrow(/Choose among: low, high, max/u)
      await expect(host.call('model_notes_set', parent, { ...base, model: 'ds/flash', effort_light: 'max' })).rejects.toThrow(/Choose among: low, high\./u)
      await expect(host.call('model_notes_set', parent, { ...base, strengths: 'x'.repeat(601) })).rejects.toThrow(/under 600/u)
      await expect(host.call('model_notes_set', parent, { ...base, sources: ['file:///etc/passwd'] })).rejects.toThrow(/not an http\(s\) URL/u)
      expect(existsSync(notesFile())).toBe(false)

      const result = await host.call('model_notes_set', parent, { ...base, effort_light: 'low', effort_hard: 'max', sources: ['https://example.com/pro', 'https://example.com/pro'] })
      expect(result).toMatchObject({ model: 'ds/pro', checked: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) })
      const stored = JSON.parse(readFileSync(notesFile(), 'utf8')) as { notes: unknown[] }
      expect(stored.notes).toEqual([{ ...base, efforts: { light: 'low', hard: 'max' }, sources: ['https://example.com/pro'], checked: (result as { checked: string }).checked }])

      // The same definitions read the note at once: a swapped definition would fail a call still running on the old one.
      expect(['delegate', 'delegate_fork', 'model_notes_set'].map(tool => host.tools.get(tool)?.definition)).toEqual(definitions)
      expect(definitions.map((definition, index) => definition === host.tools.get(['delegate', 'delegate_fork', 'model_notes_set'][index] as string)?.definition)).toEqual([true, true, true])
      const description = host.tools.get('delegate')?.definition.description ?? ''
      expect(description).toContain('- ds/pro: any effort it supports\n  Notes (checked')
      expect(description).toContain('Strong at: Deep reasoning. Weak at: Slow and dear. Effort: light work low, hard work max.')
      expect(description).toContain('No notes yet on ds/flash.')
      expect(host.visible('model_notes_set', parent)).toBe(true)
      host.dispose()

      const next = fakeHost(root)
      apply(next.ctx as never, config(MODELS, undefined, 'worker', false) as never)
      expect(next.tools.get('delegate')?.definition.description).toContain('Strong at: Deep reasoning.')
      next.dispose()
    })

    it('is only for agents that can delegate among listed models', () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config(MODELS) as never)
      const parent = parentAgent('p1', root)
      const deep: AgentLike = { ...childAgent('c1', parent), session: { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 } } }
      expect(host.visible('model_notes_set', parent)).toBe(true)
      expect(host.visible('model_notes_set', deep)).toBe(false)
    })

    it('shows a note to a delegation running beside the recording call, which still finishes', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config(MODELS) as never)
      const parent = parentAgent('p1', root)
      const [started, recorded] = await Promise.all([
        host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' }),
        host.call('model_notes_set', parent, { model: 'ds/flash', strengths: 'a', weaknesses: 'b' }),
      ])
      expect(started).toMatchObject({ kind: 'activation' })
      expect(recorded).toMatchObject({ model: 'ds/flash' })
      expect(host.tools.get('delegate_fork')?.definition.description).toContain('Strong at: a. Weak at: b.')
    })

    it('works the same on a host without conditional tools (0.2.1-rc.5)', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config(MODELS, ['router'], 'worker', false) as never)
      const router = host.live(parentAgent('r1', root), 'router')
      const other = host.live(parentAgent('o1', root), 'other')
      await host.emit('agent/created', { agent: router })
      await host.emit('agent/created', { agent: other })
      expect(host.visible('model_notes_set', router)).toBe(true)
      expect(host.visible('model_notes_set', other)).toBe(false)
      await host.call('model_notes_set', router, { model: 'ds/flash', strengths: 'quick', weaknesses: 'shallow', effort_normal: 'high' })
      expect(host.tools.get('delegate')?.definition.description).toContain('Effort: normal work high.')
      expect(host.visible('model_notes_set', router)).toBe(true)
    })
  })

  describe('a child stopped by its model', () => {
    const MODELS: ChildModel[] = [
      { provider: 'ds', model: 'pro', reasoningEfforts: [] },
      { provider: 'ds', model: 'flash', reasoningEfforts: ['low', 'high'] },
    ]
    const QUOTA = { kind: 'error', error: { code: 'QUOTA', status: 402, message: 'Insufficient Balance' } }
    const turnEnd = (reason: unknown) => ({ type: 'turn/end', data: { turn: 1, reason } })
    const selector = () => {
      const selected: unknown[] = []
      return { selected, model: { select: (selection: unknown) => { selected.push(selection) } } }
    }

    async function stopped(options: { legacy?: boolean } = {}) {
      const root = tempDir()
      const host = fakeHost(root, options)
      apply(host.ctx as never, config(MODELS, options.legacy === true ? ['router'] : undefined, 'worker', false) as never)
      const parent = host.live(parentAgent('p1', root), 'router')
      await host.emit('agent/created', { agent: parent })
      await host.call('delegate', parent, { description: 'Long job', prompt: 'go', cwd: 'sub', model: 'ds/pro' })
      const child = host.agent(host.started[0].spec.childId)
      await host.emit('session/event', child.session, { type: 'turn/start', data: { turn: 1 } })
      await host.emit('session/event', child.session, turnEnd(QUOTA))
      return { host, parent, child }
    }

    it('tells the parent which model stopped the child and what to do, and the words of any other error', async () => {
      const { host, parent, child } = await stopped()
      const text = host.text('complete-subagent:outages', parent)
      expect(text).toContain(`- Subagent ${child.id} stopped because its model ds/pro cannot serve it now (QUOTA, HTTP 402: Insufficient Balance). Models that refused it: ds/pro.`)
      expect(text).toContain('Move it with `switch_child_model` to whichever of ds/flash the model notes')
      expect(text).toContain('When none of them fits, do not force it onto one: ask your user first, and switch only with their permission.')
      expect(text).toContain('Do not delegate the task again.')
      expect(host.text('complete-subagent:outages', child)).toBe('')

      await host.emit('session/event', child.session, turnEnd({ kind: 'error', error: { code: 'SERVER', status: 500, message: 'boom' } }))
      expect(host.text('complete-subagent:outages', parent)).toContain(`# Subagents that failed\n`)
      expect(host.text('complete-subagent:outages', parent)).toContain(`- Subagent ${child.id}, on ds/pro: SERVER, HTTP 500: boom`)
      // A turn the user or the parent stopped is no error.
      await host.emit('session/event', child.session, { type: 'turn/start', data: { turn: 2 } })
      await host.emit('session/event', child.session, turnEnd({ kind: 'aborted' }))
      expect(host.text('complete-subagent:outages', parent)).toBe('')
      await host.emit('session/event', child.session, turnEnd(QUOTA))
      // The parent resumed it some other way.
      await host.emit('session/event', child.session, { type: 'turn/start', data: { turn: 2 } })
      expect(host.text('complete-subagent:outages', parent)).toBe('')
      const stranger = parentAgent('x1', tempDir())
      await host.emit('session/event', stranger.session, turnEnd(QUOTA))
      expect(host.text('complete-subagent:outages', parent)).toBe('')
    })

    it('moves a live child to the chosen model and wakes it, refusing a model that already refused it', async () => {
      const { host, parent, child } = await stopped()
      const spy = selector()
      Object.assign(child, { model: spy.model })
      expect(host.visible('switch_child_model', parent)).toBe(true)
      await expect(host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/pro' })).rejects.toThrow(/already refused this subagent/u)
      await expect(host.call('switch_child_model', parent, { agent_id: 'nobody', model: 'ds/flash' })).rejects.toThrow(/not a subagent you started/u)
      await expect(host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/flash', reasoning_effort: 'max' })).rejects.toThrow(/Choose one of: low, high/u)

      const result = await host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/flash', reasoning_effort: 'high', message: 'Keep the draft.' })
      expect(result).toEqual({ agent_id: child.id, model: 'ds/flash', reasoning_effort: 'high' })
      expect(spy.selected).toEqual([{ provider: 'ds', model: 'flash', reasoningEffort: 'high' }])
      expect(host.messages.at(-1)).toBe('[model switch] You now run on ds/flash (effort high), because ds/pro could not serve you. '
        + 'Continue your task from where you stopped; everything you did so far is above. Your parent adds: Keep the draft.')
      expect(host.text('complete-subagent:outages', parent)).toBe('')

      // Both refused it before it finished a turn: nothing is left, and the parent is told so.
      await host.emit('session/event', child.session, turnEnd({ kind: 'error', error: { code: 'RATE_LIMIT', message: 'slow down' } }))
      expect(host.text('complete-subagent:outages', parent)).toContain('Every listed model has refused it, so it cannot go on now')
      await host.emit('session/event', child.session, turnEnd({ kind: 'completed' }))
      expect(host.text('complete-subagent:outages', parent)).toBe('')
      await expect(host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/pro' })).resolves.toMatchObject({ model: 'ds/pro' })
    })

    it('gives a child the host put away its new model as it comes back, before its first step', async () => {
      const { host, parent, child } = await stopped()
      host.putAway(child.id)
      await host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/flash' })
      const back = selector()
      const returning: AgentLike = { ...child, model: back.model }
      await host.emit('agent/created', { agent: returning, source: 'resume' })
      // No effort named: the model's own default, which its listed efforts allow.
      expect(back.selected).toEqual([{ provider: 'ds', model: 'flash' }])
      await host.emit('agent/created', { agent: returning, source: 'resume' })
      expect(back.selected).toHaveLength(1)
    })

    it('switches through the session controller on a host without agent.model (0.2.1-rc.5)', async () => {
      const { host, parent, child } = await stopped({ legacy: true })
      expect(host.visible('switch_child_model', parent)).toBe(true)
      await host.call('switch_child_model', parent, { agent_id: child.id, model: 'ds/flash', reasoning_effort: 'low' })
      expect(host.controllerSelections).toEqual([[child.id, { provider: 'ds', model: 'flash', reasoningEffort: 'low' }]])
    })
  })

  describe('the completeSubagent service', () => {
    const WORKER = 'worker'
    const LIST = [{ provider: 'ds', model: 'pro' }, { provider: 'ds', model: 'mini', reasoningEfforts: ['low'] }]

    it('replaces the configured list and rebuilds the delegation tools', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      const settings = config([{ provider: 'ds', model: 'configured', reasoningEfforts: [] }], ['router', WORKER], WORKER, false)
      apply(host.ctx as never, settings as never)
      const parent = host.live(parentAgent('p1', root), 'router')
      const before = host.tools.get('delegate')?.definition
      host.service().setChildModels(LIST)
      const after = host.tools.get('delegate')?.definition
      expect(after).not.toBe(before)
      expect(properties(after).model?.enum).toEqual(['ds/pro', 'ds/mini'])
      expect(after?.description).toContain('- ds/pro: any effort it supports')
      expect(after?.description).toContain('- ds/mini: efforts low')
      expect(after?.description).not.toContain('ds/configured')
      await host.call('delegate', parent, { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request).toMatchObject({ agentOptions: { provider: 'ds', model: 'pro' }, agentPreset: WORKER })
      await expect(host.call('delegate', parent, { description: 'd', prompt: 'go', model: 'ds/configured' })).rejects.toThrow('must be one of ["ds/pro","ds/mini"]')
    })

    it('keeps the list through a settings change, skips a rebuild for the same list, and keeps a later one', async () => {
      const host = fakeHost(tempDir())
      const settings = config([], [], WORKER, false)
      apply(host.ctx as never, settings as never)
      host.service().setChildModels(LIST)
      const first = host.tools.get('delegate')?.definition
      host.service().setChildModels(LIST)
      settings.models.value = [{ provider: 'ds', model: 'configured', reasoningEfforts: [] }]
      await host.emit('loader/volatile-update')
      expect(host.tools.get('delegate')?.definition).toBe(first)
      host.service().setChildModels([{ provider: 'ds', model: 'next' }])
      expect(properties(host.tools.get('delegate')?.definition).model?.enum).toEqual(['ds/next'])
    })

    it('falls back to the parent\'s model when set to nothing usable', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], [], WORKER, false) as never)
      host.service().setChildModels(LIST)
      host.service().setChildModels([{ provider: '', model: 'x' }, null] as never)
      expect(properties(host.tools.get('delegate')?.definition).model).toBeUndefined()
      await host.call('delegate', parentAgent('p1', root), { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request.agentOptions).toBeUndefined()
    })

    it('does nothing on a copy without childPreset', () => {
      const host = fakeHost(tempDir())
      apply(host.ctx as never, config([{ provider: 'ds', model: 'mine', reasoningEfforts: [] }]) as never)
      const before = host.tools.get('delegate')?.definition
      host.service().setChildModels(LIST)
      expect(host.tools.get('delegate')?.definition).toBe(before)
      expect(properties(before).model?.enum).toEqual(['ds/mine'])
    })

    it('goes away on dispose and ignores a caller that kept it', () => {
      const host = fakeHost(tempDir())
      apply(host.ctx as never, config([], [], WORKER) as never)
      const service = host.service()
      host.dispose()
      expect(host.services.has('completeSubagent')).toBe(false)
      service.setChildModels(LIST)
      expect(host.tools.size).toBe(0)
    })

    it('reports a rebuild failure instead of throwing at the caller', () => {
      const host = fakeHost(tempDir())
      apply(host.ctx as never, config([], [], WORKER) as never)
      host.failing.add('register')
      expect(() => host.service().setChildModels(LIST)).not.toThrow()
      expect(host.warnings.join('\n')).toMatch(/rebuilding/u)
    })

    it('keeps the plugin working when another copy holds the service name', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      host.failing.add('provide')
      apply(host.ctx as never, config() as never)
      expect(host.warnings.join('\n')).toMatch(/providing the service failed/u)
      await host.call('delegate', parentAgent('p1', root), { description: 'd', prompt: 'go' })
      expect(host.started).toHaveLength(1)
    })

    it('works the same on a host without conditional tools (0.2.1-rc.5)', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['router', WORKER], WORKER, false) as never)
      const router = host.live(parentAgent('p1', root), 'router')
      const other = host.live(parentAgent('p2', root), 'standard')
      await host.emit('agent/created', { agent: router })
      await host.emit('agent/created', { agent: other })
      host.service().setChildModels(LIST)
      expect(host.visible('delegate', router)).toBe(true)
      expect(host.visible('delegate', other)).toBe(false)
      await host.call('delegate', router, { description: 'd', prompt: 'go' })
      expect(host.started.at(-1)?.spec.request).toMatchObject({ agentOptions: { provider: 'ds', model: 'pro' }, agentPreset: WORKER })
    })
  })

  describe('on a host without conditional tools or the preset method (0.2.1-rc.5)', () => {
    const created = async (host: ReturnType<typeof fakeHost>, agent: AgentLike) => {
      await host.emit('agent/created', { agent, source: 'new' })
      return agent
    }

    it('reads presets from the projection and hides every tool from other presets', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const served = await created(host, host.live(parentAgent('p1', root), 'dsh-assisstant'))
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, served), tool).toBe(true)
      expect(host.visible('request_write_access', served)).toBe(false)
      for (const agent of [host.live(parentAgent('o1', root), 'standard'), host.live(parentAgent('n1', root))]) {
        await created(host, agent)
        for (const tool of ALL_TOOLS) expect(host.visible(tool, agent), `${tool} for ${agent.id}`).toBe(false)
        expect(host.text('complete-subagent:child', agent)).toBe('')
      }
      expect(host.projectionReads()).toBeGreaterThan(0)
      expect(host.presetReads()).toBe(0)
    })

    it('runs a router and its workers, and a grant reaches the worker\'s file tools', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['dsh-assisstant', 'dsh-assisstant-worker'], 'dsh-assisstant-worker') as never)
      const router = await created(host, host.live(parentAgent('p1', root), 'dsh-assisstant'))
      await host.call('delegate', router, { description: 'x', prompt: 'y', cwd: 'sub' })
      const { spec } = host.started[0]
      expect(spec.request.agentPreset).toBe('dsh-assisstant-worker')
      const worker = host.agent(spec.childId)
      expect(host.resolve(worker).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.visible('request_write_access', worker)).toBe(true)
      expect(host.visible('delegate', worker)).toBe(false)
      // The filter on the router must not reach its worker, and the reverse.
      expect(host.visible('request_write_access', router)).toBe(false)
      expect(host.visible('delegate', router)).toBe(true)

      const asked = host.call('request_write_access', worker, { paths: ['../notes.md'], reason: 'r' })
      await vi.waitFor(() => expect(host.messages).toHaveLength(1))
      const id = /wr-[0-9a-f]+/u.exec(host.messages[0])?.[0]
      expect(host.text('complete-subagent:requests', router)).toContain(`${id}`)
      await host.call('answer_write_request', router, { request_id: id, decision: 'allow' })
      await expect(asked).resolves.toMatchObject({ decision: 'allow', granted: [{ path: join(root, 'notes.md'), kind: 'file' }] })
      const write: ToolCallLike = { callId: 'c', name: 'write', arguments: { file_path: join(root, 'notes.md') }, agent: worker, signal: new AbortController().signal }
      expect(withinCall(write, () => host.resolve(worker)).workspaceRoot).toBe(root)
      expect(host.resolve(worker).workspaceRoot).toBe(join(root, 'sub'))
    })

    it('serves every agent without reading a preset when the list is empty', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config() as never)
      const parent = await created(host, host.live(parentAgent('p1', root)))
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, parent), tool).toBe(true)
      expect(host.visible('request_write_access', parent)).toBe(false)
      expect(host.projectionReads()).toBe(0)
    })

    it('follows a preset selection and each step, and lifts its filters on dispose', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const agent = await created(host, host.live(parentAgent('p1', root)))
      expect(host.visible('delegate', agent)).toBe(false)

      host.presets.set(agent.id, 'dsh-assisstant')
      await host.emit('agent-preset/selected', agent.id, 'dsh-assisstant')
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, agent), tool).toBe(true)

      host.presets.set(agent.id, 'standard')
      await expect(host.listener('agent/pre-step')({ agent }, async () => 'entered')).resolves.toBe('entered')
      expect(host.visible('delegate', agent)).toBe(false)

      host.dispose()
      expect(host.filters.get(agent.id)).toEqual([])
    })

    it('filters agents that were already live when it loaded', () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      const running = host.live(parentAgent('o1', root), 'standard')
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      expect(host.visible('delegate', running)).toBe(false)
    })

    it('stops tracking a disposed agent', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const agent = await created(host, host.live(parentAgent('o1', root), 'standard'))
      const [filter] = host.filters.get(agent.id) ?? []
      await host.emit('agent/disposed', { agent })
      host.dispose()
      expect(host.filters.get(agent.id)).toEqual([filter])
    })

    it('tells a child that only its file tools reach its grants', async () => {
      const root = tempDir()
      const directory = tempDir()
      const message = 'Also granted by your parent (write and edit tools only, not shell commands):'
      for (const legacy of [true, false]) {
        const host = fakeHost(root, { legacy })
        apply(host.ctx as never, config() as never)
        await host.call('delegate', host.live(parentAgent('p1', root)), { description: 'x', prompt: 'y', cwd: 'sub', writable_paths: [directory] })
        const text = host.text('complete-subagent:child', host.agent(host.started[0].spec.childId))
        expect(text.includes(`${message} ${directory}`)).toBe(legacy)
        expect(text.includes(`(any tool): ${directory}`)).toBe(!legacy)
      }
    })
  })

  describe('when something fails inside the plugin', () => {
    it('still starts agents, and confines a child whose parent\'s preset cannot be read', async () => {
      const root = tempDir()
      const host = fakeHost(root)
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      const parent = host.live(parentAgent('p1', root), 'dsh-assisstant')
      await host.call('delegate', parent, { description: 'x', prompt: 'y', cwd: 'sub' })
      const child = childAgent(host.started[0].spec.childId, parent)
      host.failing.add('agents')
      const grandchild = childAgent('g1', child)
      await expect(host.emit('agent/created', { agent: grandchild, source: 'new' })).resolves.toBeUndefined()
      expect(host.resolve(grandchild).workspaceRoot).toBe(join(root, 'sub'))
      expect(host.warnings.join('\n')).toMatch(/parent preset/u)
    })

    it('shows an agent it cannot read no tools and no text, without throwing', () => {
      const host = fakeHost(tempDir())
      apply(host.ctx as never, config() as never)
      const boom = (): never => { throw new Error('boom') }
      const broken = { get id() { return boom() }, session: { get id() { return boom() }, get header() { return boom() } } } as unknown as AgentLike
      for (const tool of ALL_TOOLS) expect(host.visible(tool, broken), tool).toBe(false)
      expect(host.text('complete-subagent:child', broken)).toBe('')
      expect(host.text('complete-subagent:requests', broken)).toBe('')
      expect(host.warnings.length).toBeGreaterThan(0)
    })

    it('keeps going when rebuilding the tools fails', () => {
      const host = fakeHost(tempDir())
      const settings = config()
      apply(host.ctx as never, settings as never)
      host.failing.add('register')
      settings.models.value = [{ provider: 'deepseek', model: 'pro', reasoningEfforts: [] }]
      expect(() => host.listener('loader/volatile-update')()).not.toThrow()
      expect(host.warnings.join('\n')).toMatch(/rebuilding/u)
    })

    it('lets a step go on when a tool filter cannot be updated', async () => {
      const root = tempDir()
      const host = fakeHost(root, { legacy: true })
      apply(host.ctx as never, config([], ['dsh-assisstant']) as never)
      await expect(host.listener('agent/pre-step')({ agent: parentAgent('no-context', root) }, async () => 'entered')).resolves.toBe('entered')
      expect(host.warnings.join('\n')).toMatch(/tool filter/u)
    })
  })

  describe('a copy another package carries', () => {
    const OPTIONS = { presets: ['talk', 'work'], childPreset: 'work', maxDepth: 2, withhold: { talk: ['delegate_fork'] } }
    const running: (() => void)[] = []
    afterEach(() => { for (const stop of running.splice(0)) stop() })
    /** A host with an embedded copy for two presets, and an installed one beside it loaded before or after. */
    const setup = (options: { legacy?: boolean; installed?: 'before' | 'after' }) => {
      const root = tempDir()
      const data = tempDir()
      const host = fakeHost(root, { legacy: options.legacy })
      running.push(host.dispose)
      if (options.installed === 'before') apply(host.ctx as never, config() as never)
      const copy = embed(host.ctx as never, { ...OPTIONS, dataDirectory: data })
      if (copy === undefined) throw new Error('the copy did not start')
      const talk = host.presetScope('talk')
      const work = host.presetScope('work')
      copy.mount(talk.ctx as never)
      copy.mount(work.ctx as never)
      copy.setChildModels([{ provider: 'ds', model: 'pro' }])
      if (options.installed === 'after') apply(host.ctx as never, config() as never)
      const create = async (id: string, preset: string) => {
        const agent = host.live(parentAgent(id, root), preset)
        await host.emit('agent/created', { agent, source: 'new' })
        return agent
      }
      return { root, data, host, copy, talk, work, create }
    }

    it('registers only in the presets it is given, keeps its files there, and provides no service', async () => {
      const { root, data, host, talk, work, create } = setup({})
      expect(host.tools.size).toBe(0)
      expect(host.providers.size).toBe(0)
      expect(host.service()).toBeUndefined()
      expect([...talk.tools.keys()].sort()).toEqual([...work.tools.keys()].sort())
      const parent = await create('p1', 'talk')
      for (const tool of PARENT_TOOLS) expect(host.visible(tool, parent), tool).toBe(tool !== 'delegate_fork')
      const normal = await create('n1', 'standard')
      for (const tool of ALL_TOOLS) expect(host.visible(tool, normal), tool).toBe(false)

      await host.call('delegate', parent, { description: 'Write docs', prompt: 'go', cwd: 'sub' })
      const [{ spec, policyAtCreation }] = host.started
      expect(spec).toMatchObject({ agentPreset: 'work', agentOptions: { provider: 'ds', model: 'pro' }, maxDepth: 2 })
      expect(policyAtCreation.workspaceRoot).toBe(join(root, 'sub'))
      expect(existsSync(join(data, 'children', `${spec.childId}.json`))).toBe(true)
      expect(existsSync(defaultStoreDirectory())).toBe(false)
      const child = host.agent(spec.childId)
      expect(work.texts.get('complete-subagent:child')?.text({ agent: child })).toContain(join(root, 'sub'))
      // One broker for both presets: the worker asks in one, the parent answers in the other.
      expect(host.visible('request_write_access', child)).toBe(true)
      const asked = host.call('request_write_access', child, { paths: [join(root, 'other')], reason: 'needed' })
      await vi.waitFor(() => expect(talk.texts.get('complete-subagent:requests')?.text({ agent: parent })).toContain('other'))
      const id = /\bwr-\w+/u.exec(talk.texts.get('complete-subagent:requests')?.text({ agent: parent }) ?? '')?.[0]
      await host.call('answer_write_request', parent, { request_id: id, decision: 'deny' })
      await asked
    })

    for (const legacy of [false, true]) {
      for (const installed of ['before', 'after'] as const) {
        it(`never meets an installed copy loaded ${installed} it${legacy ? ' on a host without conditional tools (0.2.1-rc.5)' : ''}`, async () => {
          const { root, host, talk, create } = setup({ legacy, installed })
          const parent = await create('p1', 'talk')
          const normal = await create('n1', 'standard')
          for (const tool of PARENT_TOOLS) {
            expect(host.visible(tool, parent), tool).toBe(tool !== 'delegate_fork')
            expect(host.visible(tool, normal), tool).toBe(true)
          }
          // Each runs its own copy: the assistant's children on the child preset, a normal session's on its own.
          await host.call('delegate', parent, { description: 'a', prompt: 'go', cwd: 'a' })
          await host.call('delegate', normal, { description: 'b', prompt: 'go', cwd: 'b' })
          const [own, other] = host.started.map(entry => entry.spec)
          const presetOf = (spec: ActivationSpecLike | undefined) => legacy ? spec?.request.agentPreset : spec?.agentPreset
          expect(presetOf(own)).toBe('work')
          expect(presetOf(other)).toBeUndefined()
          expect(new BindingStore(defaultStoreDirectory()).get(own?.childId ?? '')).toBeUndefined()
          expect(new BindingStore(defaultStoreDirectory()).get(other?.childId ?? '')?.workspace).toBe(join(root, 'b'))
          const worker = host.agent(own?.childId ?? '')
          expect(host.resolve(worker).workspaceRoot).toBe(join(root, 'a'))
          expect(host.visible('request_write_access', worker)).toBe(true)
          // The installed copy has no text for the assistant's agents.
          expect(host.text('complete-subagent:child', worker)).toBe('')
          expect(talk.tools.size).toBe(8)
          expect(host.warnings).toEqual([])
        })
      }
    }

    it('takes its registrations out with a preset\'s context or with itself, and hands its presets back', async () => {
      const { root, host, copy, talk, work, create } = setup({ installed: 'after' })
      talk.end()
      expect(talk.tools.size + talk.texts.size).toBe(0)
      expect(work.tools.size).toBe(8)
      copy.mount(talk.ctx as never)
      expect(talk.tools.size).toBe(8)
      const parent = await create('p1', 'talk')
      await host.call('delegate', parent, { description: 'a', prompt: 'go', cwd: 'a' })
      const worker = host.agent(host.started[0]?.spec.childId ?? '')
      host.dispose()
      expect(work.tools.size + work.texts.size + talk.tools.size + talk.texts.size).toBe(0)
      expect(host.resolve(worker).workspaceRoot).toBe(root)
      copy.mount(talk.ctx as never)
      expect(talk.tools.size).toBe(0)
      const later = fakeHost(root)
      apply(later.ctx as never, config() as never)
      expect(later.visible('delegate', later.live(parentAgent('p2', root), 'talk'))).toBe(true)
    })

    it('does not start on a host that cannot carry the fence', () => {
      const host = fakeHost(tempDir(), { ownResolve: true })
      expect(embed(host.ctx as never, { ...OPTIONS, dataDirectory: tempDir() })).toBeUndefined()
      expect(host.warnings.join('\n')).toMatch(/disabled/u)
    })
  })

  it('stays disabled, with a warning, when the host has no prototype resolve', () => {
    const host = fakeHost(tempDir(), { ownResolve: true })
    apply(host.ctx as never, config() as never)
    expect(host.warnings.join('\n')).toMatch(/disabled/u)
    expect(host.tools.size).toBe(0)
    expect(host.providers.size).toBe(0)
  })
})
