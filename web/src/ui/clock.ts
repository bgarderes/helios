const utcFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const pacificFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZoneName: 'short',
});

export function formatUtc(d = new Date()): string {
  return `${utcFmt.format(d)}Z`;
}

/** e.g. "14:03:22 PST" (PDT in summer) */
export function formatPacific(d = new Date()): string {
  return pacificFmt.format(d);
}

/** Calls `tick` now and at the start of every second. */
export function everySecond(tick: (d: Date) => void): void {
  const run = () => {
    const now = new Date();
    tick(now);
    setTimeout(run, 1000 - now.getMilliseconds() + 5);
  };
  run();
}
