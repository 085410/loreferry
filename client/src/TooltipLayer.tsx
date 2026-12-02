import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

type Hint = { target: HTMLElement; text: string };

/** One shared, layout-free tooltip surface, including controls in dialog portals. */
export default function TooltipLayer() {
  const id = useId();
  const [hint, setHint] = useState<Hint | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const current = useRef<Hint | null>(null);

  useEffect(() => {
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    let pending: HTMLElement | null = null;
    let hovered: HTMLElement | null = null;
    let focused: HTMLElement | null = null;
    const cancelHide = () => window.clearTimeout(hideTimer);
    const eligible = (target: HTMLElement) => {
      if (!target.dataset.tooltip?.trim() || !target.isConnected) return false;
      if (target.dataset.tooltipWhen === "overflow") return target.scrollWidth > target.clientWidth || target.scrollHeight > target.clientHeight;
      if (target.dataset.tooltipWhen === "hidden-label") return !target.querySelector(":scope > span")?.getClientRects().length;
      return true;
    };
    const hide = () => {
      window.clearTimeout(showTimer); cancelHide(); pending = null;
      current.current = null; setHint(null); setPosition(null);
    };
    const closeSoon = () => {
      window.clearTimeout(showTimer); pending = null; cancelHide();
      if (focused) {
        if (current.current?.target !== focused) show(focused, 0);
      } else hideTimer = window.setTimeout(hide, 140);
    };
    const show = (target: HTMLElement, delay: number) => {
      cancelHide();
      if (!eligible(target)) { hide(); return; }
      if (current.current?.target === target || pending === target) return;
      hide(); pending = target;
      showTimer = window.setTimeout(() => {
        pending = null;
        if (!eligible(target)) return;
        const next = { target, text: target.dataset.tooltip! };
        current.current = next; setHint(next);
      }, delay);
    };
    const element = (target: EventTarget | null) => target instanceof Element ? target : null;
    const trigger = (target: EventTarget | null) => element(target)?.closest<HTMLElement>("[data-tooltip]") ?? null;
    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = element(event.target);
      if (target && popup.current?.contains(target)) { cancelHide(); return; }
      hovered = trigger(event.target);
      if (hovered) show(hovered, 350);
      else if (target?.closest(".help-hint")) hide();
      else closeSoon();
    };
    const out = (event: PointerEvent) => {
      const next = element(event.relatedTarget);
      if (next && (hovered?.contains(next) || popup.current?.contains(next))) return;
      hovered = null; closeSoon();
    };
    const focus = (event: FocusEvent) => {
      const target = trigger(event.target);
      focused = target?.matches(":focus-visible") ? target : null;
      if (focused) show(focused, 0);
      else if (!hovered && !popup.current?.contains(element(event.target))) hide();
    };
    const blur = (event: FocusEvent) => {
      const next = element(event.relatedTarget);
      if (next && focused?.contains(next)) return;
      focused = null;
      if (!hovered) closeSoon();
    };
    const press = (event: PointerEvent) => {
      if (popup.current?.contains(element(event.target))) return;
      focused = null; hide();
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { focused = null; hide(); } };
    const scroll = (event: Event) => { if (!popup.current?.contains(element(event.target))) hide(); };
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", blur);
    document.addEventListener("keydown", key, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", hide);
    return () => {
      window.clearTimeout(showTimer); cancelHide(); current.current = null;
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", blur);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!hint || !popup.current) return;
    const anchor = hint.target.getBoundingClientRect();
    const box = popup.current.getBoundingClientRect();
    const top = anchor.top >= box.height + 16 ? anchor.top - box.height - 8 : anchor.bottom + 8;
    setPosition({ left: Math.max(8, Math.min(anchor.left + anchor.width / 2 - box.width / 2, window.innerWidth - box.width - 8)),
      top: Math.max(8, Math.min(top, window.innerHeight - box.height - 8)) });
    // Icon labels already describe the control; avoid repeating them to screen readers.
    if (hint.target.getAttribute("aria-label") === hint.text) return;
    const before = hint.target.getAttribute("aria-describedby");
    hint.target.setAttribute("aria-describedby", [before, id].filter(Boolean).join(" "));
    return () => {
      const remaining = hint.target.getAttribute("aria-describedby")?.split(/\s+/).filter(value => value !== id).join(" ");
      if (remaining) hint.target.setAttribute("aria-describedby", remaining);
      else hint.target.removeAttribute("aria-describedby");
    };
  }, [hint, id]);

  return hint ? createPortal(<div id={id} ref={popup} role="tooltip" data-app-tooltip="" className="app-tooltip selectable-text"
    style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}>{hint.text}</div>, document.body) : null;
}
