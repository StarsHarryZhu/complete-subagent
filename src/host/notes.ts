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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Kinds of work a note gives an effort for. */
export const WORK_KINDS = ['light', 'normal', 'hard'] as const

/** One kind of work. */
export type WorkKind = typeof WORK_KINDS[number]

/** What is known about one model. */
export interface ModelNote {
  /** `provider/model`, as a parent passes it to `delegate`. */
  readonly model: string
  /** What it does well, in a few phrases. */
  readonly strengths: string
  /** What it does poorly or costs, in a few phrases. */
  readonly weaknesses: string
  /** The effort id that suits each kind of work, for a model with selectable efforts. */
  readonly efforts: Readonly<Partial<Record<WorkKind, string>>>
  /** Where it came from: http(s) URLs. */
  readonly sources: readonly string[]
  /** The day it was recorded, `YYYY-MM-DD` in this computer's zone. */
  readonly checked: string
}

/** The longest strengths or weaknesses text a note keeps. */
export const NOTE_MAX_CHARS = 600

/** The most sources a note keeps. */
export const NOTE_MAX_SOURCES = 8

/** Days after which a note may be out of date. */
export const STALE_DAYS = 90

/**
 * The default notes file, following the host's home rule: `DSH_HOME`, then `~/.dsh`.
 * @param env - environment to read.
 * @returns the absolute path of the JSON file.
 */
export function defaultNotesFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'complete-subagent', 'model-notes.json')
}

/**
 * A day as `YYYY-MM-DD` in this computer's zone.
 * @param at - the moment.
 * @returns the date text.
 */
export function dayOf(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

/** Read one stored note, or undefined when it is malformed. */
function readNote(value: unknown): ModelNote | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { model, strengths, weaknesses, efforts, sources, checked } = value as Record<string, unknown>
  if (typeof model !== 'string' || !model.includes('/')) return undefined
  if (typeof strengths !== 'string' || typeof weaknesses !== 'string') return undefined
  if (typeof checked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(checked)) return undefined
  const stored = typeof efforts === 'object' && efforts !== null ? efforts as Record<string, unknown> : {}
  const kept: Partial<Record<WorkKind, string>> = {}
  for (const kind of WORK_KINDS) {
    const effort = stored[kind]
    if (typeof effort === 'string' && effort !== '') kept[kind] = effort
  }
  return {
    model,
    strengths,
    weaknesses,
    efforts: kept,
    sources: Array.isArray(sources) ? sources.filter((source): source is string => typeof source === 'string') : [],
    checked,
  }
}

/** File-backed notes, one per model. */
export class ModelNotes {
  private cache: Map<string, ModelNote> | undefined

  /** @param file - the JSON file; created with its folder on first write. */
  constructor(readonly file: string) {}

  /**
   * The note on one model.
   * @param model - `provider/model`.
   * @returns the stored note, if any.
   */
  get(model: string): ModelNote | undefined {
    this.cache ??= this.load()
    return this.cache.get(model)
  }

  /**
   * Store a note, replacing any earlier one on the same model. The cache is
   * updated first, so a failed write still shows the note for the life of
   * this process; the failure is rethrown for the caller to report.
   * @param note - the complete note.
   */
  set(note: ModelNote): void {
    const notes = this.load()
    notes.set(note.model, note)
    this.cache = notes
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify({ version: 1, notes: [...notes.values()] }, null, 2)}\n`)
    renameSync(temp, this.file)
  }

  private load(): Map<string, ModelNote> {
    const notes = new Map<string, ModelNote>()
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return notes
    }
    try {
      const value = JSON.parse(text) as { version?: unknown; notes?: unknown }
      if (value.version !== 1 || !Array.isArray(value.notes)) return notes
      for (const item of value.notes as unknown[]) {
        const note = readNote(item)
        if (note !== undefined) notes.set(note.model, note)
      }
    } catch {
      // A damaged file reads as empty; the next write replaces it.
    }
    return notes
  }
}
