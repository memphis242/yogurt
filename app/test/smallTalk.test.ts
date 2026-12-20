import { describe, expect, it } from 'vitest'
import { smallTalk } from '../src/main/library/smallTalk'

describe('smallTalk', () => {
  it('is true for acknowledgements, greetings and thanks', () => {
    for (const q of ['okay', 'Sounds good, thanks!', 'no worries', 'hello', 'um', 'Yeah, sure.', 'bye']) expect(smallTalk(q), q).toBe(true)
  })
  it('is false once a word names a subject', () => {
    for (const q of ['okay budget', 'meeting', 'thanks for the roadmap', 'weather in paris', 'sorry about the outage']) expect(smallTalk(q), q).toBe(false)
  })
  it('ignores case and punctuation', () => {
    expect(smallTalk('  OKAY!!!  ')).toBe(true)
    expect(smallTalk('"Thank you."')).toBe(true)
    expect(smallTalk('okay... budget?')).toBe(false)
  })
  it('reads contractions with straight or curly apostrophes as one word', () => {
    expect(smallTalk("I'm sorry")).toBe(true)
    expect(smallTalk('that\u2019s fine')).toBe(true)
    expect(smallTalk("I'm sorry about Hartwell")).toBe(false)
  })
  it('treats a query with no words as small talk, since nothing in it can be looked up', () => {
    expect(smallTalk('')).toBe(true)
    expect(smallTalk('  ?! ')).toBe(true)
  })
  it('keeps words of other scripts as words', () => {
    expect(smallTalk('okay 予算')).toBe(false)
  })
})
