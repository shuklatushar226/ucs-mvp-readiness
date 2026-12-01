import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { SidebarLayout } from "../components/NavigationSidebar";
import { ConnectorFilter } from "../components/ConnectorFilter";
import { CELL_STYLE, Legend, NOT_APPLICABLE, ProgressBar, StatCard, TierBadge } from "../components/mvp/primitives";
import { T } from "../theme";
import type { MvpCapability, MvpCellState, MvpConnector, MvpPaymentMethod } from "../types/mvp";
import { useMvpData } from "../lib/useMvpData";
import { CONNECTOR_OPTIONS, useConnectorScope } from "../lib/connectorScope";
import {
  ACCEPT_CELL,
  ALL_PMS,
  appliesTo,
  cellOf,
  columnsOf,
  checklistState,
  confidenceOf,
  isScored,
  pmScore,
  supportEmail,
  supportQuestions,
  type PmScore,
} from "../lib/scoring";

/** Readiness bands, per payment method. "At MVP" only with zero scored gaps. */
const BANDS = [
  { id: "complete", label: "At MVP", test: (s: PmScore) => s.accepted && s.gaps === 0 },
  { id: "close", label: "Close · 1–3 gaps", test: (s: PmScore) => s.accepted && s.gaps >= 1 && s.gaps <= 3 },
  { id: "progress", label: "In progress · 4–8 gaps", test: (s: PmScore) => s.accepted && s.gaps >= 4 && s.gaps <= 8 },
  { id: "early", label: "Early · 9+ gaps", test: (s: PmScore) => s.accepted && s.gaps >= 9 },
] as const;

function bandOf(s: PmScore) {
  return BANDS.find((b) => b.test(s))?.id ?? "not_accepted";
}

/** Connector tiers, in the order they read as a pipeline. */
const TIERS = [
  { id: "sandbox_tested", label: "Sandbox tested" },
  { id: "alpha", label: "Alpha · no creds" },
  { id: "no_docs", label: "No docs" },
] as const;

const chipStyle = (active: boolean): React.CSSProperties => ({
  padding: "7px 13px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: active ? 600 : 400,
  cursor: "pointer",
  background: active ? T.accentSoft : T.bgElev,
  color: active ? T.accent : T.textMuted,
  border: `1px solid ${active ? T.accent : T.border}`,
});

/** A connector with no module yet: every cell blank rather than a guessed state. */
const BLANK_CELL = { bg: "transparent", fg: T.border, mark: "·", label: "Not built yet" };

const GROUP_HEADER_H = 26;

function titleCase(name: string) {
  return name.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Why a payment method is not scored for a connector, in a few words. */
function acceptanceText(st: MvpCellState | undefined, pmLabel: string) {
  if (st === "connector") return `ask: ${pmLabel}?`;
  if (st === "na") return `no ${pmLabel}`;
  if (st === "gap") return `${pmLabel} not built`;
  return "—";
}

function AcceptanceBadge({ st, pmLabel }: { st: MvpCellState | undefined; pmLabel: string }) {
  const s = st ? CELL_STYLE[st] : NOT_APPLICABLE;
  return (
    <span
      title={`${pmLabel} not accepted: ${s.label}. This connector's ${pmLabel} cells are not scored until it is.`}
      style={{ fontSize: 10.5, fontWeight: 600, padding: "2px 7px", borderRadius: 999, color: s.fg, background: s.bg, whiteSpace: "nowrap" }}
    >
      {acceptanceText(st, pmLabel)}
    </span>
  );
}

function capTitle(cap: MvpCapability, pm: MvpPaymentMethod, pmLabel: string) {
  const conf = confidenceOf(cap, pm);
  const parts = [
    `${cap.label} — ${pmLabel}`,
    cap.description,
    cap.covers?.length ? `Covers: ${cap.covers.join("; ")}` : "",
    cap.coreGap ? `PRISM CORE GAP: ${cap.coreGap}` : "",
    conf === "best-effort" ? "Best effort — shown, not scored." : `weight ${cap.weight} · ${conf}`,
  ];
  return parts.filter(Boolean).join("\n\n");
}

export function MvpReadinessPage() {
  const { data: DATA } = useMvpData();
  const [query, setQuery] = useState("");
  const [band, setBand] = useState<string>("all");
  const [tier, setTier] = useState<string>("all");
  const [pm, setPm] = useState<MvpPaymentMethod>("card");
  const [selected, setSelected] = useState<string | null>(null);
  const scope = useConnectorScope();

  const { capabilities, connectors: fleet } = DATA;
  // The connectors this page is about: all of them, or the ones picked in the
  // connector filter. Unlike the search box, which only narrows the table, the
  // pick scopes the whole page, so the stat cards and chip counts describe the
  // same rows the table shows.
  const connectors = useMemo(() => fleet.filter((c) => scope.inScope(c.name)), [fleet, scope.inScope]);
  // The acceptance gate is data, not a column.
  const columns = useMemo(() => columnsOf(capabilities), [capabilities]);
  const pmInfo = DATA.paymentMethods?.length ? DATA.paymentMethods : ALL_PMS.map((id) => ({ id, label: id }));
  const pmLabel = (id: MvpPaymentMethod) => pmInfo.find((p) => p.id === id)?.label ?? id;
  const groupLabel = (id?: string) => DATA.groups?.find((g) => g.id === id)?.label ?? id ?? "";

  /**
   * Every connector's score for every payment method, computed once — over
   * the whole fleet, not the filtered set: the drawer can stay open on a
   * connector the filter has since hidden, and it reads its score from here.
   */
  const scores = useMemo(() => {
    const m = new Map<string, Record<MvpPaymentMethod, PmScore>>();
    for (const c of fleet) {
      m.set(c.name, Object.fromEntries(ALL_PMS.map((p) => [p, pmScore(c, capabilities, p)])) as Record<MvpPaymentMethod, PmScore>);
    }
    return m;
  }, [fleet, capabilities]);
  const scoreOf = (c: MvpConnector) => scores.get(c.name)![pm];

  /** Columns for the selected payment method, and their header groups. */
  const visibleCaps = useMemo(() => columns.filter((c) => appliesTo(c, pm)), [columns, pm]);
  const groupSpans = useMemo(() => {
    const spans: { id: string; span: number }[] = [];
    for (const cap of visibleCaps) {
      const g = cap.group ?? "";
      if (spans.length && spans[spans.length - 1].id === g) spans[spans.length - 1].span++;
      else spans.push({ id: g, span: 1 });
    }
    return spans;
  }, [visibleCaps]);
  const groupStarts = useMemo(() => {
    const s = new Set<string>();
    visibleCaps.forEach((cap, i) => { if (i === 0 || visibleCaps[i - 1].group !== cap.group) s.add(cap.id); });
    return s;
  }, [visibleCaps]);

  /**
   * Connectors merchants have asked for that have no module in prism.
   *
   * Shaped to look like an MvpConnector so the table can render them, with
   * every capability absent rather than zeroed — BLANK_CELL draws those. They
   * are deliberately kept OUT of `totals` and out of the band/tier filters:
   * gaps === 0 would otherwise classify them as "At MVP", which is the exact
   * opposite of true.
   */
  const pipelineRows = useMemo(
    () => (DATA.pipeline ?? []).filter((p) => scope.inScope(p.name)).map((p) => ({
      name: p.name, tier: "alpha" as const, cells: {} as MvpConnector["cells"],
      flows: [], probe: null, met: 0, gaps: 0, na: 0, scored: 0, effort: 0, pct: 0,
      credsState: p.credsState, docsState: p.docsState, docsUrl: p.docsUrl,
      merchant: p.merchant, inProd: false, prodVolume: null,
      notBuilt: true,
    })),
    [DATA.pipeline, scope.inScope],
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const built = connectors
      .filter(
        (c) =>
          (!q || c.name.includes(q)) &&
          (band === "all" || bandOf(scores.get(c.name)![pm]) === band) &&
          (tier === "all" || (tier === "prod" ? c.inProd : c.tier === tier)),
      )
      // Accepting connectors first, then best first, cheapest to finish, name.
      .sort((a, b) => {
        const sa = scores.get(a.name)![pm], sb = scores.get(b.name)![pm];
        return Number(sb.accepted) - Number(sa.accepted) || sb.pct - sa.pct || sa.effort - sb.effort || a.name.localeCompare(b.name);
      });
    // Hidden whenever a band or tier filter is on: a connector with no module
    // belongs to neither, so including it would be an invented answer.
    const notBuilt =
      band === "all" && tier === "all"
        ? pipelineRows.filter((p) => !q || p.name.includes(q))
        : [];
    return [...built, ...notBuilt];
  }, [query, band, tier, pm, connectors, pipelineRows, scores]);

  const totals = useMemo(() => {
    const all = connectors.map((c) => ({ c, s: scores.get(c.name)![pm] }));
    const accepted = all.filter((x) => x.s.accepted);
    const pcts = accepted.map((x) => x.s.pct).sort((a, b) => a - b);
    const asking = all.filter((x) => x.s.connector > 0);
    return {
      accepted: accepted.length,
      atMvp: accepted.filter((x) => x.s.gaps === 0).length,
      median: pcts.length ? pcts[Math.floor(pcts.length / 2)] : 0,
      prod: connectors.filter((c) => c.inProd).length,
      // Live traffic on a connector that is NOT at MVP is the number that costs
      // money: real payments flowing through gaps nobody has closed.
      prodWithGaps: accepted.filter((x) => x.c.inProd && x.s.gaps > 0).length,
      gaps: all.reduce((n, x) => n + x.s.gaps, 0),
      effort: all.reduce((n, x) => n + x.s.effort, 0),
      askCells: all.reduce((n, x) => n + x.s.connector, 0),
      askConnectors: asking.length,
    };
  }, [connectors, scores, pm]);

  // Derived from the data, so the legend can never advertise a state the
  // matrix does not contain for this payment method.
  const presentStates = useMemo(() => {
    const seen = new Set<string>();
    for (const c of connectors) for (const cap of visibleCaps) {
      const st = cellOf(c, cap.id, pm);
      if (st) seen.add(st);
    }
    return (["met", "gap", "connector", "na"] as const).filter((st) => seen.has(st));
  }, [connectors, visibleCaps, pm]);

  const detail = selected ? fleet.find((c) => c.name === selected) ?? null : null;
  const scoredCols = visibleCaps.filter((c) => isScored(c, pm)).length;

  return (
    <SidebarLayout>
      <div
        style={{
          minHeight: "100vh",
          background: T.bg,
          color: T.text,
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        }}
      >
        <style>{`
          html, body, #root { margin: 0; padding: 0; background: ${T.bg}; }
          * { box-sizing: border-box; }
          /* The matrix scrolls inside its panel; the page never scrolls sideways,
             which would drag the sticky connector column out of view. */
          body { overflow-x: hidden; }
          .mvp-row td { transition: background 90ms ease; }
          .mvp-row:hover td { background: rgba(255,255,255,0.045) !important; }
          .mvp-row:hover td:first-child { background: rgba(34,152,231,0.10) !important; }
        `}</style>

        <header
          style={{
            padding: "22px 32px",
            borderBottom: `1px solid ${T.border}`,
            background: T.bg,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 16,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 23, fontWeight: 700, letterSpacing: T.tight, color: T.text }}>MVP Readiness</h1>
            <span style={{ fontSize: 12, color: T.textMuted }}>
              {fleet.length} connectors × {columns.length} capabilities × {pmInfo.length} payment methods ·{" "}
              {DATA.checklist?.length ?? 0} checklist fields · derived from UCS Rust source
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <Link
              to={{ pathname: "/mvp/metrics", search: scope.search }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                fontSize: 12.5,
                fontWeight: 600,
                color: T.accent,
                textDecoration: "none",
                border: `1px solid ${T.border}`,
                borderRadius: 8,
                padding: "8px 14px",
                background: T.bgElev,
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
                <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
              Metrics
            </Link>
            <ConnectorFilter options={CONNECTOR_OPTIONS} selected={scope.selected} onChange={scope.setSelected} align="right" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search connectors…"
              style={{
                padding: "8px 12px",
                borderRadius: 6,
                border: `1px solid ${T.border}`,
                background: T.bg,
                color: T.text,
                fontSize: 13,
                width: 210,
                outline: "none",
              }}
            />
          </div>
        </header>

        <div style={{ padding: "20px 32px 40px", display: "flex", flexDirection: "column", gap: 18, minWidth: 0 }}>
          {/* Payment method — every number below is for this method */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5, textTransform: "uppercase", color: T.textSubtle }}>
              Payment method
            </span>
            <div role="tablist" style={{ display: "inline-flex", border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" }}>
              {pmInfo.map((p, i) => {
                const active = p.id === pm;
                const n = connectors.filter((c) => scores.get(c.name)![p.id].accepted).length;
                return (
                  <button
                    key={p.id}
                    role="tab"
                    aria-selected={active}
                    onClick={() => { setPm(p.id); setBand("all"); }}
                    title={`${n} of ${connectors.length} connectors accept ${p.label} in prism source`}
                    style={{
                      padding: "8px 16px",
                      fontSize: 12.5,
                      fontWeight: active ? 700 : 500,
                      cursor: "pointer",
                      border: "none",
                      borderLeft: i ? `1px solid ${T.border}` : "none",
                      background: active ? T.accentSoft : T.bgElev,
                      color: active ? T.accent : T.textMuted,
                    }}
                  >
                    {p.label} · {n}
                  </button>
                );
              })}
            </div>
            <span style={{ fontSize: 11, color: T.textSubtle }}>
              {visibleCaps.length} columns apply · {scoredCols} scored
            </span>
          </div>

          {/* KPI strip */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(172px, 1fr))", gap: 14 }}>
            <StatCard
              label={`At MVP · ${pmLabel(pm)}`}
              value={`${totals.atMvp} / ${totals.accepted}`}
              tone={totals.atMvp === 0 ? "bad" : "good"}
              hint={`zero scored gaps, of ${totals.accepted} that accept ${pmLabel(pm)}`}
            />
            <StatCard label="Median completeness" value={`${totals.median}%`} hint={`across connectors accepting ${pmLabel(pm)}`} />
            <StatCard label="Total gaps" value={totals.gaps} tone="warn" hint="cells to close" />
            <StatCard label="Effort remaining" value={`${totals.effort} pts`} hint="weighted by rubric" />
            <StatCard
              label="Needed connector support"
              value={totals.askCells}
              hint={`questions for ${totals.askConnectors} connectors' support teams`}
            />
            <StatCard
              label="Live with gaps"
              value={totals.prodWithGaps}
              tone={totals.prodWithGaps ? "warn" : "default"}
              hint={`of ${totals.prod} in production`}
            />
          </div>

          {/* Band filters (for this payment method) */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {[
              { id: "all", label: `All · ${connectors.length}` },
              ...BANDS.map((b) => ({
                id: b.id as string,
                label: `${b.label} · ${connectors.filter((c) => bandOf(scores.get(c.name)![pm]) === b.id).length}`,
              })),
              {
                id: "not_accepted",
                label: `No ${pmLabel(pm)} · ${connectors.filter((c) => !scores.get(c.name)![pm].accepted).length}`,
              },
            ].map((b) => (
              <button key={b.id} onClick={() => setBand(b.id)} style={chipStyle(band === b.id)}>
                {b.label}
              </button>
            ))}
            <div style={{ marginLeft: "auto" }}>
              <Legend states={presentStates} />
            </div>
          </div>

          {/* Tier filters — a connector property (do we hold creds?), orthogonal
              to the readiness bands above, which count capability gaps. */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {[
              { id: "all", label: `All tiers · ${connectors.length}` },
              // Not a tier: a production connector still has one. It lives in
              // this row because this is where the fleet gets narrowed, but it
              // filters on traffic rather than on tier.
              { id: "prod", label: `In prod · ${connectors.filter((c) => c.inProd).length}` },
              ...TIERS.map((t) => ({
                id: t.id,
                label: `${t.label} · ${connectors.filter((c) => c.tier === t.id).length}`,
              })),
            ].map((t) => (
              <button key={t.id} onClick={() => setTier(t.id)} style={chipStyle(tier === t.id)}>
                {t.label}
              </button>
            ))}
          </div>

          {/* Matrix */}
          <div
            className="mvp-scroll"
            style={{
              background: T.bgElev,
              border: `1px solid ${T.border}`,
              borderRadius: 10,
              boxShadow: T.shadow,
              overflow: "auto",
              width: "100%",
              maxHeight: "calc(100vh - 360px)",
            }}
          >
            <table style={{ borderCollapse: "separate", borderSpacing: 0, fontSize: 12, width: "max-content" }}>
              <thead>
                <tr>
                  <th
                    rowSpan={2}
                    style={{ ...thBase, left: 0, zIndex: 4, minWidth: 168, width: "1%", whiteSpace: "nowrap", textAlign: "left", paddingLeft: 16 }}
                  >
                    Connector
                  </th>
                  <th rowSpan={2} style={{ ...thBase, zIndex: 3, minWidth: 128, width: "1%", whiteSpace: "nowrap" }}>
                    Readiness · {pmLabel(pm)}
                  </th>
                  {groupSpans.map((g) => (
                    <th
                      key={g.id}
                      colSpan={g.span}
                      style={{
                        ...thBase,
                        zIndex: 2,
                        height: GROUP_HEADER_H,
                        padding: "5px 6px",
                        fontSize: 9.5,
                        fontWeight: 700,
                        letterSpacing: 0.5,
                        textTransform: "uppercase",
                        color: T.textSubtle,
                        borderLeft: `2px solid ${T.borderStrong}`,
                        borderBottom: `1px solid ${T.border}`,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        maxWidth: g.span * 64,
                      }}
                      title={groupLabel(g.id)}
                    >
                      {groupLabel(g.id)}
                    </th>
                  ))}
                </tr>
                <tr>
                  {visibleCaps.map((cap) => {
                    const soft = !isScored(cap, pm);
                    return (
                      <th
                        key={cap.id}
                        title={capTitle(cap, pm, pmLabel(pm))}
                        style={{
                          ...thBase,
                          top: GROUP_HEADER_H,
                          zIndex: 2,
                          width: 64,
                          minWidth: 64,
                          padding: "8px 5px 9px",
                          verticalAlign: "bottom",
                          borderLeft: groupStarts.has(cap.id) ? `2px solid ${T.borderStrong}` : undefined,
                        }}
                      >
                        {/* Horizontal, two lines, abbreviated — a rotated label in a
                            fixed box made every column pay for the longest one. */}
                        <div
                          style={{
                            fontSize: 10.5,
                            lineHeight: 1.25,
                            fontWeight: 600,
                            letterSpacing: "-0.01em",
                            color: soft ? T.textSubtle : T.textMuted,
                            fontStyle: soft ? "italic" : "normal",
                            textAlign: "center",
                            hyphens: "auto",
                          }}
                        >
                          {cap.short}
                          {cap.coreGap && (
                            <div style={{ marginTop: 3, fontSize: 8.5, fontStyle: "normal", fontWeight: 700, letterSpacing: 0.4, color: T.error, textTransform: "uppercase" }}>
                              prism core
                            </div>
                          )}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const notBuilt = "notBuilt" in c;
                  const s = notBuilt ? null : scoreOf(c);
                  return (
                    <tr
                      key={c.name}
                      className="mvp-row"
                      onClick={() => setSelected(c.name === selected ? null : c.name)}
                      style={{ cursor: "pointer" }}
                    >
                      <td
                        style={{
                          ...tdBase,
                          position: "sticky",
                          left: 0,
                          zIndex: 1,
                          background: c.name === selected ? T.accentSoft : T.bgElev,
                          borderRight: `1px solid ${T.border}`,
                          fontWeight: 600,
                          paddingLeft: 16,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          {titleCase(c.name)}
                          {notBuilt ? (
                            <span
                              title={`No module in prism yet${c.merchant ? ` — requested by ${c.merchant}` : ""}`}
                              style={{ padding: "1px 6px", borderRadius: 999, fontSize: 10, color: "#7c2d12", background: "#ffedd5" }}
                            >
                              not built{c.merchant ? ` · ${c.merchant}` : ""}
                            </span>
                          ) : (
                            <TierBadge tier={c.tier} />
                          )}
                          {c.inProd && (
                            <span
                              title={`Carries live production traffic${c.prodVolume ? ` — ${c.prodVolume.toLocaleString()} attempts in the last 30 days` : ""}`}
                              style={{ padding: "1px 6px", borderRadius: 999, fontSize: 10, color: "#065f46", background: "#a7f3d0" }}
                            >
                              prod
                            </span>
                          )}
                        </span>
                      </td>
                      <td style={{ ...tdBase, background: T.bgElev }}>
                        {notBuilt || !s ? (
                          // Not 0% — that would read as "scored, and it scored zero".
                          <span style={{ color: T.border, fontSize: 11 }}>—</span>
                        ) : s.accepted ? (
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <ProgressBar pct={s.pct} />
                            <span style={{ fontWeight: 700, width: 32 }}>{s.pct}%</span>
                            <span style={{ color: T.textSubtle, fontSize: 11 }}>{s.effort}p</span>
                          </div>
                        ) : (
                          <AcceptanceBadge st={s.acceptance} pmLabel={pmLabel(pm)} />
                        )}
                      </td>
                      {visibleCaps.map((cap) => {
                        const st = notBuilt ? undefined : cellOf(c, cap.id, pm);
                        // A pipeline connector has no cells at all — nothing is built,
                        // so nothing is known; indexing CELL_STYLE would crash on s.bg.
                        const style = st ? CELL_STYLE[st] : BLANK_CELL;
                        const soft = !isScored(cap, pm);
                        // Cells of a method the connector does not accept are shown
                        // but dimmed: they are not counted until it is accepted.
                        const dim = !!s && !s.accepted && cap.id !== ACCEPT_CELL && cap.perPm !== false;
                        return (
                          <td
                            key={cap.id}
                            title={
                              `${titleCase(c.name)} · ${cap.label} (${pmLabel(pm)}): ${style.label}` +
                              (soft ? " — best effort, not scored" : "") +
                              (dim ? ` — not counted: ${pmLabel(pm)} not accepted` : "")
                            }
                            style={{
                              ...tdBase,
                              background: style.bg,
                              color: style.fg,
                              textAlign: "center",
                              fontWeight: 700,
                              opacity: dim ? 0.3 : soft ? 0.55 : 1,
                              borderRight: `1px solid ${T.bg}`,
                              borderLeft: groupStarts.has(cap.id) ? `2px solid ${T.borderStrong}` : undefined,
                            }}
                          >
                            {style.mark}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={visibleCaps.length + 2} style={{ ...tdBase, padding: 30, textAlign: "center", color: T.textMuted }}>
                      No connectors match this filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div style={{ fontSize: 11, color: T.textSubtle }}>
            Derived {new Date(DATA.generatedAt).toLocaleString()} from prism{" "}
            {DATA.provenance?.commit ?? "main"} · rebuilt daily · columns that do not apply to {pmLabel(pm)} are hidden.
          </div>
        </div>

        {detail && (
          <Drawer
            c={detail}
            capabilities={columns}
            pm={pm}
            setPm={setPm}
            pmIds={pmInfo.map((p) => p.id)}
            pmLabel={pmLabel}
            groupLabel={groupLabel}
            scores={scores.get(detail.name)!}
            checklist={DATA.checklist ?? []}
            commit={DATA.provenance?.commit}
            onClose={() => setSelected(null)}
          />
        )}
      </div>
    </SidebarLayout>
  );
}

function sectionTitle(color: string): React.CSSProperties {
  return {
    fontSize: 10.5,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    color,
    marginBottom: 8,
    display: "flex",
    alignItems: "center",
    gap: 8,
  };
}

function Mark({ st, title }: { st: MvpCellState | undefined; title: string }) {
  const s = st ? CELL_STYLE[st] : NOT_APPLICABLE;
  return (
    <span
      title={`${title}: ${s.label}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 26,
        height: 19,
        borderRadius: 4,
        background: s.bg,
        color: s.fg,
        fontSize: 11,
        fontWeight: 700,
      }}
    >
      {s.mark}
    </span>
  );
}

/** Drill-down: one connector across all three payment methods. */
function Drawer(props: {
  c: MvpConnector;
  capabilities: MvpCapability[];
  pm: MvpPaymentMethod;
  setPm: (p: MvpPaymentMethod) => void;
  pmIds: MvpPaymentMethod[];
  pmLabel: (p: MvpPaymentMethod) => string;
  groupLabel: (g?: string) => string;
  scores: Record<MvpPaymentMethod, PmScore>;
  checklist: { label: string; all_of: string[] | Partial<Record<MvpPaymentMethod, string[]>> }[];
  commit?: string;
  onClose: () => void;
}) {
  const { c, capabilities, pm, setPm, pmIds, pmLabel, groupLabel, scores, checklist, commit, onClose } = props;
  const [copied, setCopied] = useState<"" | "ok" | "fail">("");
  const questions = useMemo(() => supportQuestions(c, capabilities, pmLabel), [c, capabilities, pmLabel]);
  const email = supportEmail(titleCase(c.name), questions, commit);
  const todo = scores[pm].accepted
    ? capabilities.filter((cap) => appliesTo(cap, pm) && isScored(cap, pm) && cellOf(c, cap.id, pm) === "gap")
    : [];

  const copy = () => {
    const done = (ok: boolean) => { setCopied(ok ? "ok" : "fail"); setTimeout(() => setCopied(""), 1800); };
    try {
      navigator.clipboard.writeText(email).then(() => done(true), () => done(false));
    } catch {
      done(false);
    }
  };

  let lastGroup: string | undefined;
  return (
    <aside
      style={{
        position: "fixed",
        top: 0,
        right: 0,
        width: 470,
        maxWidth: "100vw",
        height: "100vh",
        background: T.bgElev,
        borderLeft: `1px solid ${T.borderStrong}`,
        boxShadow: T.shadowLg,
        zIndex: 40,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <header style={{ padding: "18px 20px", borderBottom: `1px solid ${T.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{titleCase(c.name)}</h2>
          <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>
            overall {c.pct}% · {c.met}/{c.scored} scored · {c.effort} effort pts{c.na > 0 ? ` · ${c.na} n/a` : ""}
          </div>
          <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
            {pmIds.map((p) => {
              const s = scores[p];
              return (
                <button
                  key={p}
                  onClick={() => setPm(p)}
                  title={`Show ${pmLabel(p)} in the matrix`}
                  style={{ ...chipStyle(p === pm), padding: "4px 9px", fontSize: 11 }}
                >
                  {pmLabel(p)} · {s.accepted ? `${s.pct}%` : acceptanceText(s.acceptance, pmLabel(p))}
                </button>
              );
            })}
          </div>
        </div>
        <button
          onClick={onClose}
          style={{ border: `1px solid ${T.border}`, background: T.bg, borderRadius: 6, cursor: "pointer", fontSize: 14, color: T.textMuted, padding: "3px 9px" }}
        >
          ✕
        </button>
      </header>

      <div style={{ overflowY: "auto", padding: 20, display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Open questions for the vendor — the action "needed connector support" calls for */}
        {questions.length > 0 && (
          <div>
            <div style={sectionTitle(CELL_STYLE.connector.fg)}>
              Ask {titleCase(c.name)} support · {questions.length}
              <button
                onClick={copy}
                style={{ marginLeft: "auto", fontSize: 10.5, fontWeight: 600, textTransform: "none", letterSpacing: 0, cursor: "pointer", padding: "3px 9px", borderRadius: 5, border: `1px solid ${T.border}`, background: T.bg, color: T.textMuted }}
              >
                {copied === "ok" ? "Copied" : copied === "fail" ? "Copy failed — select below" : "Copy as email"}
              </button>
            </div>
            <ol style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: T.text }}>
              {questions.map((q, i) => (
                <li key={i} title={q.cap?.description}>{q.text}</li>
              ))}
            </ol>
            {copied === "fail" && (
              <pre style={{ marginTop: 8, fontSize: 10.5, whiteSpace: "pre-wrap", background: T.codeBg, padding: 8, borderRadius: 5, color: T.textMuted, userSelect: "all" }}>{email}</pre>
            )}
          </div>
        )}

        {/* What to build next on the selected payment method */}
        <div>
          <div style={sectionTitle(CELL_STYLE.gap.fg)}>
            To reach MVP on {pmLabel(pm)} · {scores[pm].accepted ? todo.length : "—"}
          </div>
          {!scores[pm].accepted ? (
            <div style={{ fontSize: 11.5, color: T.textMuted, lineHeight: 1.5 }}>
              {pmLabel(pm)} is not accepted ({(scores[pm].acceptance ? CELL_STYLE[scores[pm].acceptance!].label : "not applicable").toLowerCase()}), so
              its other cells are not scored yet.
            </div>
          ) : todo.length === 0 ? (
            <div style={{ fontSize: 11.5, color: T.textMuted }}>Nothing scored is missing.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {todo.map((cap) => (
                <div key={cap.id} style={{ border: `1px solid ${T.border}`, borderLeft: `3px solid ${CELL_STYLE.gap.fg}`, borderRadius: 6, padding: "8px 11px", background: T.bg }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600 }}>{cap.label}</span>
                    <span style={{ fontSize: 11, color: T.textMuted, flexShrink: 0 }}>{cap.weight} pts</span>
                  </div>
                  <div style={{ fontSize: 11, color: T.textMuted, marginTop: 3, lineHeight: 1.45 }}>{cap.description}</div>
                  {/* The signal is shown so "why is this a gap?" is answerable. */}
                  <code style={{ display: "block", marginTop: 5, fontSize: 10, color: T.textSubtle, background: T.codeBg, padding: "3px 6px", borderRadius: 4, wordBreak: "break-all" }}>
                    {JSON.stringify((cap.signal as Record<string, unknown>)[pm] ?? cap.signal)}
                  </code>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Every capability × payment method */}
        <div>
          <div style={sectionTitle(T.accent)}>Capabilities × payment method</div>
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 11.5 }}>
            <thead>
              <tr>
                <th style={{ textAlign: "left", fontWeight: 600, color: T.textSubtle, padding: "3px 4px", fontSize: 10.5 }} />
                {pmIds.map((p) => (
                  <th key={p} style={{ fontWeight: 600, color: p === pm ? T.accent : T.textSubtle, padding: "3px 2px", fontSize: 10.5, width: 64 }}>{pmLabel(p)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {capabilities.map((cap) => {
                const head = cap.group !== lastGroup;
                lastGroup = cap.group;
                return [
                  head ? (
                    <tr key={`g-${cap.group}`}>
                      <td colSpan={pmIds.length + 1} style={{ paddingTop: 9, paddingBottom: 3, fontSize: 9.5, fontWeight: 700, letterSpacing: 0.5, textTransform: "uppercase", color: T.textSubtle }}>
                        {groupLabel(cap.group)}
                      </td>
                    </tr>
                  ) : null,
                  <tr key={cap.id}>
                    <td title={cap.description} style={{ padding: "2px 4px", color: T.text }}>
                      {cap.label}
                      {cap.coreGap ? <span style={{ color: T.error, fontSize: 9.5, marginLeft: 5 }}>prism core</span> : null}
                    </td>
                    {pmIds.map((p) => (
                      <td key={p} style={{ textAlign: "center", padding: "2px 2px" }}>
                        <Mark st={appliesTo(cap, p) ? cellOf(c, cap.id, p) : undefined} title={`${cap.label} · ${pmLabel(p)}`} />
                      </td>
                    ))}
                  </tr>,
                ];
              })}
            </tbody>
          </table>
        </div>

        {/* The user's own 24 fields, derived from the merged columns */}
        {checklist.length > 0 && (
          <div>
            <div style={sectionTitle(T.textMuted)}>Checklist · {checklist.length} fields</div>
            <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 11 }}>
              <tbody>
                {checklist.map((line) => (
                  <tr key={line.label}>
                    <td style={{ padding: "2px 4px", color: T.textMuted }}>{line.label}</td>
                    {pmIds.map((p) => (
                      <td key={p} style={{ textAlign: "center", padding: "2px 2px", width: 64 }}>
                        <Mark st={checklistState(c, line, p)} title={`${line.label} · ${pmLabel(p)}`} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Implemented gRPC flows, extracted from Rust source — the evidence behind the flow cells. */}
        <div>
          <div style={sectionTitle(T.accent)}>Implemented flows · {c.flows.length}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {c.flows.map((f) => (
              <span key={f} style={{ fontSize: 10.5, padding: "2px 6px", borderRadius: 3, background: T.successSoft, color: T.success, fontWeight: 600 }}>
                {f}
              </span>
            ))}
          </div>
          {c.probe && (
            <div style={{ fontSize: 10.5, color: T.textSubtle, marginTop: 8, lineHeight: 1.5 }}>
              Field probe (secondary, not scored): {c.probe.buildableFlows} of {c.probe.probedFlows} probed flows
              could build a request. The probe disagrees with source on ~130 cells fleet-wide, so it never scores anything.
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

const thBase: React.CSSProperties = {
  position: "sticky",
  top: 0,
  background: T.bgRightHeader,
  borderBottom: `1px solid ${T.borderStrong}`,
  padding: "8px 10px",
  fontSize: 10.5,
  fontWeight: 600,
  letterSpacing: "0.02em",
  color: T.textMuted,
  verticalAlign: "bottom",
  textAlign: "center",
};

const tdBase: React.CSSProperties = {
  padding: "7px 10px",
  borderBottom: `1px solid ${T.border}`,
  verticalAlign: "middle",
};
