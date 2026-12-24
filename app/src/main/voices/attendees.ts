import type { Meeting } from '../store'
import { isRoom, personEmail } from '../../shared/people'

/** a name for comparing only: the same normalising an address gets */
const comparable = personEmail

/**
 * The people on the other side: the meeting's attendees without the person using Yogurt and without booked rooms
 * (a room is on the invite but never speaks). The own address decides who the person is where both it and the
 * attendee's address are known, as in the people list; otherwise the person's own names do.
 */
export function otherAttendees(m: Pick<Meeting, 'attendees' | 'ownEmail'>, myNames: readonly string[] = []) {
  const mine = myNames.filter(n => n.trim()).map(comparable)
  return m.attendees.filter(p => {
    if (isRoom(p)) return false
    if (m.ownEmail && p.email) return personEmail(p.email) !== personEmail(m.ownEmail)
    return !mine.includes(comparable(p.name))
  })
}
