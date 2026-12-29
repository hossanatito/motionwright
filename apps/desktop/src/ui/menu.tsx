import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

export interface MenuItem {
  label: string;
  /** The keys that do the same. */
  keys?: string;
  isOff?: boolean;
  run(): void;
}

/** A button that opens a list of things to do. */
export function MenuButton({
  label,
  className,
  children,
  items,
}: {
  label: string;
  className: string;
  children: ReactNode;
  items: MenuItem[];
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const close = (hasFocus = true) => {
    setIsOpen(false);
    if (hasFocus) button.current?.focus();
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={label}
        onClick={() => setIsOpen(!isOpen)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          event.stopPropagation();
          setIsOpen(true);
        }}
      >
        {children}
      </button>
      {isOpen && button.current && (
        <Menu label={label} items={items} anchor={button.current} onClose={close} />
      )}
    </>
  );
}

function Menu({
  label,
  items,
  anchor,
  onClose,
}: {
  label: string;
  items: MenuItem[];
  anchor: HTMLElement;
  onClose: (hasFocus?: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const [button, own] = [anchor.getBoundingClientRect(), element.getBoundingClientRect()];
    // Below the button, or above it where there is no room.
    const isBelow = button.bottom + own.height + 8 <= innerHeight;
    setPlace({
      left: Math.max(4, Math.min(button.left, innerWidth - own.width - 4)),
      top: isBelow ? button.bottom + 2 : Math.max(4, button.top - own.height - 2),
    });
    element.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true])")?.focus();
  }, [anchor]);
  useEffect(() => {
    const onDown = ({ target }: PointerEvent) => {
      const node = target as Node;
      if (!menu.current?.contains(node) && !anchor.contains(node)) onClose(false);
    };
    addEventListener("pointerdown", onDown, { capture: true });
    return () => removeEventListener("pointerdown", onDown, { capture: true });
  }, [anchor, onClose]);

  const onKeyDown = (event: KeyboardEvent) => {
    // No key that is pressed here is meant for the timeline.
    event.stopPropagation();
    const all = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const goTo = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
    if (goTo !== undefined) {
      event.preventDefault();
      all.at(goTo % all.length)?.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      onClose();
    }
  };
  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className="menu"
      style={place}
      onKeyDown={onKeyDown}
    >
      {items.map(({ label, keys, isOff = false, run }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={isOff}
          onClick={() => {
            if (isOff) return;
            onClose();
            run();
          }}
        >
          {label}
          {keys && <kbd>{keys}</kbd>}
        </button>
      ))}
    </div>,
    document.body,
  );
}
