import { describe, expect, it } from 'vitest'
import { readCall, type AxNode, type AxWindow } from '../src/main/callNames/parse'

// Signal Desktop's call as its source draws it (ts/components/CallScreen, GroupCallRemoteParticipant), in AT-SPI's
// roles: a div is a "section", text a "static", a button a "push button". Not copied from a real call.
const text = (t: string): AxNode => ({ r: 'static', t })
const div = (c: string[], ...k: AxNode[]): AxNode => ({ r: 'section', c, k })
const hangup = (label: string): AxNode => ({ r: 'push button', t: label, c: ['CallControls__JoinLeaveButton', 'CallControls__JoinLeaveButton--hangup'] })
const controls = (title: string, status = '02:14') => div(['module-ongoing-call__footer'],
  div(['CallControls__InfoDisplay'], div(['CallControls__CallTitle'], text(title)), div(['CallControls__Status'], text(status))),
  { r: 'push button', t: 'Mute mic' }, hangup('End'))
const tile = (name: string, o: { talking?: boolean; hand?: boolean } = {}) => div(
  ['module-ongoing-call__group-call-remote-participant', 'group', ...(o.talking ? ['module-ongoing-call__group-call-remote-participant--speaking'] : [])],
  div(['module-ongoing-call__group-call-remote-participant__dropdown'], { r: 'push button', t: 'More actions' }),
  div(['module-ongoing-call__group-call-remote-participant__footer'], o.hand
    ? { r: 'push button', c: ['module-ongoing-call__group-call-remote-participant__info', 'module-ongoing-call__group-call-remote-participant__info--clickable'], k: [text('1'), { r: 'section', c: ['module-ongoing-call__group-call-remote-participant__info__contact-name'], k: [text(name)] }] }
    : div(['module-ongoing-call__group-call-remote-participant__info'], text(name))))
const direct = (name: string, more: string[] = []) => div(['module-calling__container', 'module-ongoing-call__container--direct', 'dark-theme', ...more], controls(name))
const group = (title: string, ...tiles: AxNode[]) => div(['module-calling__container', 'dark-theme'], div(['module-ongoing-call__participants'], ...tiles), controls(title, '3 people'))
const win = (...k: AxNode[]): AxWindow[] => [{ title: 'Signal', tree: { r: 'frame', k } }]

describe('who is in a Signal call', () => {
  it('a call with one person: the name under the controls is theirs; nobody is marked talking', () => {
    expect(readCall('signal', win(direct('Ada Lovelace')))).toEqual({ speaking: [], participants: ['Ada Lovelace'], me: null })
    // ringing: the name is already there
    expect(readCall('signal', win(direct('Ada Lovelace', ['module-ongoing-call__container--call-not-started']))).participants).toEqual(['Ada Lovelace'])
  })
  it('a group call: a name for each tile, and the tile Signal marks is who is talking', () => {
    const r = readCall('signal', win(group('Analytical Engine', tile('Ada Lovelace', { talking: true }), tile('Charles Babbage'), tile('Mary Somerville'))))
    expect(r.participants).toEqual(['Ada Lovelace', 'Charles Babbage', 'Mary Somerville'])
    expect(r.speaking).toEqual(['Ada Lovelace'])
    expect(r.me).toBeNull()
  })
  it('the group’s own name is never taken for a person, with tiles or before anyone joined', () => {
    expect(readCall('signal', win(group('Analytical Engine', tile('Ada Lovelace')))).participants).toEqual(['Ada Lovelace'])
    expect(readCall('signal', win(group('Analytical Engine')))).toEqual({ speaking: [], participants: [], me: null })
  })
  it('a raised hand puts the name in a button beside its number: the name is still read, the number is not', () => {
    const r = readCall('signal', win(group('Team', tile('Ada Lovelace', { hand: true, talking: true }), tile('Charles Babbage'))))
    expect(r.participants).toEqual(['Ada Lovelace', 'Charles Babbage'])
    expect(r.speaking).toEqual(['Ada Lovelace'])
  })
  it('labels of a tile’s own controls are never names', () => {
    expect(readCall('signal', win(group('Team', tile('Ada Lovelace')))).participants).not.toContain('More actions')
  })
  it('nothing is read outside the call: not the chats beside it, and not a window without a call', () => {
    const chats: AxNode = { r: 'list', k: [{ r: 'list item', k: [text('Grace Hopper'), text('See you at five')] }] }
    expect(readCall('signal', win(chats, direct('Ada Lovelace'))).participants).toEqual(['Ada Lovelace'])
    expect(readCall('signal', win(chats))).toEqual({ speaking: [], participants: [], me: null })
    // the title's class alone, outside a call, names nobody
    expect(readCall('signal', win(div(['CallControls__CallTitle'], text('Ada Lovelace')))).participants).toEqual([])
  })
  it('a tile or title that doesn’t hold exactly one name gives none (Them, never a wrong name)', () => {
    const two = div(['module-ongoing-call__group-call-remote-participant'], text('Ada Lovelace'), text('Charles Babbage'))
    const sentence = div(['module-ongoing-call__group-call-remote-participant'], text('Reconnecting to the call. Please wait.'))
    expect(readCall('signal', win(div(['module-calling__container'], two, sentence, tile('Mary Somerville')))).participants).toEqual(['Mary Somerville'])
    expect(readCall('signal', win(div(['module-calling__container', 'module-ongoing-call__container--direct'], div(['CallControls__CallTitle']))))).toEqual({ speaking: [], participants: [], me: null })
  })
  it('a name written on the element itself is read too (a tree that folds the text into its parent)', () => {
    const folded: AxNode = { r: 'section', c: ['module-calling__container', 'module-ongoing-call__container--direct'], k: [{ r: 'section', c: ['CallControls__CallTitle'], t: 'Ada Lovelace' }] }
    expect(readCall('signal', win(folded)).participants).toEqual(['Ada Lovelace'])
  })
})
