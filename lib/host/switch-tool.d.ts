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
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ChildModel } from '../shared/settings.ts';
import type { Route } from './models.ts';
import type { ModelOutages } from './outages.ts';
import type { BindingStore } from './store.ts';
import type { AgentLike, AgentsLike, LlmLike, SessionControllerLike, SubagentsLike } from './types.ts';
/** What the tool reads. */
export interface SwitchToolDeps {
    readonly store: BindingStore;
    readonly outages: ModelOutages;
    readonly subagents: SubagentsLike;
    /** The LLM runtime, read at call time because it is optional. */
    readonly llm: () => LlmLike | undefined;
    /** Live agents, to switch a child at once. */
    readonly agents: () => AgentsLike | undefined;
    /** 0.2.1-rc.5's session controller, which records a selection where `agent.model` is missing. */
    readonly sessionController: () => SessionControllerLike | undefined;
    /** Routes waiting for children the host has put away, applied when each comes back. */
    readonly pendingRoutes: Map<string, Route>;
}
/**
 * Record a route for an agent's next step, on any supported host.
 * @param agent - a live agent.
 * @param route - provider, model, and the effort when one is chosen.
 * @param sessionController - the session controller, for 0.2.1-rc.5.
 * @throws when the host offers neither way.
 */
export declare function selectRoute(agent: AgentLike, route: Route, sessionController: SessionControllerLike | undefined): void;
/**
 * Build the tool for the current model list, which its `model` parameter names.
 * @param models - the settings' model list.
 * @param deps - shared state and services.
 * @returns a registry-ready definition.
 */
export declare function createSwitchTool(models: readonly ChildModel[], deps: SwitchToolDeps): ToolDefinition;
