import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ModelNotes, dayOf, defaultNotesFile } from '../src/host/notes.ts'
import type { ModelNote } from '../src/host/notes.ts'
import { tempDir } from './helpers.ts'

const note = (model: string, strengths = 'fast'): ModelNote => ({
  model,
  strengths,
  weaknesses: 'shallow',
  efforts: { light: 'low', normal: 'high' },
  sources: ['https://example.com'],
  checked: '2026-11-30',
})

describe('the model notes table', () => {
  it('lives in this plugin\'s data folder under the host home', () => {
    expect(defaultNotesFile({ DSH_HOME: '/h' })).toBe('/h/plugin-data/complete-subagent/model-notes.json')
    expect(defaultNotesFile({ DSH_HOME: '' })).toMatch(/\/\.dsh\/plugin-data\/complete-subagent\/model-notes\.json$/u)
  })

  it('stores one note per model, replacing an earlier one, and reads them back in a new instance', () => {
    const file = join(tempDir(), 'deep', 'model-notes.json')
    const notes = new ModelNotes(file)
    expect(notes.get('ds/flash')).toBeUndefined()
    notes.set(note('ds/flash'))
    notes.set(note('ds/pro'))
    notes.set(note('ds/flash', 'very fast'))
    const again = new ModelNotes(file)
    expect(again.get('ds/flash')).toEqual(note('ds/flash', 'very fast'))
    expect(again.get('ds/pro')).toEqual(note('ds/pro'))
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 1, notes: [{ model: 'ds/flash' }, { model: 'ds/pro' }] })
  })

  it('keeps a note another process stored since this one last read', () => {
    const file = join(tempDir(), 'model-notes.json')
    const mine = new ModelNotes(file)
    expect(mine.get('ds/pro')).toBeUndefined()
    new ModelNotes(file).set(note('ds/pro'))
    mine.set(note('ds/flash'))
    expect(new ModelNotes(file).get('ds/pro')).toEqual(note('ds/pro'))
    expect(mine.get('ds/pro')).toEqual(note('ds/pro'))
  })

  it('reads a damaged file as empty and drops malformed rows', () => {
    const file = join(tempDir(), 'model-notes.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{not json')
    expect(new ModelNotes(file).get('ds/pro')).toBeUndefined()
    writeFileSync(file, JSON.stringify({
      version: 1,
      notes: [
        note('ds/pro'),
        { ...note('ds/bad'), checked: 'yesterday' },
        { ...note('nomodel'), model: 'no-slash' },
        { ...note('ds/odd'), efforts: { light: 3, hard: 'max', extra: 'x' }, sources: ['https://a', 7] },
      ],
    }))
    const notes = new ModelNotes(file)
    expect(notes.get('ds/pro')).toEqual(note('ds/pro'))
    expect(notes.get('ds/bad')).toBeUndefined()
    expect(notes.get('no-slash')).toBeUndefined()
    expect(notes.get('ds/odd')).toMatchObject({ efforts: { hard: 'max' }, sources: ['https://a'] })
  })

  it('dates a note by this computer\'s day', () => {
    expect(dayOf(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
  })
})
