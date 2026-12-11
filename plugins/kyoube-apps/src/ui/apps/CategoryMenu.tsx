import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useBusy } from "@kyoube/plugin-kit/ui";
import { refusalText } from "./app-errors.js";
import { tintOf, type StoreApp } from "./store-model.js";

const ITEMS = '[role="menuitemradio"], [role="menuitem"]';
const STEP = new Map<string, (at: number, count: number) => number>([
  ["ArrowDown", (at, count) => (at + 1) % count],
  ["ArrowUp", (at, count) => (at - 1 + count) % count],
  ["Home", () => 0],
  ["End", (_at, count) => count - 1],
]);

/**
 * The ⋯ menu's popover: the company's categories, each with its tint dot and the app's own one
 * checked, then "Remove category" when it has one and "+ New category…", which opens a text field.
 * A pick is sent at once. While it is in flight every option is held, so nothing is sent twice, and
 * the parent keeps the menu open whatever is pressed. A refusal shows here, in the worker's own
 * words without its code, and the menu stays open; the parent closes it once a pick has gone through.
 */
export function CategoryMenu(props: { app: StoreApp; categories: string[]; onPick: (category: string | null) => Promise<void>; onClose: () => void }) {
  const { app } = props;
  const busy = useBusy();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const labelId = useId();

  // Opening puts focus on the app's own category, or on the first item when it has none.
  useEffect(() => {
    const list = listRef.current;
    (list?.querySelector<HTMLElement>('[aria-checked="true"]') ?? list?.querySelector<HTMLElement>(ITEMS))?.focus();
  }, []);
  useEffect(() => { if (adding) fieldRef.current?.focus(); }, [adding]);

  const choose = (category: string | null) => {
    if (busy.busy) return;
    if (category === app.category) { props.onClose(); return; }
    setError(null);
    void busy.run(() => props.onPick(category).catch((err: unknown) => { setError(refusalText(err)); }));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = name.trim();
    if (value !== "") choose(value);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    // The arrow keys move between the items; in the text field they stay with the field.
    const step = STEP.get(event.key);
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
    const at = items.indexOf(event.target as HTMLElement);
    if (!step || at < 0) return;
    event.preventDefault();
    items[step(at, items.length)]?.focus();
  };
  const held = busy.busy || undefined;

  return (
    <div className="ka-menu" data-kyoube-category-menu="" onKeyDown={onKeyDown}>
      <div className="ka-menu-label" id={labelId}>Category</div>
      <div ref={listRef} role="menu" aria-labelledby={labelId} className="ka-menu-list">
        {props.categories.map((category) => (
          <button key={category} type="button" role="menuitemradio" tabIndex={-1} className="ka-menu-item" title={category}
            aria-checked={category === app.category} aria-disabled={held} onClick={() => choose(category)}>
            <span className="ka-dot" data-tint={tintOf(category)} aria-hidden="true" />
            <span className="ka-menu-name">{category}</span>
            {category === app.category && (
              <svg className="ka-menu-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>
            )}
          </button>
        ))}
        {props.categories.length > 0 && <div role="separator" className="ka-menu-sep" />}
        {app.category !== null && (
          <button type="button" role="menuitem" tabIndex={-1} className="ka-menu-item ka-menu-remove" aria-disabled={held} onClick={() => choose(null)}>Remove category</button>
        )}
        <button type="button" role="menuitem" tabIndex={-1} className="ka-menu-item ka-menu-new" aria-expanded={adding} aria-disabled={held}
          onClick={() => { if (!busy.busy) setAdding(true); }}>+ New category…</button>
      </div>
      {adding && (
        <form className="ka-menu-form" onSubmit={submit}>
          <input ref={fieldRef} type="text" className="ka-menu-field" aria-label="New category" autoComplete="off" value={name} readOnly={busy.busy}
            onChange={(event) => setName(event.target.value)} />
        </form>
      )}
      {error && <p className="ka-menu-error" role="alert">{error}</p>}
    </div>
  );
}

/** Focus is on nothing: the page itself, or an element the last render took away. */
export function focusIsNowhere(): boolean {
  const at = document.activeElement;
  return !at || at === document.body || !at.isConnected;
}

/**
 * An editor's ⋯ button for one app, and its menu while open. It sits in the app's actions slot,
 * beside the link and never inside it. Pressing anywhere outside the slot closes the menu, and so
 * does focus moving out of it; Escape, in the menu or on this button, and the app's own category
 * close it with focus back here. Each of these asks the parent, which refuses while a pick is in
 * flight. `focus` asks for that focus from outside, for when a move has drawn this button afresh
 * on another shelf. It is taken only where focus is left nowhere, as when the closed menu held it,
 * so focus the person has put elsewhere on the page stays there.
 */
export function CategoryButton(props: {
  app: StoreApp;
  categories: string[];
  open: boolean;
  focus: boolean;
  onToggle: () => void;
  onClose: (refocus: boolean) => void;
  onPick: (category: string | null) => Promise<void>;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  useEffect(() => { if (props.focus && focusIsNowhere()) buttonRef.current?.focus(); }, [props.focus]);

  useEffect(() => {
    // The slot holds the button and the menu, so anything outside it is outside both.
    const slot = buttonRef.current?.parentElement;
    if (!props.open || !slot) return;
    const pressed = (event: Event) => { if (!slot.contains(event.target as Node)) closeRef.current(false); };
    // Focus going nowhere (another window, a held option) leaves the menu open; going elsewhere on the page closes it.
    const left = (event: FocusEvent) => { const to = event.relatedTarget as Node | null; if (to && !slot.contains(to)) closeRef.current(false); };
    document.addEventListener("pointerdown", pressed, true);
    slot.addEventListener("focusout", left);
    return () => {
      document.removeEventListener("pointerdown", pressed, true);
      slot.removeEventListener("focusout", left);
    };
  }, [props.open]);

  return (
    <>
      <button ref={buttonRef} type="button" className="ka-more" aria-label={`Change category for ${props.app.name}`} aria-haspopup="menu" aria-expanded={props.open} onClick={props.onToggle}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !props.open) return;
          event.preventDefault();
          event.stopPropagation();
          props.onClose(true);
        }}>
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="12.5" cy="8" r="1.4" /></svg>
      </button>
      {props.open && <CategoryMenu app={props.app} categories={props.categories} onPick={props.onPick} onClose={() => props.onClose(true)} />}
    </>
  );
}
