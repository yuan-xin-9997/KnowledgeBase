import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not(:disabled):not([tabindex='-1'])",
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.closest("[inert]") &&
      element.getClientRects().length > 0 &&
      radioIsTabbable(element, container),
  );
}

// Browsers expose only the checked radio (or the first one when none is checked) per
// named group in the Tab order. Reflecting that here keeps the wrap-around targets
// aligned with native Tab, especially when the group is followed by a disabled button.
function radioIsTabbable(element: HTMLElement, container: HTMLElement): boolean {
  if (!(element instanceof HTMLInputElement) || element.type !== "radio" || !element.name) return true;
  const group = Array.from(
    container.querySelectorAll<HTMLInputElement>(
      "input[type='radio']:not(:disabled):not([tabindex='-1'])",
    ),
  ).filter((radio) => radio.name === element.name && radio.form === element.form);
  const checked = group.find((radio) => radio.checked);
  return checked ? checked === element : group[0] === element;
}

/**
 * Keyboard and focus behavior for modal drawers/panels.
 * The background should be made `inert` by the caller; returnFocus points at the control that opened the dialog.
 */
export function useDialogFocus(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  options: {
    initialFocus?: RefObject<HTMLElement | null>;
    returnFocus?: RefObject<HTMLElement | null>;
    focusKey?: string;
    /** The topmost dialog owns Escape/Tab; stacked dialogs below it leave keys untouched. */
    enabled?: boolean;
  } = {},
) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const initialRef = useRef(options.initialFocus);
  initialRef.current = options.initialFocus;
  const returnRef = useRef(options.returnFocus);
  returnRef.current = options.returnFocus;
  const focusKey = options.focusKey ?? "";
  const enabledRef = useRef(options.enabled ?? true);
  enabledRef.current = options.enabled ?? true;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialRef.current?.current ?? focusableIn(container)[0] ?? container;
    target.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (!enabledRef.current) return;
      if (event.key === "Escape") {
        const origin = event.target instanceof Element ? event.target : null;
        if (origin?.closest("[data-escape-local]")) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableIn(container);
      if (!focusable.length) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && container.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const preferred = returnRef.current?.current;
      const returnTarget = preferred?.isConnected
        ? preferred
        : previouslyFocused?.isConnected
          ? previouslyFocused
          : null;
      returnTarget?.focus({ preventScroll: true });
    };
  }, [open, focusKey, containerRef]);
}
