const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const ease = 'cubic-bezier(.2,.7,.25,1)';

// Keep the previous, already rendered scene for just the departure. It never
// receives events or owns IDs, and a second navigation replaces it immediately.
export function depart(layout: HTMLElement, pane: HTMLElement, direction: number): void {
  layout.querySelector('.st-departure')?.remove();
  layout.querySelector('.st-wash')?.remove();
  const chapter = pane.querySelector<HTMLElement>('.st-chapter');
  if (!chapter || reduced.matches) return;

  const layer = document.createElement('div');
  layer.className = 'st-main st-departure';
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('inert', '');
  const theme = getComputedStyle(layout);
  layer.style.setProperty('--st-accent', theme.getPropertyValue('--st-accent'));
  layer.style.setProperty('--st-secondary', theme.getPropertyValue('--st-secondary'));
  const wash = document.createElement('div');
  wash.className = 'st-wash';
  wash.style.background = theme.background;
  layout.append(wash);
  const fade = wash.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 350, easing: ease, fill: 'forwards' });
  fade.onfinish = fade.oncancel = () => wash.remove();

  const scroll = pane.scrollTop;
  // Moving a node between parents restarts its CSS animations in WebView.
  // Finish the entrance before it leaves so a settled page never flashes.
  const painted = getComputedStyle(chapter);
  chapter.style.opacity = painted.opacity;
  chapter.style.transform = painted.transform;
  chapter.classList.add('st-leaving');
  chapter.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
  layer.append(chapter);
  layout.append(layer);
  layer.scrollTop = scroll;
  const exit = layer.animate([
    { opacity: 1, transform: 'translateX(0)' },
    { opacity: 0, transform: `translateX(${direction * -7}%)` },
  ], { duration: 145, easing: 'ease-out', fill: 'forwards' });
  exit.onfinish = exit.oncancel = () => layer.remove();
}

// Keep live controls mounted. Scrubbing only changes the contents of their
// readout. A short, shallow fade keeps even rapidly changing values legible.
export function refreshDetail(detail: HTMLElement): void {
  if (reduced.matches || !detail.childElementCount) return;
  detail.getAnimations().forEach(animation => animation.cancel());
  detail.animate([{ opacity: .76, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
    { duration: 165, easing: ease });
}

// Height and scroll must share a clock. Native smooth scroll clamps its
// destination to the *old* scroll range when a new result is still unfolding.
// Measure only at the gesture boundary and yield if the reader takes over.
const frames = new WeakMap<HTMLElement, number>();
function resize(pane: HTMLElement, box: HTMLElement, start: number, end: number,
  travel: number, duration: number, details?: HTMLDetailsElement, full = 1): void {
  cancelAnimationFrame(frames.get(box) ?? 0);
  const begin = performance.now();
  const origin = pane.scrollTop;
  let expected = origin;
  let follow = travel !== 0;
  function frame(time: number): void {
    if (!pane.contains(box)) return;
    const t = reduced.matches || !duration ? 1 : Math.min(1, Math.max(0, (time - begin) / duration));
    const progress = 1 - (1 - t) ** 3;
    const height = start + (end - start) * progress;
    if (follow && Math.abs(pane.scrollTop - expected) > 1) follow = false;
    if (t === 1) {
      if (details) details.open = end > 0;
      box.style.height = box.style.opacity = box.style.overflow = '';
      frames.delete(box);
    } else {
      box.style.height = height + 'px';
      box.style.overflow = 'hidden';
      if (details) box.style.opacity = String(height / full);
      frames.set(box, requestAnimationFrame(frame));
    }
    if (follow) {
      pane.scrollTop = origin + progress * travel;
      // Early frames can still fit the entire pane. Track the actual,
      // clamped position so this isn't mistaken for a reader's scroll.
      expected = pane.scrollTop;
    }
  }
  frame(begin);
}

// New facts appear at their real values. Keep the chosen control visible
// where possible, including the lower row of capsules on short screens.
export function reveal(pane: HTMLElement, host: HTMLElement, html: string): void {
  const start = host.getBoundingClientRect().height;
  // Preserve the current scroll range while measuring a shorter result.
  host.style.height = start + 'px';
  host.innerHTML = html;
  const end = host.firstElementChild!.getBoundingClientRect().height;
  const top = host.getBoundingClientRect().top;
  const bounds = pane.getBoundingClientRect();
  const travel = top < bounds.top ? top - bounds.top - 12
    : Math.max(0, top + Math.min(end, 240) + 12 - bounds.bottom);
  resize(pane, host, start, end, travel, 310);
}

// Keep native summary semantics, including keyboard activation. Close details
// only after the last frame, so another activation can reverse it in flight.
export function toggleReceipt(pane: HTMLElement, summary: HTMLElement): void {
  const details = summary.closest('details')!;
  const fold = details.querySelector<HTMLElement>('.st-fold')!;
  const opening = summary.getAttribute('aria-expanded') !== 'true';
  const start = details.open ? fold.getBoundingClientRect().height : 0;
  summary.setAttribute('aria-expanded', String(opening));
  details.open = true;
  const full = fold.firstElementChild!.getBoundingClientRect().height;
  const end = opening ? full : 0;
  const duration = (opening ? 300 : 235) * Math.sqrt(Math.abs(end - start) / Math.max(1, full));
  const bounds = pane.getBoundingClientRect();
  const top = fold.getBoundingClientRect().top;
  const travel = Math.max(0, top + Math.min(full, bounds.height - 80) + 12 - bounds.bottom);
  resize(pane, fold, start, end, opening ? travel : 0, duration, details, full);
}
