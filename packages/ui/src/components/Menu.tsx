import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "./Button.js";
import { Icon, type IconName } from "./Icon.js";

export interface MenuItem {
  id: string;
  label: ReactNode;
  onSelect: () => void;
  icon?: IconName;
  disabled?: boolean;
  tone?: "default" | "danger";
  /** Makes the item a checkbox (menuitemcheckbox). Pair with `closeOnSelect={false}` on the Menu for multi-select. */
  checked?: boolean;
}

export interface MenuProps {
  /** Trigger text, or its accessible name when iconOnly. */
  label: string;
  items: MenuItem[];
  /** Trigger shows a "more" icon and no text. */
  iconOnly?: boolean;
  align?: "start" | "end";
  variant?: "secondary" | "ghost";
  size?: "sm" | "md";
  /** Set false to keep the menu open while toggling items. Default true. */
  closeOnSelect?: boolean;
}

/** Button plus popover list (WAI-ARIA menu button). Arrow keys, Home/End, Esc, Tab closes; focus returns to the trigger. */
export function Menu({ label, items, iconOnly = false, align = "start", variant = "secondary", size = "md", closeOnSelect = true }: MenuProps) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties>({});
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pending = useRef<"first" | "last">("first");

  const enabled = () => Array.from(list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])') ?? []);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const t = trigger.current?.getBoundingClientRect();
    const h = list.current?.offsetHeight ?? 0;
    if (t) {
      const above = t.bottom + h + 8 > window.innerHeight && t.top > h + 8;
      setPos({
        ...(above ? { bottom: window.innerHeight - t.top + 4 } : { top: t.bottom + 4 }),
        ...(align === "end" ? { right: window.innerWidth - t.right } : { left: t.left }),
      });
    }
    const els = enabled();
    (pending.current === "last" ? els[els.length - 1] : els[0])?.focus();
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      const n = e.target as Node;
      if (!list.current?.contains(n) && !trigger.current?.contains(n)) setOpen(false);
    };
    const dismiss = () => setOpen(false);
    document.addEventListener("pointerdown", away);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      pending.current = e.key === "ArrowUp" ? "last" : "first";
      setOpen(true);
    }
  };

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const els = enabled();
    const at = els.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      els[(i + els.length) % els.length]?.focus();
    };
    switch (e.key) {
      case "ArrowDown":
        return go(at + 1);
      case "ArrowUp":
        return go(at < 0 ? els.length - 1 : at - 1);
      case "Home":
        return go(0);
      case "End":
        return go(els.length - 1);
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        return close(true);
      case "Tab":
        return close(false);
    }
  };

  return (
    <span className="mye-menu">
      <Button
        ref={trigger}
        variant={variant}
        size={size}
        iconOnly={iconOnly}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${uid}-menu` : undefined}
        aria-label={iconOnly ? label : undefined}
        onClick={() => {
          pending.current = "first";
          setOpen((o) => !o);
        }}
        onKeyDown={onTriggerKey}
      >
        {iconOnly ? <Icon name="more" /> : <span className="mye-menu-label">{label}</span>}
        {iconOnly ? null : <Icon name="chevron-down" size={14} />}
      </Button>
      {open ? (
        <div ref={list} id={`${uid}-menu`} role="menu" aria-label={label} className="mye-menu-list" style={pos} onKeyDown={onListKey}>
          {items.map((it) => (
            <button
              key={it.id}
              type="button"
              role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={it.checked}
              tabIndex={-1}
              className="mye-menu-item"
              data-tone={it.tone === "danger" ? "danger" : undefined}
              aria-disabled={it.disabled || undefined}
              onClick={() => {
                if (it.disabled) return;
                if (closeOnSelect) close(true);
                it.onSelect();
              }}
            >
              {it.checked === undefined ? null : <span className="mye-menu-check" aria-hidden="true">{it.checked ? <Icon name="check" size={14} /> : null}</span>}
              {it.icon ? <Icon name={it.icon} /> : null}
              {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}
