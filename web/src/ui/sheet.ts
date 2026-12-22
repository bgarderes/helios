/**
 * Mobile pointer-drag gestures for bottom sheets (`#panel` lower/raise and
 * `#drawer` swipe-to-dismiss). Only active on narrow viewports (`<= 760px`)
 * and never intercepts inner scrolling when `scrollTop > 0`.
 */
const mobileQuery = () => window.innerWidth <= 760;

export function attachSheetSwipe(
  sheet: HTMLElement,
  handle: HTMLElement,
  opts: {
    threshold?: number;
    onSwipeDown: () => void;
    onSwipeUp?: () => void;
  },
): void {
  const threshold = opts.threshold ?? 64;
  let startY = 0;
  let startAt = 0;
  let dy = 0;
  let dragging = false;

  handle.addEventListener('pointerdown', (e) => {
    if (!mobileQuery() || e.button !== 0) return;
    if (sheet.scrollTop > 2) return;
    dragging = true;
    startY = e.clientY;
    startAt = Date.now();
    dy = 0;
    sheet.classList.add('is-dragging');
    handle.setPointerCapture(e.pointerId);
  });

  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dy = e.clientY - startY;
    const clamped = opts.onSwipeUp ? Math.max(-90, Math.min(220, dy)) : Math.max(0, Math.min(260, dy));
    sheet.style.transform = `translateY(${clamped}px)`;
  });

  const finish = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    sheet.classList.remove('is-dragging');
    sheet.style.transform = '';
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    const dt = Math.max(1, Date.now() - startAt);
    const velocity = dy / dt;
    if (dy > threshold || velocity > 0.55) {
      opts.onSwipeDown();
    } else if (opts.onSwipeUp && (dy < -threshold || velocity < -0.55)) {
      opts.onSwipeUp();
    }
  };

  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
}
