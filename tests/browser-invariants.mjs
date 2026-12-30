export function checkGalleryDialog() {
  const gallery = document.querySelector("[data-testid=gallery-page]");
  const dialog = gallery?.querySelector("[data-testid=gallery-detail] [role=dialog]");
  if (!dialog) throw new Error("Open a Gallery detail first");
  const original = gallery.scrollTop;
  const top = dialog.getBoundingClientRect().top;
  try {
    for (const offset of [0, gallery.scrollHeight / 2, gallery.scrollHeight]) {
      gallery.scrollTop = offset;
      const box = dialog.getBoundingClientRect();
      if (Math.abs(box.top - top) > 1 || box.top < -1 || box.bottom > innerHeight + 1 ||
          box.left < -1 || box.right > innerWidth + 1 || dialog.scrollWidth > dialog.clientWidth + 1) {
        throw new Error(`Gallery detail moved or overflowed at ${innerWidth}x${innerHeight} / ${offset}`);
      }
    }
    return { width: innerWidth, height: innerHeight, scroll: gallery.scrollHeight - gallery.clientHeight };
  } finally {
    gallery.scrollTop = original;
  }
}

export function checkPlaceholders() {
  const placeholders = document.querySelectorAll("[data-generation-placeholder-status=loading]");
  if (!placeholders.length) throw new Error("Start a generation before checking placeholders");
  for (const box of placeholders) {
    if (box.querySelector("canvas")) throw new Error("Particle canvas active during generation");
    if (!box.querySelector('[role="status"]')) throw new Error("Missing loading status");
    for (const animation of box.getAnimations({ subtree: true })) {
      if (animation.effect?.getTiming().iterations !== Infinity) continue;
      const el = animation.effect.target;
      if (!el || el.offsetWidth > 16 || el.offsetHeight > 16 || el instanceof SVGElement) {
        throw new Error("Unbounded animation on a large placeholder element");
      }
    }
  }
  return placeholders.length;
}
