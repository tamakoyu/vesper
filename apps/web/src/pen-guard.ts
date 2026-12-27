type PenTouch = Touch & { touchType?: string };

function nativeTouch(target: Element) {
  if (target.closest("input, a[href], .paper-sw button.any, .quiz-confidence label")) return true;
  const scroll = target.closest(".paper-grid, .paper-letters");
  return (
    scroll && (scroll.scrollHeight > scroll.clientHeight || scroll.scrollWidth > scroll.clientWidth)
  );
}

/** 随手写会在点按钮后抢走下一笔。只取消笔的触摸，保留手指选字和缩放。 */
export function guardPen(el: HTMLElement) {
  const controller = new AbortController();
  const options = { capture: true, passive: false, signal: controller.signal };
  const pressed = new Map<number, HTMLButtonElement>();
  let clicked: HTMLButtonElement | null = null;
  let until = 0;

  function guard(event: TouchEvent) {
    const start = event.type === "touchstart";
    if (start) clicked = null;
    for (let i = 0; i < event.changedTouches.length; i++) {
      const touch = event.changedTouches[i] as PenTouch;
      const id = touch.identifier;
      if (start) pressed.delete(id);
      if (touch.touchType !== "stylus") continue;
      const target = touch.target ?? event.target;
      if (!(target instanceof Element) || nativeTouch(target)) continue;
      if (event.cancelable) event.preventDefault();
      if (start && event.defaultPrevented && event.cancelable) {
        const button = target.closest("button");
        if (button && !button.matches(":disabled")) pressed.set(id, button);
      }
      const button = pressed.get(id);
      if (!start && button && !inside(button, touch)) pressed.delete(id);
    }
  }
  // touchend 的 target 仍是起点。
  function inside(button: HTMLButtonElement, touch: Touch) {
    return (
      button.isConnected &&
      el.contains(button) &&
      button.contains(document.elementFromPoint(touch.clientX, touch.clientY))
    );
  }
  function finish(event: TouchEvent) {
    for (const touch of Array.from(event.changedTouches)) {
      const button = pressed.get(touch.identifier);
      pressed.delete(touch.identifier);
      if (
        !button ||
        event.type === "touchcancel" ||
        button.matches(":disabled") ||
        !inside(button, touch)
      )
        continue;
      const { clientX, clientY } = touch;
      button.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX, clientY }),
      );
      clicked = button;
      until = performance.now() + 500;
    }
  }
  // 个别浏览器仍会合成尾随点击。下一次实际按下、键盘激活都放行。
  el.addEventListener(
    "pointerdown",
    (e) => {
      clicked = null;
      if (e.pointerType === "pen" && e.target instanceof Element && !nativeTouch(e.target))
        e.preventDefault();
    },
    options,
  );
  el.addEventListener(
    "click",
    (e) => {
      if (
        clicked &&
        e.detail &&
        performance.now() < until &&
        e.target instanceof Node &&
        clicked.contains(e.target)
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        clicked = null;
      }
    },
    options,
  );
  el.addEventListener("touchstart", guard, options);
  el.addEventListener("touchmove", guard, options);
  el.addEventListener("touchend", finish, options);
  el.addEventListener("touchcancel", finish, options);
  return () => controller.abort();
}
