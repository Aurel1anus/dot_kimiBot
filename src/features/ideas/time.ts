export const DAY = 86_400_000, HOUR = 3_600_000, BJT = 8 * HOUR;
export function dayStart(now: number) { return Math.floor((now + BJT) / DAY) * DAY - BJT; }
export function nextMorning(now: number) {
  const today = dayStart(now) + 8 * HOUR;
  return today > now ? today : today + DAY;
}
export const dateLabel = (midnight: number) => new Date(midnight + BJT).toISOString().slice(0, 10);
