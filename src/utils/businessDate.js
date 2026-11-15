// Reporting calendar for the Las Vegas stores. Never use the viewer's timezone.
export const BUSINESS_TIME_ZONE = 'America/Los_Angeles'
const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
function parts(value) {
  return Object.fromEntries(partsFormatter.formatToParts(new Date(value))
    .filter(p => p.type !== 'literal').map(p => [p.type, p.value]))
}
export function businessDateKey(value = new Date()) {
  const p = parts(value)
  return `${p.year}-${p.month}-${p.day}`
}
export function businessHour(value) { return Number(parts(value).hour) }
export function shiftDateKey(key, days) {
  const date = new Date(`${key}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
export function businessDayStart(key = businessDateKey()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return new Date(NaN)
  const target = Date.parse(`${key}T00:00:00Z`)
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== key) return new Date(NaN)
  let instant = target
  // Resolve midnight using IANA rules (including daylight saving), not a fixed offset.
  for (let i = 0; i < 4; i++) {
    const p = parts(instant)
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second)
    if (wall === target) return new Date(instant)
    instant += target - wall
  }
  throw new Error('Unable to resolve business midnight')
}
export function businessDayEnd(key = businessDateKey()) {
  if (!Number.isFinite(+businessDayStart(key))) return new Date(NaN)
  return new Date(+businessDayStart(shiftDateKey(key, 1)) - 1)
}
export function businessRange(preset, now = new Date()) {
  const today = businessDateKey(now)
  const last = preset === 'yesterday' ? shiftDateKey(today, -1) : today
  const first = preset === 'week' || preset === '7d' ? shiftDateKey(today, -6)
    : preset === 'month' || preset === 'mtd' ? today.slice(0, 7) + '-01' : last
  return { from: businessDayStart(first), to: businessDayEnd(last) }
}
