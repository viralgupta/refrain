/**
 * Brings the device mock in the hero to life: the highlighted lyric line
 * moves down the screen every few seconds, as it would while a song plays.
 *
 * Without this script, or when the visitor prefers reduced motion, the mock
 * is a still frame. The timer also stops while the mock is off screen or the
 * tab is in the background.
 */

/** Matches the progress bar's transition in hero.css. */
const LINE_MS = 3200;
/** Matches the fade of the lyrics window in hero.css. */
const REWIND_FADE_MS = 380;

export function animateDeviceMock(screen: HTMLElement): void {
  const lines = Array.from(screen.querySelectorAll<HTMLElement>("[data-lyrics] > li"));
  if (lines.length < 2) return;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const firstFrame = Math.max(
    0,
    lines.findIndex((line) => line.classList.contains("is-active")),
  );
  let active = firstFrame;
  let onScreen = true;
  let timer: number | undefined;

  const show = (index: number): void => {
    active = index;
    screen.dataset["active"] = String(index);
    lines.forEach((line, position) => line.classList.toggle("is-active", position === index));
  };

  const advance = (): void => {
    if (active + 1 < lines.length) {
      show(active + 1);
      return;
    }
    // End of the song: fade the lyrics out, jump back to the top, fade in.
    screen.toggleAttribute("data-rewinding", true);
    window.setTimeout(() => {
      show(0);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => screen.toggleAttribute("data-rewinding", false));
      });
    }, REWIND_FADE_MS);
  };

  const update = (): void => {
    const shouldPlay = !reducedMotion.matches && onScreen && document.visibilityState === "visible";
    if (shouldPlay && timer === undefined) {
      screen.toggleAttribute("data-playing", true);
      timer = window.setInterval(advance, LINE_MS);
    } else if (!shouldPlay && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
    if (reducedMotion.matches) {
      // Back to the still frame the page shipped with.
      screen.toggleAttribute("data-playing", false);
      screen.toggleAttribute("data-rewinding", false);
      show(firstFrame);
    }
  };

  reducedMotion.addEventListener("change", update);
  document.addEventListener("visibilitychange", update);
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      onScreen = entries.some((entry) => entry.isIntersecting);
      update();
    }).observe(screen);
  }
  update();
}
