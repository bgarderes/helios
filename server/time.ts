/**
 * Some feeds store Pacific clock time as if it were UTC. Given such a value
 * (ms), returns the real instant, daylight saving included.
 */
const ptParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

/** Pacific offset from UTC at an instant, in ms (negative). */
export function pacificOffsetMs(instant: number): number {
  const p = Object.fromEntries(ptParts.formatToParts(instant).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}

export function pacificWallToInstant(wallAsUtc: number): number {
  const guess = wallAsUtc - pacificOffsetMs(wallAsUtc);
  return wallAsUtc - pacificOffsetMs(guess);
}
