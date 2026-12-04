/**
 * `model_notes_set`: a parent records what it found out about a model its
 * children may run, usually from a research child with web search, so the
 * delegation tools show it from then on, in this and every later conversation.
 * @module complete-subagent/host/notes-tool
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { modelKey } from "../shared/settings.js";
import { offeredEfforts } from "./models.js";
import { NOTE_MAX_CHARS, NOTE_MAX_SOURCES, WORK_KINDS, dayOf } from "./notes.js";
import { NOTES_TOOL } from "./types.js";
/** What each effort parameter is for. */
const EFFORT_USE = {
    light: 'light, mechanical work (copying, renaming, short lookups)',
    normal: 'ordinary work (most research, writing, and edits)',
    hard: 'hard work (deep reasoning, tricky code, careful analysis)',
};
/** Read one required text field. */
function text(value, field) {
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`\`${field}\` must be a non-empty text`);
    const trimmed = value.trim();
    if (trimmed.length > NOTE_MAX_CHARS)
        throw new Error(`\`${field}\` is ${trimmed.length} characters; keep it under ${NOTE_MAX_CHARS}.`);
    return trimmed;
}
/** Read the sources: http(s) URLs, repeats dropped. */
function sourcesOf(value) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        throw new Error('`sources` must be a list of URLs');
    const urls = [...new Set(value.map(item => typeof item === 'string' ? item.trim() : ''))];
    for (const url of urls) {
        if (!/^https?:\/\/\S+$/u.test(url))
            throw new Error(`Source "${url}" is not an http(s) URL.`);
    }
    if (urls.length > NOTE_MAX_SOURCES)
        throw new Error(`Give at most ${NOTE_MAX_SOURCES} sources.`);
    return urls;
}
/**
 * Build the tool for the current model list, which its `model` parameter names.
 * @param models - the settings' model list.
 * @param deps - the table and services.
 * @returns a registry-ready definition.
 */
export function createNotesTool(models, deps) {
    return defineTool({
        name: NOTES_TOOL,
        description: 'Record what you found out about one model your children may run, so the delegation tools show it from now on, '
            + 'in this and every later conversation: what it does well and poorly (speed and price included), and which reasoning effort '
            + 'suits light, normal, and hard work. Base it on research, usually a child\'s web search of the provider\'s documentation, '
            + 'model card, pricing, and independent evaluations, or on how the model did on your own tasks. It replaces the model\'s earlier note.',
        parameters: {
            model: {
                type: 'string',
                required: true,
                ...models.length === 0 ? {} : { enum: models.map(modelKey) },
                description: 'The model as "provider/model", one of those the delegation tools list.',
            },
            strengths: { type: 'string', required: true, description: `What it does well, in a few phrases (at most ${NOTE_MAX_CHARS} characters).` },
            weaknesses: { type: 'string', required: true, description: `What it does poorly, how slow or costly it is, in a few phrases (at most ${NOTE_MAX_CHARS} characters).` },
            ...Object.fromEntries(WORK_KINDS.map(kind => [`effort_${kind}`, {
                    type: 'string',
                    description: `The reasoning effort id for ${EFFORT_USE[kind]}, among those the model allows. Omit for a model without selectable efforts.`,
                }])),
            sources: { type: 'array', items: { type: 'string' }, description: `Up to ${NOTE_MAX_SOURCES} http(s) URLs the note rests on.` },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    model: { type: 'string', required: true },
                    checked: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{ type: 'text', text: `Recorded the note on ${value.model} (checked ${value.checked}). The delegation tools show it from your next step.` }],
        },
        isConcurrencySafe: () => true,
        async execute(raw, exec) {
            const args = raw;
            const model = typeof args.model === 'string' ? args.model.trim() : '';
            const entry = models.find(item => modelKey(item) === model);
            if (entry === undefined) {
                throw new Error(`Model "${model}" is not offered for subagents, so it needs no note. Note one of: ${models.map(modelKey).join(', ') || 'none are listed'}.`);
            }
            const strengths = text(args.strengths, 'strengths');
            const weaknesses = text(args.weaknesses, 'weaknesses');
            const sources = sourcesOf(args.sources);
            const named = WORK_KINDS.flatMap(kind => {
                const value = args[`effort_${kind}`];
                if (value === undefined)
                    return [];
                if (typeof value !== 'string' || value.trim() === '')
                    throw new Error(`\`effort_${kind}\` must be an effort id`);
                return [[kind, value.trim()]];
            });
            const efforts = {};
            if (named.length > 0) {
                const llm = deps.llm();
                if (llm === undefined && entry.reasoningEfforts.length === 0) {
                    throw new Error('The model\'s efforts cannot be checked because the `llm` service is unavailable; omit the effort fields.');
                }
                const offered = await offeredEfforts(entry, entry.reasoningEfforts, llm, exec.signal);
                for (const [kind, effort] of named) {
                    if (!offered.includes(effort)) {
                        throw new Error(offered.length === 0
                            ? `${model} has no selectable reasoning effort; omit the effort fields.`
                            : `Effort "${effort}" is not offered for ${model}. Choose among: ${offered.join(', ')}.`);
                    }
                    efforts[kind] = effort;
                }
            }
            exec.signal.throwIfAborted();
            const note = { model, strengths, weaknesses, efforts, sources, checked: dayOf(deps.now?.() ?? new Date()) };
            deps.notes.set(note);
            return { model, checked: note.checked };
        },
    });
}
