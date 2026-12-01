import { useEffect, useId, useMemo, useRef, useState } from "react";
import { T } from "../theme";
import type { ConnectorOption } from "../lib/connectorScope";

function titleCase(name: string) {
  return name.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** "Elavon PG", "elavon_pg" and "elavonpg" all find elavon_pg. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Multi-select connector dropdown: a button that opens a searchable list of
 * checkboxes. Keyboard: ↓ on the button opens it; in the list ↑/↓ move,
 * Enter ticks, Esc closes.
 */
export function ConnectorFilter({
  options,
  selected,
  onChange,
  align = "left",
}: {
  options: ConnectorOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  /** Which edge of the button the panel lines up with. */
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // Picked connectors are listed first, as of when the menu opened. Re-sorting
  // on every tick would move the row out from under the pointer.
  const [pinned, setPinned] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const id = useId();
  const chosen = useMemo(() => new Set(selected), [selected]);

  const shown = useMemo(() => {
    const q = squash(query);
    const hits = options.filter((o) => !q || squash(o.name).includes(q));
    return [...hits.filter((o) => pinned.has(o.name)), ...hits.filter((o) => !pinned.has(o.name))];
  }, [options, query, pinned]);
  const firstUnpinned = shown.findIndex((o) => !pinned.has(o.name));
  const unticked = shown.filter((o) => !chosen.has(o.name));

  const openMenu = () => {
    setPinned(new Set(selected));
    setQuery("");
    setActive(0);
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  // A click anywhere outside the control closes it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Keep the keyboard-highlighted row in view.
  useEffect(() => {
    if (open) listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const toggle = (name: string) =>
    onChange(chosen.has(name) ? selected.filter((n) => n !== name) : [...selected, name]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, shown.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (shown[active]) toggle(shown[active].name);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    }
  };

  const n = selected.length;
  const label = n === 0 ? "All connectors" : n === 1 ? titleCase(selected[0]) : `${n} connectors`;
  const on = n > 0;
  // Clicks inside the panel keep focus in the search box, so the arrow keys
  // keep working after the mouse was used.
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div
      ref={rootRef}
      style={{ position: "relative", display: "inline-flex" }}
      onBlur={(e) => {
        // Tabbing out closes it. A blur with no new focus target is a mouse
        // click, which the mousedown handler above already judges.
        const next = e.relatedTarget as Node | null;
        if (next && !rootRef.current?.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            openMenu();
          }
        }}
        title={on ? `Showing only: ${selected.map(titleCase).join(", ")}` : "Show only the connectors you pick"}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 7,
          maxWidth: 230,
          padding: "8px 11px 8px 12px",
          fontSize: 12.5,
          fontWeight: on ? 600 : 500,
          whiteSpace: "nowrap",
          cursor: "pointer",
          color: on ? T.accent : T.textMuted,
          background: on ? T.accentSoft : T.bgElev,
          border: `1px solid ${on ? T.accent : T.border}`,
          borderRadius: on ? "8px 0 0 8px" : 8,
        }}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden style={{ flexShrink: 0 }}>
          <path d="M3 5h18l-7 8.5V19l-4 2v-7.5L3 5z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        </svg>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden
             style={{ flexShrink: 0, transform: open ? "rotate(180deg)" : undefined, transition: "transform 120ms ease" }}>
          <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {on && (
        <button
          type="button"
          aria-label="Clear connector filter"
          title="Show all connectors"
          onClick={() => onChange([])}
          style={{
            display: "inline-flex",
            alignItems: "center",
            padding: "0 9px",
            cursor: "pointer",
            color: T.accent,
            background: T.accentSoft,
            border: `1px solid ${T.accent}`,
            borderLeft: "none",
            borderRadius: "0 8px 8px 0",
          }}
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M5 5l14 14M19 5L5 19" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
          </svg>
        </button>
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Filter by connector"
          style={{
            position: "absolute",
            boxSizing: "border-box",
            top: "calc(100% + 6px)",
            [align]: 0,
            zIndex: 60,
            width: 300,
            maxWidth: "calc(100vw - 32px)",
            padding: 8,
            background: T.bgRightHeader,
            border: `1px solid ${T.borderStrong}`,
            borderRadius: 10,
            boxShadow: T.shadowLg,
          }}
        >
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={shown[active] ? `${id}-opt-${active}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Find a connector…"
            spellCheck={false}
            autoComplete="off"
            style={{
              // Explicit: not every page sets a global border-box, and without
              // it the padded 100%-wide box overflows the panel.
              boxSizing: "border-box",
              width: "100%",
              padding: "8px 10px",
              fontSize: 12.5,
              borderRadius: 6,
              border: `1px solid ${T.border}`,
              background: T.bg,
              color: T.text,
              outline: "none",
            }}
          />
          <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 4px 6px", fontSize: 11, color: T.textSubtle }}>
            <span>{n ? `${n} of ${options.length} selected` : `${options.length} connectors`}</span>
            <span style={{ marginLeft: "auto", display: "inline-flex", gap: 12 }}>
              {/* Only once the list is narrowed: "select all" of everything is
                  the same as no filter, written out as 145 names in the URL. */}
              {query && unticked.length > 0 && (
                <button type="button" onMouseDown={keepFocus} style={linkButton}
                        onClick={() => onChange([...selected, ...unticked.map((o) => o.name)])}>
                  Select {unticked.length} shown
                </button>
              )}
              {n > 0 && (
                <button type="button" onMouseDown={keepFocus} style={linkButton} onClick={() => onChange([])}>
                  Clear
                </button>
              )}
            </span>
          </div>
          <ul
            ref={listRef}
            id={`${id}-list`}
            role="listbox"
            aria-multiselectable="true"
            aria-label="Connectors"
            // Chrome makes a scrolling box a Tab stop of its own. The rows are
            // driven from the search box, so that stop would only trap Tab
            // inside the panel instead of letting it leave and close it.
            tabIndex={-1}
            style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 320, overflowY: "auto" }}
          >
            {shown.map((o, i) => {
              const ticked = chosen.has(o.name);
              return (
                <li
                  key={o.name}
                  id={`${id}-opt-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={ticked}
                  onMouseDown={keepFocus}
                  onClick={() => toggle(o.name)}
                  // mousemove, not mouseenter: scrolling the list with the
                  // keyboard slides rows under a still pointer, and mouseenter
                  // would then steal the highlight.
                  onMouseMove={() => active !== i && setActive(i)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 9,
                    padding: "6px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 12.5,
                    color: ticked ? T.text : T.textMuted,
                    background: i === active ? "rgba(255,255,255,0.07)" : "transparent",
                    // A hairline between the connectors picked before the menu
                    // opened and the rest.
                    boxShadow: i === firstUnpinned && i > 0 ? `inset 0 1px 0 ${T.border}` : undefined,
                    marginTop: i === firstUnpinned && i > 0 ? 4 : 0,
                  }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 14,
                      height: 14,
                      flexShrink: 0,
                      borderRadius: 4,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      border: `1.5px solid ${ticked ? T.accent : T.borderStrong}`,
                      background: ticked ? T.accent : "transparent",
                    }}
                  >
                    {ticked && (
                      <svg width="9" height="9" viewBox="0 0 12 12" fill="none">
                        <path d="M2.4 6.3l2.4 2.3 4.8-5.1" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {titleCase(o.name)}
                  </span>
                  {o.note && (
                    <span style={{ fontSize: 10, fontWeight: 600, flexShrink: 0, color: o.noteTone === "good" ? T.success : T.textSubtle }}>
                      {o.note}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {shown.length === 0 && (
            <div style={{ padding: "14px 8px", fontSize: 12, color: T.textSubtle }}>No connector matches “{query}”.</div>
          )}
        </div>
      )}
    </div>
  );
}

const linkButton: React.CSSProperties = {
  padding: 0,
  border: "none",
  background: "none",
  cursor: "pointer",
  fontSize: 11,
  fontWeight: 600,
  color: T.accent,
};
