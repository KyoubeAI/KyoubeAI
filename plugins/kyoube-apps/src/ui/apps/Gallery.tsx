import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useHostNavigation, usePluginAction, usePluginData } from "@paperclipai/plugin-sdk/ui";
import { appsPagePath } from "../../apps/page-route.js";
import { errorText } from "../format.js";
import { CategoryButton } from "./CategoryMenu.js";
import { ensureGalleryStyles } from "./gallery-styles.js";
import { buildStoreView, categoriesOf, countLabel, newerDraft, opensCompact, opensLabel, tintOf, type ChipKey, type StoreApp } from "./store-model.js";

type Uses = Record<string, Array<{ name: string; access: string }>>;
type LinkProps = ReturnType<ReturnType<typeof useHostNavigation>["linkProps"]>;

const EDITOR_EMPTY = "Ask an agent to build an app, or create one from the Data page's tables.";
const READER_EMPTY = "No apps published yet.";

/**
 * The list as the worker sends it. The worker always sends `category` and `opens30d` (the page and
 * the worker ship together); the defaults keep legacy test fixtures and other partial records
 * rendering, where a missing category would otherwise make a `category:undefined` chip.
 */
function storeAppsOf(result: unknown): StoreApp[] {
  return (Array.isArray(result) ? result as StoreApp[] : []).map((app) => ({ ...app, category: app.category ?? null, opens30d: app.opens30d ?? 0 }));
}

const matchLabel = (n: number) => (n === 1 ? "1 app matches" : `${n} apps match`);

/** The Apps page: chips, "Most used", a shelf per category (and Drafts for editors), and search. */
export function Gallery(props: { companyId: string; userId: string | null }) {
  ensureGalleryStyles();
  const navigation = useHostNavigation();
  const listApps = usePluginAction("apps.list");
  // Ruling P2-R26: memoise the params object on its scalar inputs.
  const accessParams = useMemo(() => ({ companyId: props.companyId, userId: props.userId }), [props.companyId, props.userId]);
  const access = usePluginData<{ level: string }>("data.access", accessParams);
  const usesAction = usePluginAction("apps.uses");
  const usesRef = useRef(usesAction);
  usesRef.current = usesAction;
  const setCategory = usePluginAction("apps.set_category");
  const setCategoryRef = useRef(setCategory);
  setCategoryRef.current = setCategory;
  const [uses, setUses] = useState<Uses>({});
  const [apps, setApps] = useState<StoreApp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chip, setChip] = useState<ChipKey>("all");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  // The one open ⋯ menu, as "card:<slug>" or "row:<slug>", and the ⋯ button to take focus next.
  const [menu, setMenu] = useState<string | null>(null);
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const [focusKey, setFocusKey] = useState<string | null>(null);
  // The menu whose pick is in flight. Until the pick settles nothing closes that menu or opens
  // another, so a refusal always finds the menu there to show it in.
  const pendingRef = useRef<string | null>(null);
  const storeRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchId = useId();
  // Ruling P1-R15: action functions from usePluginAction are not guaranteed
  // referentially stable, so the load effect reads this ref instead of
  // depending on `listApps` (which would re-run it on every render).
  const listRef = useRef(listApps);
  listRef.current = listApps;

  useEffect(() => {
    let cancelled = false;
    listRef.current({})
      .then((result) => { if (!cancelled) setApps(storeAppsOf(result)); })
      .catch((err: unknown) => { if (!cancelled) setError(errorText(err)); });
    return () => { cancelled = true; };
  }, [props.companyId]);

  // The "Connects to" line is a convenience: a failure leaves it out and the gallery still loads.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve(usesRef.current({})).then((result) => { if (!cancelled && result && typeof result === "object") setUses(result as Uses); }).catch(() => {});
    return () => { cancelled = true; };
  }, [props.companyId]);

  // The phone's search button opens the field and puts the cursor in it.
  useEffect(() => { if (searchOpen) searchRef.current?.focus(); }, [searchOpen]);
  // The ⋯ buttons' effects run before this one, so a request for focus lasts one commit: one that
  // finds no button is dropped, not kept for a later render. A moved app the selected chip or the
  // search no longer shows has no button, and focus goes to the selected chip instead of the body.
  useEffect(() => {
    if (focusKey === null) return;
    if (!document.activeElement || document.activeElement === document.body) {
      storeRef.current?.querySelector<HTMLElement>('[data-kyoube-chip][aria-pressed="true"]')?.focus();
    }
    setFocusKey(null);
  }, [focusKey]);

  const editor = access.data?.level === "write" || access.data?.level === "schema";
  const view = useMemo(() => buildStoreView(apps ?? [], { editor, chip, query }), [apps, editor, chip, query]);
  // A chip whose last app has moved away falls back to All in the model. The stored chip follows, so
  // the chip is not selected again by itself when an app later moves back into that category.
  if (view.selected !== chip) setChip("all");
  const categories = useMemo(() => categoriesOf(apps ?? []), [apps]);
  const empty = apps !== null && view.total === 0 && !view.chips.some((entry) => entry.key === "drafts");
  const searchShown = searchOpen || query !== "";
  const toggleSearch = () => {
    if (searchShown && query === "") setSearchOpen(false);
    else if (searchShown) searchRef.current?.focus();
    else setSearchOpen(true);
  };
  const link = (app: StoreApp) => navigation.linkProps(appsPagePath(app.slug));
  // The open menu's slot holds its ⋯ button and the menu; a chip or the search can take it off the page.
  const openSlot = () => storeRef.current?.querySelector("[data-kyoube-category-menu]")?.parentElement ?? null;
  // The record's own count is not taken, so the app keeps the opens it was listed with. Focus goes
  // back to the ⋯ only from the menu, or from nowhere; focus the person put elsewhere stays there.
  // A refusal shows in the menu. A menu no longer on the page cannot show it, so it is closed
  // rather than left to open again by itself when its app comes back into view.
  const pick = async (slug: string, category: string | null, key: string) => {
    pendingRef.current = key;
    try {
      const result = await setCategoryRef.current({ slug, category }) as { category?: string | null } | null;
      const at = document.activeElement;
      const refocus = !at || at === document.body || openSlot()?.contains(at) === true;
      setApps((list) => list && list.map((app) => (app.slug === slug ? { ...app, category: result?.category ?? null } : app)));
      if (menuRef.current === key) {
        setMenu(null);
        if (refocus) setFocusKey(key);
      }
    } catch (err) {
      if (menuRef.current === key && openSlot() === null) setMenu(null);
      throw err;
    } finally {
      pendingRef.current = null;
    }
  };
  const actions = (app: StoreApp, place: "card" | "row") => {
    if (!editor) return null;
    const key = `${place}:${app.slug}`;
    return (
      <CategoryButton app={app} categories={categories} open={menu === key} focus={focusKey === key}
        onToggle={() => { if (pendingRef.current === null) setMenu((open) => (open === key ? null : key)); }}
        onClose={(refocus) => {
          if (pendingRef.current !== null) return;
          setMenu(null);
          if (refocus) setFocusKey(key);
        }}
        onPick={(category) => pick(app.slug, category, key)} />
    );
  };
  const rows = (list: StoreApp[]) => (
    <div className="ka-rows">
      {list.map((app) => <AppRow key={app.slug} app={app} editor={editor} uses={uses[app.slug]} link={link(app)} actions={actions(app, "row")} />)}
    </div>
  );

  return (
    <div ref={storeRef} className="ka-store" data-kyoube-page="apps">
      <div className="ka-top">
        <div className="ka-title">
          <h1>Apps</h1>
          {apps !== null && !empty && <div className="ka-count">{countLabel(view.total)}</div>}
        </div>
        {apps !== null && !empty && (
          <>
            <button type="button" className="ka-search-toggle" data-kyoube-search-toggle="" aria-label="Search apps" aria-expanded={searchShown} aria-controls={searchId} onClick={toggleSearch}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4.5 4.5" /></svg>
            </button>
            <input id={searchId} ref={searchRef} type="search" className="ka-search" data-kyoube-search="" data-open={searchShown ? "" : undefined}
              placeholder="Search apps" aria-label="Search apps" value={query} onChange={(event) => setQuery(event.target.value)} />
          </>
        )}
      </div>
      {error && <div className="text-sm text-red-600">{error}</div>}
      {empty && <p className="ka-empty">{editor ? EDITOR_EMPTY : READER_EMPTY}</p>}
      {apps !== null && !empty && (
        <>
          <div className="ka-chips">
            {view.chips.map((entry) => (
              <button key={entry.key} type="button" className="ka-chip" data-kyoube-chip={entry.key} aria-pressed={view.selected === entry.key} title={entry.label} onClick={() => setChip(entry.key)}>
                <span className="ka-chip-label">{entry.label}</span>{" "}<span className="ka-chip-count">{entry.count}</span>
              </button>
            ))}
          </div>
          {view.results !== null ? (
            // A search shows only its results: the model keeps the shelves filled, but they give way here.
            <section data-kyoube-results="">
              {view.results.length === 0
                ? <p className="ka-empty">No apps match "{query.trim()}".</p>
                : <><div className="ka-head"><h2>{matchLabel(view.results.length)}</h2></div>{rows(view.results)}</>}
            </section>
          ) : (
            <>
              {view.mostUsed.length > 0 && (
                <section data-kyoube-most-used="">
                  <div className="ka-head"><h2>Most used</h2><span className="ka-head-note">last 30 days</span></div>
                  <div className="ka-feat">
                    {view.mostUsed.map((app) => <AppCard key={app.slug} app={app} uses={uses[app.slug]} link={link(app)} actions={actions(app, "card")} />)}
                  </div>
                </section>
              )}
              {view.shelves.map((shelf) => (
                <section key={shelf.key} data-kyoube-shelf={shelf.key}>
                  <div className="ka-head">
                    <h2>{shelf.title}</h2>
                    <span className="ka-head-note">{countLabel(shelf.apps.length)}{editor && shelf.note === "no-category" ? " · no category yet" : ""}</span>
                  </div>
                  {rows(shelf.apps)}
                </section>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}

function UsesLine(props: { uses: Uses[string] | undefined }) {
  if (!props.uses?.length) return null;
  return <span className="ka-uses" data-kyoube-uses="">Connects to {props.uses.map((entry) => `${entry.name} (${entry.access})`).join(", ")}</span>;
}

/** The count as a bare number on a phone; a screen reader still hears "22 opens" or "1 open". */
function PhoneCount(props: { opens: number }) {
  return (
    <span className="ka-opens-phone">
      {opensCompact(props.opens)}
      {props.opens > 0 && <span className="ka-sr">{props.opens === 1 ? " open" : " opens"}</span>}
    </span>
  );
}

/** A row: the whole row is the link; the slot after it holds an editor's ⋯ button. */
function AppRow(props: { app: StoreApp; editor: boolean; uses: Uses[string] | undefined; link: LinkProps; actions: ReactNode }) {
  const { app } = props;
  const unpublished = app.status === "draft";
  // An unpublished draft is only visible to (and only openable by) an editor, so only an editor is told one exists.
  const newer = props.editor ? newerDraft(app) : null;
  return (
    <div className="ka-item" data-actions={props.actions ? "" : undefined}>
      <a {...props.link} className="ka-row" data-kyoube-app={app.slug}>
        <span className="ka-tile" data-tint={tintOf(app.category)} aria-hidden="true">{app.icon ?? "◫"}</span>
        <span className="ka-mid">
          <span className="ka-name">
            {app.name}
            {unpublished && <span className="ka-badge">Draft · v{app.latestVersion}</span>}
            {newer !== null && <span className="ka-badge">Draft v{newer}</span>}
          </span>
          {app.description && <span className="ka-desc">{app.description}</span>}
          <UsesLine uses={props.uses} />
        </span>
        {unpublished
          ? <span className="ka-opens" data-zero="">Not published</span>
          : (
            <span className="ka-opens" data-zero={app.opens30d <= 0 ? "" : undefined}>
              <span className="ka-opens-wide">{opensLabel(app.opens30d)}</span>
              <PhoneCount opens={app.opens30d} />
            </span>
          )}
      </a>
      <div className="ka-actions" data-kyoube-app-actions={app.slug}>{props.actions}</div>
    </div>
  );
}

/** A "Most used" card, tinted by its category; like a row, the card is the link and the slot follows it. */
function AppCard(props: { app: StoreApp; uses: Uses[string] | undefined; link: LinkProps; actions: ReactNode }) {
  const { app } = props;
  return (
    <div className="ka-item">
      <a {...props.link} className="ka-card" data-kyoube-app={app.slug} data-tint={tintOf(app.category)}>
        <span className="ka-tile" aria-hidden="true">{app.icon ?? "◫"}</span>
        <span className="ka-card-title">
          <span className="ka-name">{app.name}</span>
          {app.category && <span className="ka-cat" title={app.category}>{app.category}</span>}
        </span>
        {app.description && <span className="ka-desc">{app.description}</span>}
        <UsesLine uses={props.uses} />
        <span className="ka-trend">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M2 12l4-4 3 3 5-6" /></svg>
          {opensLabel(app.opens30d)}
        </span>
      </a>
      <div className="ka-actions" data-kyoube-app-actions={app.slug}>{props.actions}</div>
    </div>
  );
}
