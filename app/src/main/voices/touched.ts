import type { DatabaseSync } from 'node:sqlite'

/**
 * The meetings whose lines, attendees, own address or record of who was unmuted were written since this was last asked, and the ones
 * that were stopped, carried on, moved to the Trash or brought back: what the catch-up (index.ts) needs to know before
 * it trusts what it found out about a meeting earlier.
 *
 * Kept by triggers that belong to this connection and are gone with it (nothing is added to the file), so every way of
 * writing through it counts: a line saved, hidden or named, a transcript replaced, a backup coming in. Only what the
 * catch-up reads of a line is watched: its side, its words (they say whether it was a room), its name, whether it is shown.
 */
export function touchedMeetings(db: DatabaseSync): () => string[] {
  const note = (id: string) => `INSERT OR IGNORE INTO voices_touched (meeting_id) VALUES (${id});`
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS voices_touched (meeting_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_line_ai AFTER INSERT ON segments BEGIN ${note('new.meeting_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_line_ad AFTER DELETE ON segments BEGIN ${note('old.meeting_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_line_au AFTER UPDATE OF meeting_id, track, text, speaker, hidden ON segments BEGIN
      ${note('old.meeting_id')} ${note('new.meeting_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_unmuted_ai AFTER INSERT ON recording_speakers BEGIN ${note('new.meeting_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_unmuted_ad AFTER DELETE ON recording_speakers BEGIN ${note('old.meeting_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS voices_touched_meeting_au AFTER UPDATE OF state, source, trashed_at, attendees, own_email ON meetings BEGIN ${note('new.id')} END;
  `)
  const all = db.prepare('SELECT meeting_id FROM voices_touched'), clear = db.prepare('DELETE FROM voices_touched')
  return () => {
    const ids = (all.all() as Array<{ meeting_id: string }>).map(r => r.meeting_id)
    if (ids.length) clear.run()
    return ids
  }
}
