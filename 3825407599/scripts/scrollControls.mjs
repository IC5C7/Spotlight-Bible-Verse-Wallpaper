/**
 * Adds viewport-fixed up/down controls to visible vertical scroll regions.
 * Controls are rendered in one top-level overlay and are scoped to the
 * currently topmost modal so that background windows never leak controls
 * above a foreground dialog.
 */
const CONTROL_LAYER_ID = "spotlightScrollControlLayer";
const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll", "overlay"]);
const BUTTON_SIZE = 28;
const EDGE_GAP = 6;
const CLICK_STEP = 84;
const HOLD_START_DELAY = 260;
const CONTROL_GAP = 5;

const MODAL_SELECTOR = [
  ".bible-modal:not(.hidden)",
  ".font-preview-modal:not([hidden])",
  ".offline-bible-confirm-overlay:not([hidden])",
  '[role="dialog"][aria-modal="true"]:not([hidden])',
  '[role="alertdialog"][aria-modal="true"]:not([hidden])',
  "dialog[open]",
].join(",");

let controlLayer = null;
let refreshQueued = false;
let resizeObserver = null;
let mutationObserver = null;
const controlsByTarget = new Map();
const activeHolds = new Set();

function getScrollingElement() {
  return document.scrollingElement || document.documentElement;
}

function isHiddenByAncestor(element) {
  for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
    if (node.hidden || node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") {
      return true;
    }
    if (node.classList?.contains("hidden")) return true;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return true;
    }
  }
  return false;
}

function isVisibleModalRoot(element) {
  if (!element?.isConnected || isHiddenByAncestor(element)) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function getTopmostModalRoot() {
  const roots = [...document.querySelectorAll(MODAL_SELECTOR)].filter(isVisibleModalRoot);
  if (!roots.length) return null;

  // The app uses explicit z-index values for its modal layers. Document order
  // is the tie-breaker for dialogs sharing the same stacking level.
  let topmost = roots[0];
  let topmostZ = Number.parseInt(getComputedStyle(topmost).zIndex, 10);
  if (!Number.isFinite(topmostZ)) topmostZ = 0;

  for (let index = 1; index < roots.length; index += 1) {
    const candidate = roots[index];
    let candidateZ = Number.parseInt(getComputedStyle(candidate).zIndex, 10);
    if (!Number.isFinite(candidateZ)) candidateZ = 0;
    if (candidateZ >= topmostZ) {
      topmost = candidate;
      topmostZ = candidateZ;
    }
  }
  return topmost;
}

function isScrollableElement(element) {
  if (!(element instanceof Element)) return false;
  if (element.id === CONTROL_LAYER_ID || element.closest(`#${CONTROL_LAYER_ID}`)) return false;
  if (isHiddenByAncestor(element)) return false;

  const scrollingElement = getScrollingElement();
  const isDocumentScroller = element === scrollingElement;
  const style = getComputedStyle(element);
  let hasVerticalOverflow = SCROLLABLE_OVERFLOW.has(style.overflowY);

  // This project intentionally locks page-level scrolling. Do not manufacture
  // a page scrollbar control when body/html overflow is hidden or clipped.
  if (isDocumentScroller) {
    const bodyOverflow = document.body ? getComputedStyle(document.body).overflowY : "visible";
    hasVerticalOverflow =
      hasVerticalOverflow ||
      (!SCROLLABLE_OVERFLOW.has(style.overflowY) &&
        !["hidden", "clip"].includes(style.overflowY) &&
        !["hidden", "clip"].includes(bodyOverflow));
  }

  return (
    hasVerticalOverflow &&
    element.scrollHeight > element.clientHeight + 2 &&
    element.clientHeight > 0
  );
}

function ensureControlLayer() {
  if (controlLayer?.isConnected) return controlLayer;
  const existing = document.getElementById(CONTROL_LAYER_ID);
  if (existing) {
    controlLayer = existing;
    return controlLayer;
  }

  controlLayer = document.createElement("div");
  controlLayer.id = CONTROL_LAYER_ID;
  controlLayer.className = "spotlight-scroll-control-layer";
  controlLayer.setAttribute("aria-label", "스크롤 이동 버튼");
  controlLayer.setAttribute("aria-live", "off");
  document.body.appendChild(controlLayer);
  return controlLayer;
}

function updateButtonState(target, upButton, downButton) {
  const top = target.scrollTop <= 1;
  const bottom = target.scrollTop + target.clientHeight >= target.scrollHeight - 1;
  upButton.disabled = top;
  downButton.disabled = bottom;
  upButton.setAttribute("aria-disabled", String(top));
  downButton.setAttribute("aria-disabled", String(bottom));
}

function stopHold(hold) {
  if (!hold || !hold.active) return;
  hold.active = false;
  if (hold.rafId) cancelAnimationFrame(hold.rafId);
  activeHolds.delete(hold);
}

function stopAllHolds() {
  for (const hold of [...activeHolds]) stopHold(hold);
}

function scrollByAmount(target, direction, amount) {
  if (!target?.isConnected) return false;
  const previous = target.scrollTop;
  target.scrollTop = previous + direction * amount;
  return Math.abs(target.scrollTop - previous) > 0.1;
}

function beginHold(event, target, direction, button) {
  if (event.button !== undefined && event.button !== 0) return;
  if (button.disabled) return;

  event.preventDefault();
  event.stopPropagation();
  try {
    button.setPointerCapture?.(event.pointerId);
  } catch {
    // Pointer capture is optional; window-level release listeners are retained.
  }

  scrollByAmount(target, direction, CLICK_STEP);
  const controls = controlsByTarget.get(target);
  if (controls) updateButtonState(target, controls.upButton, controls.downButton);

  const now = performance.now();
  const hold = {
    active: true,
    target,
    direction,
    startedAt: now,
    lastFrameAt: now,
    rafId: 0,
  };
  activeHolds.add(hold);

  const tick = (time) => {
    if (!hold.active || !target.isConnected) {
      stopHold(hold);
      return;
    }

    const heldFor = time - hold.startedAt;
    if (heldFor < HOLD_START_DELAY) {
      hold.rafId = requestAnimationFrame(tick);
      return;
    }

    const elapsed = Math.max(0, time - hold.lastFrameAt);
    hold.lastFrameAt = time;
    // Smooth acceleration, capped near 800 px/second.
    const pixelsPerFrame = Math.min(14, 5 + (heldFor - HOLD_START_DELAY) * 0.012);
    const moved = scrollByAmount(
      target,
      direction,
      pixelsPerFrame * Math.min(2, elapsed / 16.67 || 1),
    );
    if (!moved) {
      stopHold(hold);
      return;
    }
    hold.rafId = requestAnimationFrame(tick);
  };

  hold.rafId = requestAnimationFrame(tick);
}

function createButton(target, direction) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `spotlight-scroll-arrow spotlight-scroll-arrow-${direction}`;
  button.dataset.direction = direction;
  button.dataset.scrollTarget = target.id || target.className?.toString?.().split(" ")[0] || "scroll-region";
  button.textContent = direction === "up" ? "▲" : "▼";
  button.setAttribute("aria-label", direction === "up" ? "위로 스크롤" : "아래로 스크롤");
  button.title = direction === "up"
    ? "위로 스크롤 (길게 누르면 계속 이동)"
    : "아래로 스크롤 (길게 누르면 계속 이동)";

  button.addEventListener("pointerdown", (event) => {
    beginHold(event, target, direction === "up" ? -1 : 1, button);
  });
  button.addEventListener("wheel", (event) => {
    if (button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaMode === 1
      ? event.deltaY * 16
      : event.deltaMode === 2
        ? event.deltaY * target.clientHeight
        : event.deltaY;
    target.scrollTop += delta;
    const controls = controlsByTarget.get(target);
    if (controls) updateButtonState(target, controls.upButton, controls.downButton);
  }, { passive: false });
  button.addEventListener("click", (event) => {
    // Pointer activation has already been handled by pointerdown. detail === 0
    // retains keyboard activation (Enter/Space) for accessible use.
    if (event.detail !== 0 || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    scrollByAmount(target, direction === "up" ? -1 : 1, CLICK_STEP);
    const controls = controlsByTarget.get(target);
    if (controls) updateButtonState(target, controls.upButton, controls.downButton);
  });
  return button;
}

function getControls(target) {
  let controls = controlsByTarget.get(target);
  if (controls) return controls;

  const layer = ensureControlLayer();
  const upButton = createButton(target, "up");
  const downButton = createButton(target, "down");
  layer.append(upButton, downButton);
  controls = { upButton, downButton };
  controlsByTarget.set(target, controls);
  resizeObserver?.observe(target);
  return controls;
}

function intersectVisibleRect(target) {
  const targetRect = target === getScrollingElement()
    ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    : target.getBoundingClientRect();

  const visible = {
    left: Math.max(0, targetRect.left),
    top: Math.max(0, targetRect.top),
    right: Math.min(innerWidth, targetRect.right),
    bottom: Math.min(innerHeight, targetRect.bottom),
  };

  for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const rect = ancestor.getBoundingClientRect();
    if (style.overflowX !== "visible") {
      visible.left = Math.max(visible.left, rect.left);
      visible.right = Math.min(visible.right, rect.right);
    }
    if (style.overflowY !== "visible") {
      visible.top = Math.max(visible.top, rect.top);
      visible.bottom = Math.min(visible.bottom, rect.bottom);
    }
    if (ancestor === document.documentElement) break;
  }
  return visible;
}

function hideControls(controls) {
  controls.upButton.hidden = true;
  controls.downButton.hidden = true;
}

function overlaps(a, b, gap = 3) {
  return !(
    a.right + gap <= b.left ||
    b.right + gap <= a.left ||
    a.bottom + gap <= b.top ||
    b.bottom + gap <= a.top
  );
}

function positionControls(target, controls, occupiedRects) {
  const { upButton, downButton } = controls;
  const visible = intersectVisibleRect(target);
  const width = visible.right - visible.left;
  const height = visible.bottom - visible.top;
  const targetStyle = getComputedStyle(target);

  if (
    !target.isConnected ||
    isHiddenByAncestor(target) ||
    width < BUTTON_SIZE * 2 + CONTROL_GAP + EDGE_GAP * 2 ||
    height < BUTTON_SIZE + EDGE_GAP * 2 ||
    targetStyle.visibility === "hidden" ||
    targetStyle.display === "none"
  ) {
    hideControls(controls);
    return [];
  }

  const compact = height < BUTTON_SIZE * 2 + EDGE_GAP * 2 + 4;
  const pairWidth = compact ? BUTTON_SIZE * 2 + CONTROL_GAP : BUTTON_SIZE;
  const minLeft = visible.left + EDGE_GAP;
  const maxLeft = visible.right - pairWidth - EDGE_GAP;
  const step = BUTTON_SIZE + CONTROL_GAP;
  const upTop = compact
    ? visible.top + (height - BUTTON_SIZE) / 2
    : visible.top + EDGE_GAP;
  const downTop = compact
    ? upTop
    : visible.bottom - BUTTON_SIZE - EDGE_GAP;

  let placement = null;
  for (let left = maxLeft; left >= minLeft - 0.5; left -= step) {
    const upLeft = left;
    const downLeft = compact ? left + BUTTON_SIZE + CONTROL_GAP : left;
    const proposed = [
      { left: upLeft, top: upTop, right: upLeft + BUTTON_SIZE, bottom: upTop + BUTTON_SIZE },
      { left: downLeft, top: downTop, right: downLeft + BUTTON_SIZE, bottom: downTop + BUTTON_SIZE },
    ];
    if (!proposed.some((rect) => occupiedRects.some((occupied) => overlaps(rect, occupied)))) {
      placement = proposed;
      break;
    }
  }

  if (!placement) {
    hideControls(controls);
    return [];
  }

  for (const button of [upButton, downButton]) {
    button.style.left = `${placement[button === upButton ? 0 : 1].left}px`;
    button.style.top = `${placement[button === upButton ? 0 : 1].top}px`;
    button.hidden = false;
  }
  updateButtonState(target, upButton, downButton);
  return placement;
}

function scheduleRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    refreshTargets();
  });
}

function refreshTargets() {
  if (!document.body) return;
  ensureControlLayer();

  const candidates = new Set(document.body.querySelectorAll("*"));
  const documentScroller = getScrollingElement();
  if (documentScroller) candidates.add(documentScroller);

  const allTargets = new Set([...candidates].filter(isScrollableElement));
  const topmostModal = getTopmostModalRoot();
  const visibleTargets = new Set(
    [...allTargets].filter((target) => !topmostModal || topmostModal.contains(target)),
  );

  // A modal opening while the pointer is held must not keep scrolling the
  // now-covered background region.
  for (const hold of [...activeHolds]) {
    if (!visibleTargets.has(hold.target)) stopHold(hold);
  }

  for (const [target, controls] of controlsByTarget) {
    if (!target.isConnected || !allTargets.has(target)) {
      hideControls(controls);
      controls.upButton.remove();
      controls.downButton.remove();
      controlsByTarget.delete(target);
      resizeObserver?.unobserve(target);
    } else if (!visibleTargets.has(target)) {
      hideControls(controls);
    }
  }

  // Place smaller (more specific/nested) scroll regions first. When two
  // scroll areas overlap, the outer area's arrows shift left instead of
  // stacking directly on top of each other.
  const orderedTargets = [...visibleTargets].sort((a, b) => {
    const areaA = a.clientWidth * a.clientHeight;
    const areaB = b.clientWidth * b.clientHeight;
    return areaA - areaB;
  });
  const occupiedRects = [];
  for (const target of orderedTargets) {
    const controls = getControls(target);
    occupiedRects.push(...positionControls(target, controls, occupiedRects));
  }
}

function initializeScrollControls() {
  if (!document.body) return;
  ensureControlLayer();

  if ("ResizeObserver" in window) resizeObserver = new ResizeObserver(scheduleRefresh);

  mutationObserver = new MutationObserver((records) => {
    const meaningfulChange = records.some((record) => {
      const target = record.target;
      return !controlLayer?.contains(target) && target !== controlLayer;
    });
    if (meaningfulChange) scheduleRefresh();
  });
  mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "aria-hidden", "aria-modal", "open", "inert"],
  });

  document.addEventListener("scroll", scheduleRefresh, true);
  window.addEventListener("resize", scheduleRefresh, { passive: true });
  window.addEventListener("orientationchange", scheduleRefresh, { passive: true });
  window.addEventListener("pointerup", stopAllHolds, true);
  window.addEventListener("pointercancel", stopAllHolds, true);
  window.addEventListener("blur", stopAllHolds);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopAllHolds();
  });

  refreshTargets();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeScrollControls, { once: true });
} else {
  initializeScrollControls();
}
