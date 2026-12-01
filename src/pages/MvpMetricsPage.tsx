import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { SidebarLayout } from "../components/NavigationSidebar";
import { ConnectorFilter } from "../components/ConnectorFilter";
import { BarRow, Donut, Panel, StatCard } from "../components/mvp/primitives";
import { T } from "../theme";
import type { MvpData, MvpPaymentMethod } from "../types/mvp";
import { useMvpData } from "../lib/useMvpData";
import { CONNECTOR_OPTIONS, useConnectorScope } from "../lib/connectorScope";
import { ALL_PMS, appliesTo, cellOf, columnsOf, isScored, pmScore, supportQuestions } from "../lib/scoring";

const BUCKETS = [
  { label: "0–19%", lo: 0, hi: 19 },
  { label: "20–39%", lo: 20, hi: 39 },
  { label: "40–59%", lo: 40, hi: 59 },
  { label: "60–79%", lo: 60, hi: 79 },
  { label: "80–99%", lo: 80, hi: 99 },
  { label: "100%", lo: 100, hi: 100 },
];

function titleCase(name: string) {
  return name.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Which UCS checkout produced these numbers, and any reason to distrust it. */
function ProvenanceNote({ data }: { data: MvpData }) {
  const g = data.provenance;
  if (!g) return null;
  const onMain = g.branch === "main" || g.branch === "master";
  const suspect = !onMain || g.dirty === true;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginTop: 14, flexWrap: "wrap" }}>
      <span style={{ width: 132, color: T.textMuted, flexShrink: 0 }}>hyperswitch-prism</span>
      <code
        style={{
          background: suspect ? T.warnSoft : T.codeBg,
          color: suspect ? T.warn : T.textMuted,
          border: `1px solid ${suspect ? T.warn : "transparent"}`,
          padding: "1px 6px",
          borderRadius: 4,
        }}
      >
        {g.branch || "detached"} @ {g.commit}
        {g.dirty ? " · uncommitted changes" : ""}
        {!onMain ? " · not main" : ""}
      </code>
      <span style={{ color: T.textSubtle }}>UCS only — no hyperswitch data</span>
    </div>
  );
}

/** Leaderboard row. */
function LeaderRow({ name, value, unit, title, max, color }: {
  name: string; value: number; unit: string; title: string; max: number; color: string;
}) {
  return (
    <div title={title} style={{ display: "flex", alignItems: "center", gap: 10, padding: "3px 0" }}>
      <div style={{ width: 186, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, flexShrink: 0, overflow: "hidden" }}>
        <span style={{ fontSize: 11.5, color: T.text, whiteSpace: "nowrap" }}>{titleCase(name)}</span>
      </div>
      <div style={{ flex: 1, height: 15, background: T.bgRight, borderRadius: 4, overflow: "hidden" }}>
        <div style={{ width: `${max > 0 ? (value / max) * 100 : 0}%`, height: "100%", background: color, borderRadius: 4 }} />
      </div>
      <div style={{ width: 62, fontSize: 11.5, fontWeight: 600, color: T.textMuted, flexShrink: 0 }}>{value} {unit}</div>
    </div>
  );
}

export function MvpMetricsPage() {
  const { data: DATA } = useMvpData();
  const { capabilities, connectors: fleet } = DATA;
  // Every number on this page is over the connectors picked in the connector
  // filter, or over all of them when nothing is picked.
  const scope = useConnectorScope();
  const connectors = useMemo(() => fleet.filter((c) => scope.inScope(c.name)), [fleet, scope.inScope]);
  const [pm, setPm] = useState<MvpPaymentMethod>("card");
  const pmInfo = DATA.paymentMethods?.length ? DATA.paymentMethods : ALL_PMS.map((id) => ({ id, label: id }));
  const pmLabel = (id: MvpPaymentMethod) => pmInfo.find((p) => p.id === id)?.label ?? id;

  const m = useMemo(() => {
    const scored = connectors.map((c) => ({ c, s: pmScore(c, capabilities, pm) }));
    const accepted = scored.filter((x) => x.s.accepted);
    const total = accepted.length;
    const atMvp = accepted.filter((x) => x.s.gaps === 0).length;
    const gaps = scored.reduce((n, x) => n + x.s.gaps, 0);
    const effort = scored.reduce((n, x) => n + x.s.effort, 0);
    const avg = total ? Math.round(accepted.reduce((n, x) => n + x.s.pct, 0) / total) : 0;

    // Adoption is counted over the connectors that accept this payment method:
    // "3 / 123 connectors do Apple Pay NTI" mostly measures card-only processors.
    const perCap = columnsOf(capabilities)
      .filter((cap) => appliesTo(cap, pm))
      .map((cap) => {
        const k = { met: 0, gap: 0, connector: 0, na: 0 };
        for (const { c } of accepted) {
          const st = cellOf(c, cap.id, pm);
          if (st) k[st]++;
        }
        return { cap, ...k };
      })
      .sort((a, b) => b.met - a.met);

    const histogram = BUCKETS.map((b) => ({
      ...b,
      count: accepted.filter((x) => x.s.pct >= b.lo && x.s.pct <= b.hi).length,
    }));

    const withGaps = accepted.filter((x) => x.s.gaps > 0);
    const quickWins = withGaps.slice().sort((a, b) => a.s.effort - b.s.effort).slice(0, 12);
    const heaviest = accepted.slice().sort((a, b) => b.s.effort - a.s.effort).slice(0, 12);

    // Flow implementation counts, straight from the Rust source extraction.
    const flowCount = new Map<string, number>();
    for (const c of connectors) for (const f of c.flows) flowCount.set(f, (flowCount.get(f) ?? 0) + 1);
    const topFlows = [...flowCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16);

    const askCells = scored.reduce((n, x) => n + x.s.connector, 0);
    // Cells the processor cannot do. Tracked separately from gaps so the backlog
    // is not inflated with work that no amount of effort would ever close.
    const naCells = scored.reduce((n, x) => n + x.s.na, 0);
    const questions = connectors
      .map((c) => ({ c, n: supportQuestions(c, capabilities, pmLabel).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.c.name.localeCompare(b.c.name))
      .slice(0, 12);

    return { total, fleet: connectors.length, atMvp, gaps, effort, avg, perCap, histogram, quickWins, heaviest,
             topFlows, askCells, naCells, questions };
  }, [capabilities, connectors, pm]);

  const maxBucket = Math.max(...m.histogram.map((h) => h.count), 1);
  const scoredFields = columnsOf(capabilities).filter((c) => appliesTo(c, pm) && isScored(c, pm)).length;
  const shownFields = columnsOf(capabilities).filter((c) => appliesTo(c, pm)).length;

  return (
    <SidebarLayout>
      <div style={{ minHeight: "100vh", background: T.bg, color: T.text, fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" }}>
        <style>{`
          html, body, #root { margin: 0; padding: 0; background: ${T.bg}; }
          * { box-sizing: border-box; }
        `}</style>

        <header style={{ padding: "20px 32px", borderBottom: `1px solid ${T.border}`, background: T.bgElev, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 23, fontWeight: 700, letterSpacing: T.tight, color: T.text }}>MVP Metrics</h1>
            <span style={{ fontSize: 12, color: T.textMuted }}>
              {m.total} of {m.fleet} connectors accept {pmLabel(pm)} · scored on {scoredFields} capabilities from UCS Rust source
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <ConnectorFilter options={CONNECTOR_OPTIONS} selected={scope.selected} onChange={scope.setSelected} align="right" />
            <div role="tablist" style={{ display: "inline-flex", border: `1px solid ${T.border}`, borderRadius: 8, overflow: "hidden" }}>
              {pmInfo.map((p, i) => (
                <button
                  key={p.id}
                  role="tab"
                  aria-selected={p.id === pm}
                  onClick={() => setPm(p.id)}
                  style={{
                    padding: "8px 14px", fontSize: 12.5, cursor: "pointer", border: "none",
                    borderLeft: i ? `1px solid ${T.border}` : "none",
                    fontWeight: p.id === pm ? 700 : 500,
                    background: p.id === pm ? T.accentSoft : T.bgElev,
                    color: p.id === pm ? T.accent : T.textMuted,
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <Link to={{ pathname: "/mvp", search: scope.search }} style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 600, color: T.accent, textDecoration: "none", border: `1px solid ${T.border}`, borderRadius: 8, padding: "8px 14px", background: T.bgElev }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
                <rect x="3" y="3" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="2" />
                <rect x="14" y="3" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="2" />
                <rect x="3" y="14" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="2" />
                <rect x="14" y="14" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="2" />
              </svg>
              Readiness matrix
            </Link>
          </div>
        </header>

        <div style={{ padding: "20px 32px 40px", display: "flex", flexDirection: "column", gap: 18, minWidth: 0 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(172px, 1fr))", gap: 14 }}>
            <StatCard label="At MVP" value={`${m.atMvp} / ${m.total}`} tone={m.atMvp === 0 ? "bad" : "good"} hint="zero scored gaps" />
            <StatCard label="Average completeness" value={`${m.avg}%`} />
            <StatCard label="Capability gaps" value={m.gaps} tone="warn" hint="cells to close" />
            <StatCard label="Effort remaining" value={`${m.effort} pts`} hint="weighted by rubric" />
            <StatCard label="Needed connector support" value={m.askCells} hint="cells to ask vendors about" />
            <StatCard label="Rubric" value={`${scoredFields} / ${shownFields}`} hint={`scored / shown for ${pmLabel(pm)}`} />
          </div>


          <div style={{ display: "grid", gridTemplateColumns: "minmax(240px, 1fr) minmax(340px, 2fr)", gap: 18 }}>
            <Panel title="Fleet completeness" subtitle={`mean across connectors accepting ${pmLabel(pm)}`}>
              <div style={{ display: "flex", justifyContent: "center", padding: "6px 0 2px" }}>
                <Donut pct={m.avg} caption={`${m.atMvp} of ${m.total} connectors at full ${pmLabel(pm)} MVP`} />
              </div>
            </Panel>
            <Panel title="Distribution" subtitle="share of connectors per completeness band">
              <div style={{ display: "flex", alignItems: "flex-end", gap: 10, height: 168, paddingTop: 8 }}>
                {m.histogram.map((h) => (
                  <div key={h.label} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700 }}>
                      {m.total ? Math.round((h.count / m.total) * 100) : 0}%
                    </span>
                    <div
                      title={`${h.count} of ${m.total} connectors at ${h.label}`}
                      style={{
                        width: "100%",
                        height: `${(h.count / maxBucket) * 118}px`,
                        minHeight: h.count > 0 ? 4 : 1,
                        background: h.lo >= 80 ? T.success : h.lo >= 40 ? T.warn : T.accent,
                        borderRadius: "4px 4px 0 0",
                        opacity: h.count ? 1 : 0.25,
                      }}
                    />
                    <span style={{ fontSize: 10.5, color: T.textMuted }}>{h.label}</span>
                  </div>
                ))}
              </div>
            </Panel>
          </div>

          <Panel title="Capability adoption" subtitle={`how many of the ${m.total} connectors accepting ${pmLabel(pm)} implement each column`}>
            <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
              {m.perCap.map(({ cap, met, gap, connector, na }) => {
                const possible = Math.max(m.total - na, 1);
                return (
                  <BarRow
                    key={cap.id}
                    label={cap.label + (isScored(cap, pm) ? "" : " (not scored)")}
                    value={met}
                    max={possible}
                    suffix={
                      // Denominator drops connectors whose processor cannot do
                      // this at all: "1 / 119" reads as near-total failure when
                      // the honest figure is "1 of the 45 that could".
                      ` / ${m.total - na}` +
                      (na > 0 ? ` · ${na} n/a` : "") +
                      (connector > 0 ? ` · ${connector} ask` : "")
                    }
                    color={met > possible * 0.6 ? T.success : met > possible * 0.2 ? T.warn : T.accent}
                    title={`${cap.label} (${pmLabel(pm)})\n${cap.description}\n\nimplemented ${met} · not implemented ${gap} · needed connector support ${connector} · not supported ${na}`}
                  />
                );
              })}
            </div>
            {m.naCells > 0 && (
              <p style={{ fontSize: 11.5, color: T.textMuted, lineHeight: 1.6, marginTop: 14, marginBottom: 0 }}>
                <strong>{m.naCells} cells are NOT SUPPORTED</strong> — the connector declares the
                processor has no such capability (the macro&rsquo;s <code style={{ background: T.codeBg, padding: "1px 4px", borderRadius: 3 }}>not_supported</code> list,
                or a <code style={{ background: T.codeBg, padding: "1px 4px", borderRadius: 3 }}>NotSupported</code> refusal, which raise a different runtime error from{" "}
                <code style={{ background: T.codeBg, padding: "1px 4px", borderRadius: 3 }}>not_implemented</code>).
                No amount of work closes these, so they are excluded from the score and from effort
                rather than counted as gaps.
              </p>
            )}
            {m.askCells > 0 && (
              <p style={{ fontSize: 11.5, color: T.textMuted, lineHeight: 1.6, marginTop: 14, marginBottom: 0 }}>
                <strong>{m.askCells} cells need connector support</strong> — the UCS source neither implements
                nor refuses them, so nobody has recorded whether the processor can do it. The way to close
                them is a question to the connector&rsquo;s support team (each connector&rsquo;s drawer lists its
                questions, ready to paste into an email); the answer goes into the rubric&rsquo;s{" "}
                <code style={{ background: T.codeBg, padding: "1px 4px", borderRadius: 3 }}>exceptions</code>{" "}
                as <em>n/a</em> or <em>gap</em>. Excluded from every denominator until then.
              </p>
            )}
          </Panel>

          <Panel title="Flow implementation" subtitle="gRPC flows per connector, extracted from Rust source — the evidence behind the rubric">
            <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
              {m.topFlows.map(([flow, n]) => (
                // Flows are counted over the whole fleet, not over the connectors
                // accepting the selected payment method.
                <BarRow key={flow} label={flow} value={n} max={m.fleet} suffix={` / ${m.fleet}`}
                        color={n > m.fleet * 0.6 ? T.success : n > m.fleet * 0.2 ? T.warn : T.accent} />
              ))}
            </div>
          </Panel>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 18 }}>
            <Panel title="Quick wins" subtitle={`least effort to reach ${pmLabel(pm)} MVP`}>
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {m.quickWins.map(({ c, s }) => (
                  <LeaderRow key={c.name} name={c.name} value={s.effort} unit="pts" max={m.quickWins.at(-1)?.s.effort ?? 1}
                             color={T.success} title={`${s.gaps} gaps · ${s.pct}% on ${pmLabel(pm)}`} />
                ))}
              </div>
            </Panel>
            <Panel title="Heaviest lifts" subtitle={`most effort to reach ${pmLabel(pm)} MVP`}>
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {m.heaviest.map(({ c, s }) => (
                  <LeaderRow key={c.name} name={c.name} value={s.effort} unit="pts" max={m.heaviest[0]?.s.effort ?? 1}
                             color={T.accent} title={`${s.gaps} gaps · ${s.pct}% on ${pmLabel(pm)}`} />
                ))}
              </div>
            </Panel>
            <Panel title="Most open vendor questions" subtitle="needed connector support, deduplicated, all payment methods">
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {m.questions.map(({ c, n }) => (
                  <LeaderRow key={c.name} name={c.name} value={n} unit="asks" max={m.questions[0]?.n ?? 1}
                             color={T.accentViolet} title={`${n} questions for the ${titleCase(c.name)} support team`} />
                ))}
              </div>
            </Panel>
          </div>

          <Panel title="Where the numbers come from" subtitle="UCS source only — no hyperswitch data">
            <p style={{ fontSize: 11.5, color: T.textMuted, lineHeight: 1.7, margin: 0 }}>
              Every scored cell is derived from the UCS Rust source: implemented gRPC flows extracted
              from <code style={{ background: T.codeBg, padding: "1px 5px", borderRadius: 4 }}>create_all_prerequisites!</code>,{" "}
              <code style={{ background: T.codeBg, padding: "1px 5px", borderRadius: 4 }}>macro_connector_implementation!</code>{" "}
              and hand-written impls, minus everything declared under{" "}
              <code style={{ background: T.codeBg, padding: "1px 5px", borderRadius: 4 }}>not_implemented</code>/
              <code style={{ background: T.codeBg, padding: "1px 5px", borderRadius: 4 }}>not_supported</code>.
              Trait-based capabilities check the override body, because overriding is not implementing —
              two dispute-webhook overrides return <code style={{ background: T.codeBg, padding: "1px 5px", borderRadius: 4 }}>WebhooksNotImplemented</code>.{" "}
              <strong>The field probe scores nothing</strong>: it records whether a request could be
              built, disagrees with source on ~130 cells, and four connectors with permissive
              transformers falsely report supporting 103 payment methods.
            </p>
            <ProvenanceNote data={DATA} />
          </Panel>

          <div style={{ fontSize: 11, color: T.textSubtle }}>
            Derived {new Date(DATA.generatedAt).toLocaleString()} from prism{" "}
            {DATA.provenance?.commit ?? "main"} · rebuilt daily.
          </div>
        </div>
      </div>
    </SidebarLayout>
  );
}
