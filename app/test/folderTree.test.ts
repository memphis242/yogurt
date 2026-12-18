import { afterEach, describe, expect, it } from 'vitest'
import { openStore } from '../src/main/store'
import { folderPath, folderRows, moveTargets, subtree, treeOrder } from '../src/shared/folderTree'
import { neighboursAgree, parseFolderSuggestion } from '../src/shared/folderSuggestion'

const stores: ReturnType<typeof openStore>[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()) })
const meeting = (s: ReturnType<typeof openStore>, title: string, startedAt: number) =>
  s.createMeeting({ title, startedAt, endedAt: startedAt + 1, eventId: null, app: null, attendees: [], state: 'done' })

describe('folder tree helpers', () => {
  const f = (id: string, parentId?: string) => ({ id, name: id.toUpperCase(), ...(parentId ? { parentId } : {}) })
  const tree = [f('work'), f('home'), f('acme', 'work'), f('beta', 'work'), f('q1', 'acme')]
  it('walks the tree depth first, with depths, and names a folder by its path', () => {
    expect(folderRows(tree).map(r => [r.folder.id, r.depth, r.hasChildren])).toEqual([['work', 0, true], ['acme', 1, true], ['q1', 2, false], ['beta', 1, false], ['home', 0, false]])
    expect(folderPath(tree, 'q1')).toBe('WORK / ACME / Q1')
    expect([...subtree(tree, 'work')].sort()).toEqual(['acme', 'beta', 'q1', 'work'])
  })
  it('offers every place but the folder itself and what is inside it', () => {
    expect(moveTargets(tree, 'acme').map(x => x.id)).toEqual(['work', 'beta', 'home'])
  })
  it('keeps a parent before its folders when siblings are reordered, and ignores moves across parents', () => {
    expect(treeOrder(tree, ['home', 'work', 'beta', 'acme', 'q1'])).toEqual(['home', 'work', 'beta', 'acme', 'q1'])
    // q1 dragged above work stays inside acme
    expect(treeOrder(tree, ['q1', 'work', 'acme', 'beta', 'home'])).toEqual(['work', 'acme', 'q1', 'beta', 'home'])
  })
  it('shows a loop or a missing parent at the top level instead of losing folders', () => {
    const loop = [f('a', 'b'), f('b', 'a'), f('c', 'gone')]
    expect(folderRows(loop).map(r => r.folder.id).sort()).toEqual(['a', 'b', 'c'])
    expect(folderPath(loop, 'a')).toBe('B / A')
  })
})

describe('nested folders in the store', () => {
  function setup() {
    const s = openStore(':memory:'); stores.push(s)
    const work = s.createFolder('Work'), acme = s.createFolder('Acme', undefined, undefined, work.id), q1 = s.createFolder('Q1', undefined, undefined, acme.id)
    const home = s.createFolder('Home')
    return { s, work, acme, q1, home }
  }
  it('makes a folder inside another, and one asked inside a folder that is not there at the top level', () => {
    const { s, work, acme } = setup()
    expect(s.folder(acme.id)?.parentId).toBe(work.id)
    expect(s.createFolder('Loose', undefined, undefined, 'missing').parentId).toBeUndefined()
  })
  it('refuses to move a folder into itself or a folder inside it, and moves it anywhere else', () => {
    const { s, work, acme, q1, home } = setup()
    expect(s.setFolderParent(work.id, work.id)).toBe(false)
    expect(s.setFolderParent(work.id, q1.id)).toBe(false)
    expect(s.setFolderParent(work.id, 'missing')).toBe(false)
    expect(s.folder(work.id)?.parentId).toBeUndefined()
    expect(s.setFolderParent(acme.id, home.id)).toBe(true)
    expect(s.folder(acme.id)?.parentId).toBe(home.id)
    expect(s.setFolderParent(acme.id, null)).toBe(true)
    expect(s.folder(acme.id)?.parentId).toBeUndefined()
  })
  it('counts, lists and searches a folder with what is in its subfolders, once each', () => {
    const { s, work, acme, q1, home } = setup()
    const a = meeting(s, 'Acme kickoff', 1), b = meeting(s, 'Q1 plan', 2), c = meeting(s, 'Groceries', 3)
    s.addToFolder(acme.id, a.id); s.addToFolder(q1.id, b.id); s.addToFolder(work.id, b.id); s.addToFolder(home.id, c.id)
    s.addSegments([{ meetingId: b.id, track: 'them', startMs: 0, endMs: 1000, text: 'The quarterly budget is set.', speaker: null }])
    const count = (id: string) => s.folders().find(f => f.id === id)!.count
    expect([count(work.id), count(acme.id), count(q1.id), count(home.id)]).toEqual([2, 2, 1, 1])
    expect(s.folderMeetingIds(work.id)).toEqual([b.id, a.id])
    expect(s.meetingCards({ folder: work.id, limit: 10 }).map(m => m.id)).toEqual([b.id, a.id])
    expect(s.search('budget', 10, work.id).map(h => h.meetingId)).toEqual([b.id])
    expect(s.search('budget', 10, home.id)).toEqual([])
    s.trashMeeting(a.id)
    expect(count(work.id)).toBe(1)
  })
  it('deleting a folder keeps its meetings and moves the folders inside it up to where it was', () => {
    const { s, work, acme, q1 } = setup()
    const m = meeting(s, 'Kickoff', 1)
    s.addToFolder(acme.id, m.id)
    s.deleteFolder(acme.id)
    expect(s.folder(q1.id)?.parentId).toBe(work.id)
    expect(s.meeting(m.id)).toBeDefined()
    expect(s.folders().map(f => f.name)).not.toContain('Acme')
  })
})

describe('suggestions with nested folders', () => {
  const folders = [{ id: 'w', name: 'Work' }, { id: 'a', name: 'Work / Acme' }, { id: 'h', name: 'Home' }, { id: 'ha', name: 'Home / Acme' }]
  it('matches the exact path, or an own name only one folder has', () => {
    expect(parseFolderSuggestion('{"folder":"Work / Acme","confidence":0.9,"new":null}', folders).folderId).toBe('a')
    expect(parseFolderSuggestion('{"folder":"Acme","confidence":0.9}', folders).folderId).toBeNull()
    expect(parseFolderSuggestion('{"folder":"Home","confidence":0.9}', folders).folderId).toBe('h')
  })
  it('takes a new folder only when none was picked, surely, short and plain, and not one already there', () => {
    expect(parseFolderSuggestion('{"folder":null,"confidence":0.95,"new":"Hiring"}', folders)).toEqual({ folderId: null, confidence: 0.95, proposal: { name: 'Hiring', parentId: null } })
    expect(parseFolderSuggestion('{"folder":null,"confidence":0.95,"new":"Work / Hiring"}', folders).proposal).toEqual({ name: 'Hiring', parentId: 'w' })
    for (const raw of ['{"folder":null,"confidence":0.85,"new":"Hiring"}', '{"folder":"Work","confidence":0.95,"new":"Hiring"}',
      '{"folder":null,"confidence":0.95,"new":"acme"}', '{"folder":null,"confidence":0.95,"new":"Weekly sync with the whole team"}',
      '{"folder":null,"confidence":0.95,"new":"Planning 2026"}', '{"folder":null,"confidence":0.95,"new":"Nowhere / Hiring"}', '{"folder":null,"confidence":0.95,"new":3}'])
      expect(parseFolderSuggestion(raw, folders).proposal).toBeUndefined()
  })
  it('keeps a pick the nearest meetings back, and drops a new folder when they sit in one already', () => {
    expect(neighboursAgree([], { folderMeetings: new Set(['x']) })).toBeUndefined()
    expect(neighboursAgree(['y', 'z', 'x'], { folderMeetings: new Set(['x']) })).toBe(true)
    expect(neighboursAgree(['y', 'z'], { folderMeetings: new Set(['x']) })).toBe(false)
    const folderOf = (id: string) => ({ y: ['w'], z: ['w'], q: ['h'] } as Record<string, string[]>)[id] ?? []
    expect(neighboursAgree(['y', 'z'], { proposal: true, folderOf })).toBe(false)
    expect(neighboursAgree(['y', 'q'], { proposal: true, folderOf })).toBe(true)
  })
})
