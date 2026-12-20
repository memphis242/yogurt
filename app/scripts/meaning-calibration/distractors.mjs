// Dev-only: deterministic synthetic meetings that are unrelated to the calibration library and its queries, to pad the
// library to thousands of chunks (scale.mjs). Each meeting is one of many small domains (a clinic, a theater, a shipyard),
// talked about in the same register as dataset.json: short turns, some small talk and tangents, a one-paragraph summary.
// No domain is one the queries ask about (servers, hiring, pricing, security, outages, mobile apps, finance, weather,
// food, sports, travel, science), so a distractor is wrong for every query by construction.

const mulberry32 = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }

const DOMAINS = [
  { name: 'Veterinary clinic', things: ['kennel space', 'vaccine schedule', 'intake form', 'x-ray room', 'surgery slots', 'boarding rota', 'sedation log', 'lab courier', 'puppy classes', 'reception desk'], roles: ['the vet techs', 'the front desk', 'Dr. Okafor', 'the night nurse', 'the groomers'] },
  { name: 'Public library branch', things: ['story hour', 'the returns bin', 'large print shelves', 'the microfilm reader', 'summer reading list', 'interlibrary loans', 'the teen corner', 'the catalog migration', 'overdue notices', 'the book sale'], roles: ['the circulation desk', 'the children librarian', 'the volunteers', 'the branch manager', 'the archivist'] },
  { name: 'Textile mill', things: ['the loom line', 'dye batches', 'yarn deliveries', 'the cutting table', 'shuttle repairs', 'bolt inspection', 'the steam press', 'fabric samples', 'the spinning frame', 'lint filters'], roles: ['the floor supervisor', 'the dye house', 'the weavers', 'the mechanic', 'the sample room'] },
  { name: 'Water utility', things: ['the pump station', 'main flushing', 'valve exercising', 'the chlorine feed', 'meter replacements', 'the reservoir level', 'hydrant tests', 'pipe relining', 'the intake screen', 'leak surveys'], roles: ['the field crew', 'the operators', 'the plant chemist', 'the dispatcher', 'the inspector'] },
  { name: 'Film post-production', things: ['the rough cut', 'color grading', 'the sound mix', 'foley sessions', 'the title sequence', 'dailies review', 'subtitle files', 'the trailer cut', 'archival footage', 'the score spotting'], roles: ['the editor', 'the colorist', 'the sound team', 'the producer', 'the assistant editors'] },
  { name: 'Parish committee', things: ['the roof fund', 'the choir schedule', 'the bake sale table', 'the hall booking', 'the bell tower repair', 'the winter clothing drive', 'the newsletter', 'the garden beds', 'the youth group trip', 'the donor letters'] , roles: ['the treasurer', 'the deacons', 'the choir director', 'the sexton', 'the volunteers'] },
  { name: 'Aircraft maintenance hangar', things: ['the torque wrench calibration', 'the landing gear check', 'parts requisitions', 'the paint bay', 'borescope inspection', 'the tow tug', 'logbook entries', 'the hydraulic rig', 'tire changes', 'the avionics bench'], roles: ['the lead mechanic', 'the inspectors', 'the stores clerk', 'the apprentices', 'the shift lead'] },
  { name: 'Claims adjusting office', things: ['roof damage files', 'the site visit queue', 'photo reports', 'the subrogation list', 'contractor estimates', 'the reserve review', 'water damage claims', 'the appraisal panel', 'the adjuster calendar', 'closing letters'], roles: ['the field adjusters', 'the desk examiners', 'the claims manager', 'the clerks', 'the estimators'] },
  { name: 'Apartment leasing office', things: ['the vacancy list', 'unit turnovers', 'the pool permit', 'the lease renewals', 'the package room', 'the move-in checklist', 'the elevator inspection', 'the parking lottery', 'the lobby refresh', 'the tenant newsletter'], roles: ['the leasing agents', 'the maintenance super', 'the property manager', 'the porter', 'the concierge'] },
  { name: 'Orchard and irrigation', things: ['the drip lines', 'the pruning crew', 'bin deliveries', 'the frost fans', 'the grafting stock', 'the pollination hives', 'the packing shed', 'row spacing', 'the tractor service', 'the cider press'], roles: ['the foreman', 'the pickers', 'the mechanic', 'the beekeeper', 'the shed crew'] },
  { name: 'Natural history museum', things: ['the fossil hall', 'the loan agreement', 'the gallery lighting', 'the school tours', 'the specimen drawers', 'the new placards', 'the diorama restoration', 'the gift shop', 'the audio guide', 'the members preview'], roles: ['the curators', 'the docents', 'the registrar', 'the conservator', 'the education team'] },
  { name: 'Customs brokerage', things: ['the bonded warehouse', 'tariff codes', 'the container manifest', 'the inspection hold', 'the duty drawback', 'the vessel arrival', 'the rail ramp', 'the freight forwarder', 'the packing lists', 'the demurrage notice'], roles: ['the brokers', 'the dockside agent', 'the filing clerks', 'the trucker liaison', 'the manager'] },
  { name: 'Dental practice', things: ['the sterilizer cycle', 'the hygiene schedule', 'crown orders', 'the x-ray sensor', 'the recall list', 'the waiting room', 'the lab cases', 'the suction line', 'whitening trays', 'the chair upholstery'], roles: ['the hygienists', 'the assistants', 'the office manager', 'the dentist', 'the lab tech'] },
  { name: 'Community theater', things: ['the set build', 'the lighting plot', 'the costume fittings', 'the prompt book', 'the ticket table', 'the pit orchestra', 'the fly rail', 'the dress rehearsal', 'the program ads', 'the understudy list'], roles: ['the director', 'the stage manager', 'the costumer', 'the carpenters', 'the lead'] },
  { name: 'Grants office at a nonprofit', things: ['the logic model', 'the site visit', 'the interim report', 'the budget narrative', 'the letter of intent', 'the board packet', 'the outcome survey', 'the match requirement', 'the renewal deadline', 'the foundation officer'], roles: ['the program director', 'the grant writer', 'the evaluator', 'the board chair', 'the case workers'] },
  { name: 'Warehouse floor', things: ['the pallet racking', 'the forklift cert', 'the dock doors', 'cycle counts', 'the pick faces', 'the shrink wrap', 'the aisle markings', 'the returns cage', 'the label printer', 'the night shift handoff'], roles: ['the leads', 'the pickers', 'the receiver', 'the safety officer', 'the shift manager'] },
  { name: 'Local newspaper desk', things: ['the front page', 'the council story', 'the photo budget', 'the obituary page', 'the correction log', 'the letters column', 'the weekend insert', 'the style guide', 'the print deadline', 'the school board beat'], roles: ['the editor', 'the reporters', 'the copy desk', 'the photographer', 'the layout artist'] },
  { name: 'Heating and cooling contractor', things: ['the furnace install', 'duct sealing', 'the service van stock', 'the refrigerant log', 'the thermostat swap', 'the permit pull', 'the rooftop unit', 'the maintenance contracts', 'the crawlspace job', 'the warranty paperwork'], roles: ['the installers', 'the dispatcher', 'the estimator', 'the apprentice', 'the owner'] },
  { name: 'Hospital pharmacy', things: ['the formulary change', 'the compounding hood', 'the stock par levels', 'the recall notice', 'the cart exchange', 'the narcotics count', 'the label audit', 'the infusion pumps', 'the shortage list', 'the refrigerator log'], roles: ['the pharmacists', 'the technicians', 'the nurse liaison', 'the buyer', 'the supervisor'] },
  { name: 'Boatyard', things: ['the haul-out schedule', 'the hull blasting', 'the travel lift', 'the shrink wrap crew', 'the winter storage', 'the rudder bearing', 'the paint locker', 'the fuel dock', 'the slip waitlist', 'the crane inspection'], roles: ['the yard foreman', 'the riggers', 'the painters', 'the dock master', 'the office'] },
  { name: 'Elementary school PTA', things: ['the book fair', 'the carnival booths', 'the playground fund', 'the picture day', 'the teacher gifts', 'the lost and found', 'the field day', 'the spirit shirts', 'the classroom volunteers', 'the bake raffle'], roles: ['the president', 'the room parents', 'the principal', 'the secretary', 'the volunteers'] },
  { name: 'Bridge inspection program', things: ['the bearing pads', 'the deck core samples', 'the scour survey', 'the load rating', 'the expansion joints', 'the lane closure plan', 'the rust mapping', 'the drone survey', 'the pier footing', 'the inspection report'], roles: ['the engineers', 'the field team', 'the traffic control crew', 'the project manager', 'the reviewer'] },
  { name: 'Wedding venue', things: ['the tasting menu', 'the floor plan', 'the chair rental', 'the rain tent', 'the sound check', 'the florist delivery', 'the shuttle loop', 'the bridal suite', 'the vendor meals', 'the cake table'], roles: ['the coordinator', 'the caterer', 'the grounds crew', 'the DJ', 'the front of house'] },
  { name: 'Recycling plant', things: ['the sorting belt', 'the baler', 'the glass crusher', 'the contamination audit', 'the bale shipments', 'the magnet separator', 'the weigh scale', 'the optical sorter', 'the dust collector', 'the pickup routes'], roles: ['the line workers', 'the maintenance lead', 'the scale house', 'the plant manager', 'the drivers'] },
  { name: 'Piano restoration shop', things: ['the soundboard crack', 'the action regulation', 'the new hammers', 'the pin block', 'the string scale', 'the veneer patch', 'the tuning appointments', 'the case refinishing', 'the pedal lyre', 'the humidity control'], roles: ['the technician', 'the finisher', 'the owner', 'the apprentice', 'the customer'] },
  { name: 'Court clerk office', things: ['the docket', 'the filing counter', 'the jury summons', 'the exhibit room', 'the records scanning', 'the interpreter list', 'the fee waiver forms', 'the courtroom schedule', 'the sealed files', 'the bailiff roster'], roles: ['the clerks', 'the deputy', 'the supervisor', 'the records team', 'the bailiffs'] },
]
const SMALL = ['Sounds good.', 'Okay, great.', 'Can everyone hear me?', 'Sorry, I was on mute.', 'Hang on, my connection dropped for a second.', 'Right, thanks.', 'Yeah, that works for me.', 'Let me share my screen. Can you see it?', 'Good morning, everyone.', 'No worries.', 'Anyway, back to it.', 'Sorry, go ahead.', 'Is it just me or is it freezing in here?', 'My kid has a cold, so I might drop off early.', 'Thanks, that helps.']
const TEMPLATES = [
  (d, r) => `We still have not settled ${d} and ${r[0]} keeps asking about it.`,
  (d, r) => `Can ${r[0]} take ${d} this week? ${r[1]} is already stretched.`,
  (d, r) => `The problem with ${d} is that it slipped twice already, and ${r[0]} flagged it again on Tuesday.`,
  (d, r) => `I would move ${d} ahead of ${r[2]}, since ${r[1]} cannot start until it is done.`,
  (d, r) => `Last time ${d} took about ${3 + Math.floor(r[3] * 9)} days, so let's plan for ${5 + Math.floor(r[3] * 9)} this time.`,
  (d, r) => `${r[0]} walked through ${d} yesterday and found two things we missed.`,
  (d, r) => `Who owns ${d} now? I thought ${r[1]} did, but the notes say ${r[0]}.`,
  (d, r) => `I would rather not touch ${d} until ${r[2]} is finished.`,
  (d, r) => `For ${d}, we agreed on ${2 + Math.floor(r[3] * 6)} changes, and ${r[1]} will write them up.`,
  (d, r) => `There was a complaint about ${d} from ${r[0]}, and honestly they have a point.`,
  (d, r) => `So the plan for ${d} is: ${r[0]} starts Monday, ${r[1]} reviews Thursday, and we check in after.`,
  (d, r) => `I looked at ${d} again and I think we are overthinking it.`,
]
const NAMES = ['Alma', 'Bruno', 'Celia', 'Dmitri', 'Esme', 'Farid', 'Greta', 'Hakim', 'Ingrid', 'Joaquin', 'Kalani', 'Lucia', 'Mateo', 'Noor', 'Oskar', 'Petra', 'Quentin', 'Rosa', 'Stefan', 'Talia']

/** A meeting from a seed: transcript turns of a few hundred words, a title and a one-line summary. */
export function distractorMeeting(index) {
  const rnd = mulberry32(1000 + index)
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
  const dom = DOMAINS[index % DOMAINS.length]
  const speakers = [pick(NAMES), pick(NAMES), pick(NAMES)].filter((n, i, a) => a.indexOf(n) === i)
  const words = 180 + Math.floor(rnd() * 520)
  const transcript = []
  let n = 0
  while (n < words) {
    const text = rnd() < 0.22 ? pick(SMALL) : (() => { const parts = [TEMPLATES[Math.floor(rnd() * TEMPLATES.length)](pick(dom.things), [pick(dom.roles), pick(dom.roles), pick(dom.things), rnd()])]; if (rnd() < 0.5) parts.push(pick(SMALL)); return parts.join(' ') })()
    transcript.push({ speaker: pick(speakers), text })
    n += text.split(/\s+/).length
  }
  const focus = [pick(dom.things), pick(dom.things)]
  return { id: `d${String(index).padStart(5, '0')}`, title: `${dom.name} ${pick(['weekly', 'sync', 'planning', 'check-in', 'review'])}`, startMs: 0, transcript, notes: '', summary: `Discussed ${focus[0]} and ${focus[1]}.` }
}
