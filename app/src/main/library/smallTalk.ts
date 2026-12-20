/**
 * Words that say nothing to look up by meaning: acknowledgements, greetings, filler and function words. A query made
 * only of these ("okay", "sounds good", "thanks") sits close to every meeting's small talk, whatever it is, so it is
 * not searched by meaning.
 *
 * Every entry is a word people say in a meeting without naming a subject. No word is here because one test query needed
 * it. Words that can name a subject alone ("meeting", "stuff", "budget") stay out. Contractions are single tokens
 * (the tokenizer keeps apostrophes), so the common ones are listed whole.
 *
 * Only erasable TypeScript syntax lives in this file: Node runs it directly (scripts/meaning-calibration imports it).
 */
export const SMALL_TALK_WORDS: ReadonlySet<string> = new Set([
  // acknowledgements, agreement, thanks and apology
  'ok', 'okay', 'yes', 'yeah', 'yep', 'no', 'nope', 'sure', 'right', 'alright', 'fine', 'good', 'great', 'cool', 'nice',
  'thanks', 'thank', 'sorry', 'please', 'welcome', 'sounds', 'worries',
  // greetings and farewells
  'hello', 'hi', 'hey', 'bye', 'goodbye',
  // filler sounds
  'um', 'uh', 'hmm', 'mm', 'well', 'so',
  // function words
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'do', 'for', 'from', 'i', 'if', 'in', 'is', 'it', 'its', 'me', 'my',
  'not', 'of', 'on', 'or', 'that', 'the', 'then', 'there', 'this', 'to', 'us', 'we', 'what', 'with', 'you', 'your',
  // common contractions
  "i'm", "i'll", "i've", "it's", "that's", "there's", "what's", "let's", "you're", "we're", "don't", "doesn't", "didn't", "can't",
])

/** the words of a query: lowercase letters, digits and apostrophes (curly ones read as straight) */
const wordsOf = (q: string): string[] => q.toLowerCase().replace(/\u2019/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean)

/** whether a query is only small talk, or has no words at all: nothing in it to look up by meaning */
export const smallTalk = (q: string): boolean => wordsOf(q).every((w) => SMALL_TALK_WORDS.has(w))
