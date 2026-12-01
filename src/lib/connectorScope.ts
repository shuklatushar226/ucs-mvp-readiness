import { useCallback, useMemo } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import mvp from "../data/mvp.json";
import tracker from "../data/tracker.json";
import type { MvpData } from "../types/mvp";
import type { TrackerData } from "../types/tracker";

/**
 * The connector filter: which connectors every page is about.
 *
 * The picked connectors live in the URL (`/mvp?connectors=adyen,stripe`), so
 * a filtered view can be sent to someone as a link, survives a refresh, and is
 * carried from page to page by the sidebar. No `connectors` parameter means
 * every connector.
 */
export const SCOPE_PARAM = "connectors";

export interface ConnectorOption {
  name: string;
  /** A word shown beside the name in the dropdown, when there is one worth saying. */
  note?: string;
  noteTone?: "good" | "muted";
}

/**
 * Every connector any page can show: the matrix, the pipeline (merchant asked,
 * no module yet), and connectors that so far exist only as a GRACE PR. One
 * list for all pages, so a selection made on one page means the same thing
 * on the next.
 */
function buildOptions(): ConnectorOption[] {
  const data = mvp as unknown as MvpData;
  const prs = tracker as unknown as TrackerData;
  const out = new Map<string, ConnectorOption>();
  const add = (raw: string | null | undefined, opt: Omit<ConnectorOption, "name">) => {
    const name = raw?.trim().toLowerCase();
    if (name && !out.has(name)) out.set(name, { name, ...opt });
  };
  for (const c of data.connectors) add(c.name, c.inProd ? { note: "prod", noteTone: "good" } : {});
  for (const p of data.pipeline ?? []) add(p.name, { note: "not built", noteTone: "muted" });
  for (const p of [...prs.inReview, ...prs.blockedPrs]) add(p.connector, { note: "PR open", noteTone: "muted" });
  for (const p of prs.merged) add(p.connector, { note: "PR merged", noteTone: "muted" });
  for (const r of prs.ledger?.rows ?? []) add(r.connector, { note: r.status, noteTone: "muted" });
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const CONNECTOR_OPTIONS = buildOptions();
const KNOWN = new Set(CONNECTOR_OPTIONS.map((o) => o.name));

/**
 * `?connectors=Adyen,stripe,,adyen` → ["adyen", "stripe"]. A name no page
 * knows (a typo in a pasted link, a connector renamed since) is dropped:
 * keeping it would leave a filter that matches nothing and shows an empty page.
 */
export function parseScope(search: string): string[] {
  const raw = new URLSearchParams(search).get(SCOPE_PARAM) ?? "";
  const names = raw.split(",").map((s) => s.trim().toLowerCase()).filter((n) => KNOWN.has(n));
  return [...new Set(names)].sort();
}

/** The query string that carries a selection to another page; "" for none. */
export function scopeSearch(names: string[]): string {
  // Built by hand: URLSearchParams would write the commas as %2C.
  return names.length ? `?${SCOPE_PARAM}=${names.map(encodeURIComponent).join(",")}` : "";
}

export function useConnectorScope() {
  const location = useLocation();
  const navigate = useNavigate();
  const selected = useMemo(() => parseScope(location.search), [location.search]);
  const picked = useMemo(() => new Set(selected), [selected]);

  const setSelected = useCallback(
    (next: string[]) => {
      const rest = new URLSearchParams(location.search);
      rest.delete(SCOPE_PARAM);
      const own = scopeSearch([...new Set(next.map((n) => n.toLowerCase()))].sort()).slice(1);
      const search = [rest.toString(), own].filter(Boolean).join("&");
      // replace: ticking ten boxes should not leave ten Back-button stops.
      navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: true });
    },
    [location.pathname, location.search, location.hash, navigate],
  );

  /** True for every connector when nothing is picked. */
  const inScope = useCallback(
    (name: string | null | undefined) => picked.size === 0 || (!!name && picked.has(name.toLowerCase())),
    [picked],
  );

  return { selected, setSelected, inScope, search: scopeSearch(selected) };
}
