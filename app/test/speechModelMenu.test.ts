import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isValidElement, useEffect, type ReactElement, type ReactNode } from 'react'
import { SpeechModelMenu } from '../src/renderer/src/components/SpeechModelMenu'
import { Modal, ModalClose } from '../src/renderer/src/components/Modal'
import type { SpeechModelInfo } from '../src/shared/cliProtocol'

const hooks = vi.hoisted(() => ({ values: [] as unknown[], refs: [] as { current: unknown }[], state: 0, ref: 0 }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const i = hooks.state++
    if (!(i in hooks.values)) hooks.values[i] = typeof initial === 'function' ? initial() : initial
    return [hooks.values[i], (next: unknown) => { hooks.values[i] = typeof next === 'function' ? next(hooks.values[i]) : next }]
  },
  useRef: (initial: unknown) => hooks.refs[hooks.ref++] ?? (hooks.refs[hooks.ref - 1] = { current: initial }),
  useEffect: vi.fn(), useCallback: (fn: unknown) => fn,
}))
vi.mock('../src/renderer/src/motion', () => ({ usePopoverPresence: (value: unknown) => ({ value, props: {} }) }))
const models: SpeechModelInfo[] = [
  { id: 'whisper-small', name: 'Whisper small', engine: 'whisper', installed: true, default: true, bytes: 190085487 },
  { id: 'file:custom.bin', name: 'custom.bin', engine: 'whisper', installed: true, custom: true, bytes: 500 },
  { id: 'whisper-turbo', name: 'Whisper turbo', engine: 'whisper', installed: false, bytes: 574041195 },
  { id: 'parakeet', name: 'Parakeet', engine: 'parakeet', installed: false, bytes: 668757119, unavailable: 'parakeet-server is missing' },
]
const list = vi.fn(), transcribe = vi.fn(), focus = vi.fn()
function all(node: ReactNode, match: (el: ReactElement<Record<string, any>>) => boolean): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!isValidElement<Record<string, any>>(node)) return []
  return [...(match(node) ? [node] : []), ...all(node.props.children, match)]
}
const find = (tree: ReactNode, id: unknown) => all(tree, el => el.type === id || el.props['data-testid'] === id)[0]
function draw(disabled = false, current: string | null = null) {
  hooks.state = 0; hooks.ref = 0
  const tree = SpeechModelMenu({ id: 'note', current, disabled, transcribe })
  find(tree, 'speech-model-chip').props.ref.current = { focus }
  return tree
}
async function open() {
  find(draw(), 'speech-model-chip').props.onClick({ detail: 0 })
  await Promise.resolve()
  return draw()
}
async function choose(index = 2) {
  const tree = await open()
  all(tree, el => el.props.role === 'menuitemradio')[index].props.onClick()
  return draw()
}
beforeEach(async () => {
  vi.resetAllMocks(); hooks.values = []; hooks.refs = []
  list.mockResolvedValue(models); transcribe.mockResolvedValue(true)
  vi.stubGlobal('window', { yogurt: { transcript: { models: list } } })
  draw(); vi.mocked(useEffect).mock.calls[0][0](); await Promise.resolve()
})
afterEach(() => vi.unstubAllGlobals())

it('lists the returned models, marks the default and refuses an unavailable row', async () => {
  const tree = await open(), rows = all(tree, el => el.props.role === 'menuitemradio')
  expect(list).toHaveBeenCalled()
  expect(rows.map(row => row.key)).toEqual(models.map(model => model.id))
  expect(rows.map(row => row.props['aria-checked'])).toEqual([true, false, false, false])
  expect(rows[3].props.disabled).toBe(true); expect(rows[3].props.title).toBeTruthy()
  rows[3].props.onClick()
  expect(find(draw(), Modal)).toBeUndefined(); expect(transcribe).not.toHaveBeenCalled()
})
it.each([0, 1, 2])('asks before using a picked model, including the checked one (%s)', async index => {
  const tree = await choose(index), dialog = find(tree, Modal)
  expect(dialog.props).toMatchObject({ testId: 'speech-model-confirm', role: 'alertdialog', busy: false, closing: false })
  expect(find(tree, 'speech-model-confirm-yes').props['data-dialog-focus']).toBe(true)
  expect(find(tree, 'speech-model-confirm-no').type).toBe(ModalClose)
  expect(find(tree, 'speech-model-confirm-no').props['data-dialog-cancel']).toBe(true)
  expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
  expect(transcribe).not.toHaveBeenCalled()
})
it('starts exactly once with the confirmed id and closes after success', async () => {
  let complete!: (ok: boolean) => void
  transcribe.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve }))
  const tree = await choose(), yes = find(tree, 'speech-model-confirm-yes')
  yes.props.onClick(); yes.props.onClick()
  expect(transcribe).toHaveBeenCalledExactlyOnceWith(models[2].id)
  const pending = draw()
  expect(find(pending, Modal).props.busy).toBe(true)
  expect(find(pending, 'speech-model-confirm-yes').props.disabled).toBe(true)
  expect(find(pending, 'speech-model-confirm-no').props.disabled).toBe(true)
  complete(true); await Promise.resolve(); await Promise.resolve()
  expect(find(draw(), Modal).props).toMatchObject({ busy: false, closing: true })
})
it.each(['no', 'Escape'])('cancels through the shared dialog close path (%s)', async () => {
  const tree = await choose()
  find(tree, Modal).props.onCancel()
  expect(find(draw(), Modal)).toBeUndefined(); expect(transcribe).not.toHaveBeenCalled()
})
it('Escape closes the model menu without choosing', async () => {
  const tree = await open()
  all(tree, el => el.props.role === 'menu')[0].props.onKeyDown({ key: 'Escape', nativeEvent: {}, preventDefault() {}, stopPropagation() {} })
  expect(all(draw(), el => el.props.role === 'menu')).toHaveLength(0)
  expect(find(draw(), Modal)).toBeUndefined(); expect(transcribe).not.toHaveBeenCalled()
})
it('keeps a failed start open for retry, as the language picker does', async () => {
  transcribe.mockResolvedValueOnce(false)
  find(await choose(), 'speech-model-confirm-yes').props.onClick(); await Promise.resolve(); await Promise.resolve()
  expect(find(draw(), Modal).props).toMatchObject({ busy: false, closing: false })
  find(draw(), 'speech-model-confirm-yes').props.onClick(); await Promise.resolve(); await Promise.resolve()
  expect(transcribe).toHaveBeenCalledTimes(2)
  expect(find(draw(), Modal).props.closing).toBe(true)
})
it('disables the chip and refuses a stale row action while disabled', async () => {
  await open()
  const tree = draw(true)
  expect(find(tree, 'speech-model-chip').props.disabled).toBe(true)
  all(tree, el => el.props.role === 'menuitemradio')[0].props.onClick()
  expect(find(draw(true), Modal)).toBeUndefined(); expect(transcribe).not.toHaveBeenCalled()
})

it('checks the recorded model independently of this computer default', async () => {
  await open()
  const rows = all(draw(false, 'file:custom.bin'), el => el.props.role === 'menuitemradio')
  expect(rows.map(row => row.props['aria-checked'])).toEqual([false, true, false, false])
  const missing = all(draw(false, 'file:removed.bin'), el => el.props.role === 'menuitemradio')
  expect(missing.every(row => !row.props['aria-checked'])).toBe(true)
})
