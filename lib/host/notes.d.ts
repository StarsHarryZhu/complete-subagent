/**
 * The model notes table: what parents found out about the models a child may
 * run (strengths, weaknesses, and the reasoning effort that suits light,
 * normal, and hard work), so the choice of a child's model and effort can rest
 * on it now and in later conversations.
 *
 * One JSON file for every parent on this machine, under
 * `$DSH_HOME/plugin-data/complete-subagent/model-notes.json`: a model is the
 * same model in every conversation. A parent fills it with `model_notes_set`,
 * usually from what a child with web search found; the delegation tools show
 * each listed model's note. Reads are cached; a write first rereads the file,
 * so a row another host process stored in between survives, and replaces it
 * atomically.
 * @module complete-subagent/host/notes
 */
/** Kinds of work a note gives an effort for. */
export declare const WORK_KINDS: readonly ["light", "normal", "hard"];
/** One kind of work. */
export type WorkKind = typeof WORK_KINDS[number];
/** What is known about one model. */
export interface ModelNote {
    /** `provider/model`, as a parent passes it to `delegate`. */
    readonly model: string;
    /** What it does well, in a few phrases. */
    readonly strengths: string;
    /** What it does poorly or costs, in a few phrases. */
    readonly weaknesses: string;
    /** The effort id that suits each kind of work, for a model with selectable efforts. */
    readonly efforts: Readonly<Partial<Record<WorkKind, string>>>;
    /** Where it came from: http(s) URLs. */
    readonly sources: readonly string[];
    /** The day it was recorded, `YYYY-MM-DD` in this computer's zone. */
    readonly checked: string;
}
/** The longest strengths or weaknesses text a note keeps. */
export declare const NOTE_MAX_CHARS = 600;
/** The most sources a note keeps. */
export declare const NOTE_MAX_SOURCES = 8;
/** Days after which a note may be out of date. */
export declare const STALE_DAYS = 90;
/**
 * The default notes file, following the host's home rule: `DSH_HOME`, then `~/.dsh`.
 * @param env - environment to read.
 * @returns the absolute path of the JSON file.
 */
export declare function defaultNotesFile(env?: NodeJS.ProcessEnv): string;
/**
 * A day as `YYYY-MM-DD` in this computer's zone.
 * @param at - the moment.
 * @returns the date text.
 */
export declare function dayOf(at: Date): string;
/** File-backed notes, one per model. */
export declare class ModelNotes {
    readonly file: string;
    private cache;
    /** @param file - the JSON file; created with its folder on first write. */
    constructor(file: string);
    /**
     * The note on one model.
     * @param model - `provider/model`.
     * @returns the stored note, if any.
     */
    get(model: string): ModelNote | undefined;
    /**
     * Store a note, replacing any earlier one on the same model. The cache is
     * updated first, so a failed write still shows the note for the life of
     * this process; the failure is rethrown for the caller to report.
     * @param note - the complete note.
     */
    set(note: ModelNote): void;
    private load;
}
