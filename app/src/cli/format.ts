export const cleanNotes = (s: string) => s.replace(/<\/?mine>/g, '')
export const localDate = (ms: number) => { const d = new Date(ms); const pad = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
export const duration = (ms: number) => { const m = Math.floor(Math.max(0, ms) / 60000); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : m ? `${m}m` : `${Math.floor(Math.max(0, ms) / 1000)}s` }
export const offset = (ms: number) => { const s = Math.floor(ms / 1000), m = Math.floor(s / 60); return `${m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}` : String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` }
export const cut = (s: string, width: number) => { const chars = Array.from(s.replace(/\s+/g, ' ')); return chars.length > width ? chars.slice(0, Math.max(1, width - 1)).join('') + '…' : chars.join('') }
export function wrap(text: string, width: number): string {
  return text.split('\n').map(line => {
    const out: string[] = []
    const indent = (line.match(/^\s*/)![0]).slice(0, Math.max(0, width - 2))
    let row = indent
    for (const word of line.trim().split(/\s+/)) {
      if (row.trim() && Array.from((row + ' ' + word).replace(/\x1b\[[0-9;]*m/g, '')).length > width) { out.push(row); row = indent }
      row += (row.trim() ? ' ' : '') + word
    }
    out.push(row)
    return out.join('\n')
  }).join('\n')
}

/** Keep incomplete words between tokens so streamed answers wrap at word boundaries. */
export function streamWords(write: (text: string) => void, width: number) {
  let pending = '', column = 0, space = false
  const word = (value: string) => {
    if (column && column + (space ? 1 : 0) + Array.from(value).length > width) { write('\n'); column = 0; space = false }
    if (space && column) { write(' '); column++ }
    write(value); column += Array.from(value).length; space = false
  }
  return {
    push(text: string) {
      pending += text
      for (;;) {
        const at = pending.search(/\s/)
        if (at < 0) break
        if (at) word(pending.slice(0, at))
        const sep = pending[at]; pending = pending.slice(at + 1)
        if (sep === '\n') { write('\n'); column = 0; space = false } else space = true
      }
    },
    end() { if (pending) { word(pending); pending = '' } },
  }
}
