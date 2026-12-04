/**
 * `model_notes_set`: a parent records what it found out about a model its
 * children may run, usually from a research child with web search, so the
 * delegation tools show it from then on, in this and every later conversation.
 * @module complete-subagent/host/notes-tool
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ChildModel } from '../shared/settings.ts';
import type { ModelNotes } from './notes.ts';
import type { LlmLike } from './types.ts';
/** What the tool reads. */
export interface NotesToolDeps {
    readonly notes: ModelNotes;
    /** The LLM runtime, read at call time because it is optional. */
    readonly llm: () => LlmLike | undefined;
    /** The current time; replaceable in tests. */
    readonly now?: () => Date;
}
/**
 * Build the tool for the current model list, which its `model` parameter names.
 * @param models - the settings' model list.
 * @param deps - the table and services.
 * @returns a registry-ready definition.
 */
export declare function createNotesTool(models: readonly ChildModel[], deps: NotesToolDeps): ToolDefinition;
