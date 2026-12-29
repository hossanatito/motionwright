import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

const CAN_HAVE_FOCUS = "button:not(:disabled), input:not(:disabled), select, [tabindex='0']";
const allIn = (element: Element | null | undefined) => [
  ...(element?.querySelectorAll<HTMLElement>(CAN_HAVE_FOCUS) ?? []),
];

/**
 * Keeps the focus near when the thing that has it goes away, such as the row of a file that was
 * removed. It goes to what stands at the same place now. If nothing is left there, it goes back to
 * where it came from, or to the first thing in the middle of the window. Without this, a keyboard
 * would start again at the top.
 */
export function useKeptFocus(container: RefObject<HTMLElement | null>) {
  const last = useRef<{ target: HTMLElement; at: number; from: HTMLElement | undefined }>(
    undefined,
  );
  useEffect(() => {
    const element = container.current;
    const onFocus = ({ target, relatedTarget }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return;
      const isInside = relatedTarget instanceof HTMLElement && !element?.contains(relatedTarget);
      const from = isInside ? relatedTarget : last.current?.from;
      last.current = { target, at: allIn(element).indexOf(target), from };
    };
    element?.addEventListener("focusin", onFocus);
    return () => element?.removeEventListener("focusin", onFocus);
  }, [container]);
  // After each drawing, because that is when things go away.
  useEffect(() => {
    const had = last.current;
    if (!had || had.target.isConnected || document.activeElement !== document.body) return;
    const { at, from } = had;
    last.current = undefined;
    const left = allIn(container.current);
    const next = left[at] ?? left.at(-1) ?? (from?.isConnected ? from : undefined);
    (next ?? allIn(document.querySelector("main"))[0])?.focus();
  });
}

/**
 * While part of the window takes nothing, nothing in it can have the focus. This gives the focus
 * back afterwards, or to the first thing in the middle of the window.
 */
export function useFocusGivenBack(isAway: boolean) {
  const had = useRef<Element>(null);
  useLayoutEffect(() => {
    if (isAway) {
      had.current ??= document.activeElement;
      return;
    }
    const before = had.current;
    had.current = null;
    if (!before) return;
    if (before instanceof HTMLElement && before.isConnected) before.focus();
    if (!isFocused()) allIn(document.querySelector("main"))[0]?.focus();
  }, [isAway]);
}

const isFocused = () => document.activeElement !== null && document.activeElement !== document.body;
