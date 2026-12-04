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
import type { Context, Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { ChildModel, ChildModelInput } from './shared/settings.ts';
export declare const name = "complete-subagent";
export declare const inject: string[];
export interface Config {
    /** Seconds a parent has to answer a write-access request before it counts as denied. */
    requestTimeoutSeconds: Volatile<number>;
    /** Models a parent may choose for a child, with the efforts each allows. */
    models: Volatile<ChildModel[]>;
    /** Agent presets whose agents the plugin serves; empty serves every agent. */
    presets: string[];
    /** Agent preset `delegate` children run; empty keeps the parent's. */
    childPreset: string;
    /** False keeps `delegate` children off the parent's own model when models are listed. */
    ownModel: boolean;
    /** How deep delegation may go from a top-level session; 0 uses the host's subagent setting. */
    maxDepth: number;
}
/** `ctx.completeSubagent`: what a bundle that mounts this plugin can change at run time. */
export interface CompleteSubagentService {
    /**
     * Replace the `models` setting until the row reloads, so call it whenever the
     * service appears. Does nothing on a copy without `childPreset`: that is a
     * standalone install, whose list belongs to the user's normal sessions.
     * @param models - the models a parent may choose for a child, in order.
     */
    setChildModels(models: readonly ChildModelInput[]): void;
}
/** What a package that carries its own copy decides. */
export interface EmbedOptions {
    /** Where the copy keeps its bindings and its model notes. */
    readonly dataDirectory: string;
    /** The agent presets it serves; other copies in this process leave them alone. */
    readonly presets: readonly string[];
    /** The preset `delegate` children run. */
    readonly childPreset: string;
    /** How deep delegation may go from a top-level session; 0 uses the host's subagent setting. */
    readonly maxDepth?: number;
    /** Tools kept from the agents of a preset, by preset id. */
    readonly withhold?: Readonly<Record<string, readonly string[]>>;
}
/** An embedded copy; its children run only the models set here. */
export interface EmbeddedSubagents extends CompleteSubagentService {
    /**
     * Register the tools and prompt texts in one context, for the presets' own
     * scope. They go with that context or with the copy, whichever ends first.
     * @param ctx - a context with the `tools` and `systemPrompt` services.
     * @returns takes them out again.
     */
    mount(ctx: Context): () => void;
}
export declare const Config: z<Config>;
/**
 * Install the fence, the delegation tools, the write-access tools, and the
 * guidance, and provide the `completeSubagent` service.
 * @param ctx - the plugin context; the services in {@link inject} are present.
 * @param config - loaded settings.
 */
export declare function apply(ctx: Context, config: Config): void;
/**
 * Run a copy of the plugin for a package's own presets: the fence, requests, and
 * model switching start at once; the tools and prompt texts appear where
 * {@link EmbeddedSubagents.mount} puts them.
 * @param ctx - a context with the services in {@link inject}; its end stops the copy.
 * @param options - what the package decides.
 * @returns the copy, or undefined when this host cannot carry the fence.
 */
export declare function embed(ctx: Context, options: EmbedOptions): EmbeddedSubagents | undefined;
