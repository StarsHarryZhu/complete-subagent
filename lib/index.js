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
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, PLUGIN_ID, modelKey, readChildPreset, readMaxDepth, readModels, readOwnModel, readPresets, readTimeout } from "./shared/settings.js";
import { withinCall } from "./host/call-scope.js";
import { canStart, createDelegateTool } from "./host/delegate.js";
import { routeOf } from "./host/models.js";
import { createNotesTool } from "./host/notes-tool.js";
import { ModelNotes, defaultNotesFile } from "./host/notes.js";
import { ModelOutages, outageContext } from "./host/outages.js";
import { createSwitchTool, selectRoute } from "./host/switch-tool.js";
import { isLegacyHost, ToolRestrictions } from "./host/legacy.js";
import { Fence, patchResolve } from "./host/policy.js";
import { childContext, pendingContext } from "./host/prompt.js";
import { RequestBroker } from "./host/requests.js";
import { claimPresets, isClaimed, presetScope, sessionPreset } from "./host/scope.js";
import { BindingStore, defaultStoreDirectory } from "./host/store.js";
import { createAnswerTool, createGrantTool, createRequestTool, createRevokeTool } from "./host/tools.js";
import { ANSWER_TOOL, DELEGATE_TOOLS, GRANT_TOOL, NOTES_TOOL, REQUEST_TOOL, REVOKE_TOOL, SWITCH_TOOL } from "./host/types.js";
export const name = PLUGIN_ID;
export const inject = ['tools', 'subagents', 'sandboxPolicy', 'workingDirectory', 'systemPrompt'];
export const Config = z.object({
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
});
/** The agent an assembly is for: `agent` when the host sets it, else the agent scope key. */
function agentOf(context) {
    if (context.agent !== undefined)
        return context.agent;
    const scope = context.scope;
    return typeof scope?.id === 'string' && scope.session !== undefined ? scope : undefined;
}
/** A live config value, or undefined when `apply` was called without the loader. */
function live(value) {
    return value?.get();
}
/**
 * Install the fence, the delegation tools, the write-access tools, and the
 * guidance, and provide the `completeSubagent` service.
 * @param ctx - the plugin context; the services in {@link inject} are present.
 * @param config - loaded settings.
 */
export function apply(ctx, config) {
    const copy = start(ctx, config);
    if (copy === undefined)
        return;
    copy.mount(ctx);
    try {
        ctx.provide('completeSubagent', { setChildModels: list => copy.setChildModels(list) });
    }
    catch (error) {
        // Another loaded copy already holds this name; that is a known limit, not a reason to stop.
        ctx.logger.warn(`${PLUGIN_ID}: providing the service failed: ${String(error)}`);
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
export function embed(ctx, options) {
    const { presets, childPreset, maxDepth = 0 } = options;
    return start(ctx, { presets: [...presets], childPreset, maxDepth, ownModel: false }, options);
}
/**
 * Start everything but the registrations.
 * @param ctx - the copy's context.
 * @param config - the settings; a missing one has its default.
 * @param own - set for a copy a package carries.
 * @returns the running copy, or undefined when it stays disabled.
 */
function start(ctx, config, own) {
    const host = ctx;
    const timeoutMs = () => readTimeout(live(config?.requestTimeoutSeconds)) * 1000;
    const childPreset = readChildPreset(config?.childPreset);
    const maxDepth = readMaxDepth(config?.maxDepth);
    let bundleModels;
    const models = () => bundleModels ?? readModels(live(config?.models));
    const presetSources = {
        agentPresets: () => host.get('agentPresets'),
        sessionProjections: () => host.get('sessionProjections'),
    };
    const serves = presetScope(readPresets(config?.presets), presetSources);
    const legacy = isLegacyHost(host.tools);
    const store = new BindingStore(own === undefined ? defaultStoreDirectory() : join(own.dataDirectory, 'children'));
    const notes = new ModelNotes(own === undefined ? defaultNotesFile() : join(own.dataDirectory, 'model-notes.json'));
    const outages = new ModelOutages();
    const pendingRoutes = new Map();
    const broker = new RequestBroker();
    const resolvePolicy = (session) => host.sandboxPolicy.resolve({ session });
    const warn = (message) => {
        try {
            ctx.logger.warn(message);
        }
        catch {
            // A host call must not fail because its warning could not be logged.
        }
    };
    // The host calls these for every session of every preset, and a throw would
    // fail a step or stop an agent from starting. A plugin failure stays here.
    const guarded = (label, fallback, run) => {
        try {
            return run();
        }
        catch (error) {
            warn(`${PLUGIN_ID}: ${label} failed: ${String(error)}`);
            return fallback;
        }
    };
    const fence = new Fence({ store, workingDirectory: host.workingDirectory, warn });
    let restore;
    try {
        restore = patchResolve(host.sandboxPolicy, (policy, request) => fence.narrow(policy, request));
    }
    catch (error) {
        warn(`${PLUGIN_ID} is disabled: ${String(error)}`);
        return undefined;
    }
    ctx.effect(() => restore);
    if (own !== undefined)
        ctx.effect(() => claimPresets(own.presets));
    // This listener adds no failure of its own; what `next` throws is the host's pipeline and stays its to handle.
    host.on('tools/execute', (call, next) => withinCall(call, next));
    // A child that a confined agent starts by other means (the official tools,
    // a workflow) shares that agent's access instead of the whole project. Only
    // a served parent passes it on; a child judged without its live parent is
    // judged by its own preset, which it took from that parent. When the parent's
    // preset cannot be read, the child is confined rather than freed.
    host.on('agent/created', ({ agent }) => {
        guarded('storing an inherited binding', undefined, () => {
            const { origin, parentSession } = agent.session.header;
            if (origin !== 'subagent' || parentSession === undefined)
                return;
            if (store.get(agent.id) !== undefined || store.get(parentSession) === undefined)
                return;
            if (!guarded('reading the parent preset', true, () => serves((host.get('agents')?.get(parentSession) ?? agent).session)))
                return;
            store.set({ version: 1, child: agent.id, parent: parentSession, workspace: null, grants: [], inherited: true });
        });
        // A child the host put away comes back for the parent's message: give it the model the parent switched it to before its first step.
        const route = pendingRoutes.get(agent.id);
        if (route !== undefined) {
            pendingRoutes.delete(agent.id);
            guarded('switching a returning subagent\'s model', undefined, () => selectRoute(agent, route, host.get('sessionController')));
        }
    });
    // A child of this plugin whose turn ended in an error waits for its parent, which is told what the error was.
    host.on('session/event', (session, event) => {
        if (event.type !== 'turn/end' && event.type !== 'turn/start')
            return;
        guarded('following a subagent\'s turn', undefined, () => {
            const binding = store.get(session.id);
            if (binding === undefined || binding.inherited === true)
                return;
            if (event.type === 'turn/start') {
                outages.resolve(session.id);
                return;
            }
            const reason = event.data?.reason;
            if (reason?.kind === 'completed')
                outages.finished(session.id);
            if (reason?.kind !== 'error' || reason.error === undefined)
                return;
            const agent = host.get('agents')?.get(session.id);
            const config = session.requestHeader?.()?.config;
            const route = agent === undefined ? undefined : routeOf(agent);
            const model = outages.runsOn(session.id) ?? (route !== undefined ? modelKey(route)
                : config?.provider !== undefined && config.model !== undefined ? modelKey({ provider: config.provider, model: config.model }) : 'its model');
            outages.record({ child: session.id, parent: binding.parent, model, failure: reason.error, at: Date.now() });
        });
    });
    const tools = Object.keys(DELEGATE_TOOLS);
    const canDelegate = (agent) => serves(agent.session)
        && tools.some(tool => host.tools.get(tool, agent) !== undefined && canStart(host.subagents, tool, agent, maxDepth));
    const conditions = {
        delegate: (agent) => serves(agent.session) && canStart(host.subagents, 'delegate', agent, maxDepth),
        delegate_fork: (agent) => serves(agent.session) && canStart(host.subagents, 'delegate_fork', agent, maxDepth),
        [REQUEST_TOOL]: (agent) => {
            const binding = store.get(agent.id);
            return binding !== undefined && binding.inherited !== true && serves(agent.session);
        },
        [ANSWER_TOOL]: (agent) => canDelegate(agent) || (broker.pendingFor(agent.id).length > 0 && serves(agent.session)),
        [GRANT_TOOL]: canDelegate,
        [REVOKE_TOOL]: canDelegate,
        [NOTES_TOOL]: (agent) => models().length > 0 && canDelegate(agent),
        [SWITCH_TOOL]: (agent) => models().length > 0 && canDelegate(agent),
    };
    const withheld = (tool, agent) => own?.withhold !== undefined
        && own.withhold[sessionPreset(agent.session, presetSources) ?? '']?.includes(tool) === true;
    const visible = (tool, agent) => guarded(`the visibility check of ${tool}`, false, () => conditions[tool](agent) && !withheld(tool, agent));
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
    };
    const sites = new Set();
    let disposed = false;
    const buildDelegation = (list) => [
        ...tools.map(tool => [tool, createDelegateTool(tool, list, deps)]),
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
    ];
    const register = (site, tool, definition) => site.host.tools.register(definition, { when: ({ agent }) => visible(tool, agent) });
    /** Bring the delegation tools of every site up to the current model list. */
    const refresh = () => {
        const list = models();
        const key = JSON.stringify(list);
        const stale = [...sites].filter(site => site.key !== key);
        if (stale.length === 0)
            return;
        // Build first, so a definition that fails to build leaves the old tools in place.
        const definitions = buildDelegation(list);
        for (const site of stale) {
            for (const dispose of site.tools.splice(0))
                dispose();
            site.key = key;
            for (const [tool, definition] of definitions)
                site.tools.push(register(site, tool, definition));
        }
    };
    const remove = (site) => {
        if (!sites.delete(site))
            return;
        for (const dispose of [...site.tools.splice(0), ...site.rest.splice(0)])
            dispose();
    };
    const mount = (target) => {
        if (disposed)
            return () => { };
        const site = { host: target, tools: [], rest: [] };
        sites.add(site);
        target.effect(() => () => remove(site));
        refresh();
        site.rest.push(register(site, REQUEST_TOOL, createRequestTool(deps)), register(site, ANSWER_TOOL, createAnswerTool(deps)), register(site, GRANT_TOOL, createGrantTool(deps)), register(site, REVOKE_TOOL, createRevokeTool(deps)), ...mountContexts(site.host));
        if (legacy)
            for (const agent of guarded('listing the live agents', [], () => host.get('agents')?.list?.() ?? []))
                sync(agent);
        return () => remove(site);
    };
    ctx.effect(() => () => {
        disposed = true;
        for (const site of sites)
            remove(site);
    });
    host.on('loader/volatile-update', () => {
        guarded('rebuilding the delegation tools', undefined, refresh);
    });
    // This host drops `when`, so the same conditions become per-agent filters. A
    // step reads its tools before `agent/pre-step`, so a change seen there takes
    // effect on the agent's next step; a new agent is filtered before its first.
    // An embedded copy's tools exist only for the agents it serves, and those of a
    // preset it claimed are not for any other copy to filter.
    let sync = (_agent) => { };
    if (legacy) {
        const restrictions = new ToolRestrictions(Object.keys(conditions), (tool, agent) => visible(tool, agent));
        sync = (agent) => {
            if (sites.size === 0 || (own === undefined ? isClaimed(agent.session, presetSources) : !serves(agent.session)))
                return;
            guarded('updating the tool filter', undefined, () => restrictions.sync(agent));
        };
        ctx.effect(() => () => {
            guarded('lifting the tool filters', undefined, () => restrictions.dispose());
        });
        host.on('agent/created', ({ agent }) => sync(agent));
        host.on('agent/pre-step', ({ agent }, next) => {
            sync(agent);
            return next();
        });
        host.on('agent-preset/selected', (sessionId) => {
            const agent = guarded('finding the agent of a preset selection', undefined, () => host.get('agents')?.get(sessionId));
            if (agent !== undefined)
                sync(agent);
        });
        host.on('agent/disposed', ({ agent }) => restrictions.forget(agent));
    }
    const mountContexts = (site) => [site.systemPrompt.context({
            name: `${name}:child`,
            order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 1,
            interpolate: false,
            required: true,
            text: context => guarded('the child context', '', () => {
                const agent = agentOf(context);
                const binding = agent === undefined || !serves(agent.session) ? undefined : fence.bindingOf(agent.session);
                return binding === undefined ? '' : childContext(binding, !legacy);
            }),
        }), site.systemPrompt.context({
            name: `${name}:requests`,
            order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 2,
            interpolate: false,
            required: true,
            text: context => guarded('the requests context', '', () => {
                const agent = agentOf(context);
                return agent === undefined || !serves(agent.session) ? '' : pendingContext(broker.pendingFor(agent.id));
            }),
        }), site.systemPrompt.context({
            name: `${name}:outages`,
            order: site.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 3,
            interpolate: false,
            required: true,
            text: context => guarded('the outages context', '', () => {
                const agent = agentOf(context);
                return agent === undefined || !serves(agent.session) ? '' : outageContext(outages.pendingFor(agent.id), models(), child => outages.refused(child));
            }),
        })];
    return {
        mount,
        setChildModels(list) {
            if (childPreset === undefined || disposed)
                return;
            bundleModels = readModels(list);
            guarded('rebuilding the delegation tools', undefined, refresh);
        },
    };
}
