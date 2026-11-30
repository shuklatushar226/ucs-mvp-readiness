#!/usr/bin/env python3
"""Build mvp.json — UCS-only, source-derived connector readiness, per payment method.

Scoring comes exclusively from UCS Rust source. The field probe is carried as a
clearly-labelled secondary signal ("request buildable") and never scores
anything: it disagrees with source on ~130 cells and four connectors with
permissive transformers falsely report 103 payment methods.

Every capability is evaluated for each payment method it applies to (Card,
Apple Pay, Google Pay), so a cell is cells[capability][payment_method].

    python3 scripts/generators/mvp/build_mvp.py
    python3 scripts/generators/mvp/build_mvp.py --baselines   # print current counts
"""

from __future__ import annotations

import argparse
import datetime
import json
import re
from pathlib import Path

import detectors as D
import extract_flows as EF
import sources as S

REPO_ROOT = S.REPO_ROOT  # the UCS checkout being READ (may be a throwaway clone)

# The output belongs to THIS repo, never to REPO_ROOT. Anchoring it to the UCS
# tree meant that pointing UCS_ROOT at a clone silently wrote mvp.json into the
# clone and left the real file untouched.
DASHBOARD_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_OUT = DASHBOARD_ROOT / "src/data/mvp.json"
RUBRIC = Path(__file__).resolve().parent / "mvp-rubric.json"
PROBE = REPO_ROOT / "data" / "field_probe"

# Cell states. `connector` is "needed connector support": the source neither
# implements nor refuses the capability, so whether the processor can do it is
# unknown and has to be asked of the connector's support team.
MET, GAP, NA, CONNECTOR = "met", "gap", "na", "connector"
_STATE = {S.YES: MET, S.NO: GAP, S.NA: NA, S.UNKNOWN: CONNECTOR}
_RAW = {v: k for k, v in _STATE.items()}
DEFAULT_PMS = ["card", "applepay", "googlepay"]
# A payment method is "accepted" when the gate capability is met for it; scoring
# of the method's other cells is gated on it (see score()). On a method that is
# NOT accepted, ACCEPT_CELL is the one cell that still counts — its state equals
# the gate's there. pay_auto used to be both, which made payme (auth-only, so its
# automatic capture is a gap) look as if it took no cards.
GATE_CAP = "accepts"
ACCEPT_CELL = "pay_auto"
GATE_GROUP = "gate"


class Ctx:
    """Shared, memoised state for one evaluation of the rubric."""

    def __init__(self, rubric: dict, flows: dict, buckets: dict):
        self.flows, self.buckets = flows, buckets
        self.caps = {c["id"]: c for c in rubric["capabilities"]}
        self.connectors = S.connector_set()
        self.memo: dict = {}
        self.cap_raw: dict = {}
        self.busy: set = set()

    def once(self, key, fn):
        if key not in self.memo:
            self.memo[key] = fn()
        return self.memo[key]


def _per_connector(ctx: Ctx, combine, parts):
    return {c: combine(*[p.get(c, S.UNKNOWN) for p in parts]) for c in ctx.connectors}


def eval_sig(ctx: Ctx, sig: dict, pm: str | None) -> dict:
    """{connector: raw} for one signal, for one payment method (None = PM-independent)."""
    kind = sig["type"]
    key = (json.dumps(sig, sort_keys=True), pm)
    if key in ctx.memo:
        return ctx.memo[key]

    if kind == "flow":
        raw = S.flows_signal(ctx.flows, sig["flows"], sig.get("mode", "any"), ctx.buckets)
    elif kind == "trait":
        per = [ctx.once(("trait", m), lambda m=m: S.trait_override(m)) for m in sig["methods"]]
        mode = sig.get("mode", "any")
        raw = {}
        for c in ctx.connectors:
            hits = [p[c] == S.YES for p in per]
            raw[c] = S.YES if (all(hits) if mode == "all" else any(hits)) else S.NO
    elif kind in ("all_of", "any_of"):
        parts = [eval_sig(ctx, s, pm) for s in sig["of"]]
        raw = _per_connector(ctx, D.all_of if kind == "all_of" else D.any_of, parts)
    elif kind == "cap":
        raw = eval_cap(ctx, sig["id"]).get(pm) or {c: S.UNKNOWN for c in ctx.connectors}
    elif kind == "pm_accept":
        if pm in (None, "card"):
            raw = _per_connector(ctx, D.all_of, [
                eval_sig(ctx, {"type": "flow", "flows": ["Authorize"]}, None),
                ctx.once("card_accept", D.card_accept)])
        else:
            parts = [eval_cap(ctx, cid).get(pm) if cid in ctx.caps
                     else ctx.once(("wallet", pm, kind_), lambda k=kind_: D.wallet_token(pm, k))
                     for cid, kind_ in (("wallet_encrypted", "encrypted"), ("wallet_decrypted", "decrypted"))]
            raw = _per_connector(ctx, D.any_of, parts)
    elif kind == "capture_mode":
        raw = ctx.once(("capture", sig["mode"]), lambda: D.capture_mode(sig["mode"]))
    elif kind == "wallet_token":
        raw = ctx.once(("wallet", pm, sig["kind"]), lambda: D.wallet_token(pm, sig["kind"]))
    elif kind == "cit_mandate":
        raw = ctx.once("cit", lambda: D.cit_mandate(ctx.flows))
    elif kind == "setup_mandate_pm":
        raw = ctx.once(("setup_pm", pm), lambda: D.setup_mandate_wallet(pm))
    elif kind == "repeat_arm":
        pv = sig.get("pm_variant")
        raw = ctx.once(("repeat", sig["mandate"], pv), lambda: D.repeat_payment_arm(sig["mandate"], pv))
    elif kind == "reads_in_flow":
        raw = ctx.once(("reads_in", sig["flow"], sig["field"]),
                       lambda: D.reads_in_flow(sig["flow"], sig["field"]))
    elif kind == "reads_field":
        base = ctx.once(("reads", sig["field"], sig.get("flow")),
                        lambda: D.reads_field(sig["field"], sig.get("flow")))
        silent = _RAW.get(sig.get("silent"), {"no": S.NO, "unknown": S.UNKNOWN}.get(sig.get("silent"), S.UNKNOWN))
        raw = {c: (v if v == S.YES else silent) for c, v in base.items()}
    elif kind == "three_ds_card":
        raw = ctx.once("3ds_card", lambda: D.three_ds_card(ctx.flows))
    elif kind == "external_three_ds_card":
        raw = ctx.once("ext3ds", D.external_three_ds_card)
    elif kind == "constant":
        raw = {c: _RAW.get(sig["value"], sig["value"]) for c in ctx.connectors}
    # --- pre-PM signal types, kept so an older rubric still evaluates ----------
    elif kind == "code":
        raw = S.code_signal(sig["pattern"], sig.get("reject"))
        if sig.get("close_unknown"):
            raw = {c: (S.NO if v == S.UNKNOWN else v) for c, v in raw.items()}
    elif kind == "code_unless":
        raw = S.code_unless(sig["reject"], sig.get("accept"))
    elif kind == "field_populated":
        raw = S.field_populated(sig["field"])
    elif kind == "native_three_ds":
        raw = S.native_three_ds(ctx.flows)
    elif kind == "external_three_ds":
        raw = S.external_three_ds()
    else:
        raise ValueError(f"unknown signal type {kind!r}")

    ctx.memo[key] = raw
    return raw


def cap_pms(cap: dict) -> list:
    return cap.get("pms", DEFAULT_PMS)


def eval_cap(ctx: Ctx, cid: str) -> dict:
    """{pm: {connector: raw}} for one capability, rubric exceptions applied."""
    if cid in ctx.cap_raw:
        return ctx.cap_raw[cid]
    if cid in ctx.busy:
        raise SystemExit(f"rubric: capability {cid!r} refers to itself through `cap` signals")
    ctx.busy.add(cid)
    cap = ctx.caps[cid]
    sig = cap["signal"]
    per_pm_sig = "type" not in sig            # {"card": sig, "applepay": sig, ...}
    out = {}
    if not per_pm_sig and not cap.get("perPm", True):
        shared = eval_sig(ctx, sig, None)
        out = {pm: dict(shared) for pm in cap_pms(cap)}
    else:
        for pm in cap_pms(cap):
            s = sig.get(pm) if per_pm_sig else sig
            if s is None:
                raise SystemExit(f"rubric: {cid!r} lists {pm!r} in pms but has no signal for it")
            out[pm] = dict(eval_sig(ctx, s, pm))

    # Verified exceptions — vendor answers, processor limitations, detector
    # traps — are reviewed facts and win over the pattern. `connector` names a
    # cell as an open question explicitly; `na` is applied last.
    seen = {}
    for state in (MET, GAP, CONNECTOR, NA):
        for pm_key, names in cap.get("exceptions", {}).get(state, {}).items():
            for pm in (cap_pms(cap) if pm_key == "*" else [pm_key]):
                if pm not in out:
                    print(f"note: {cid} exception for {pm!r}, which the column does not apply to")
                    continue
                for n in names:
                    if n not in out[pm]:
                        print(f"note: {cid} exception names {n!r}, no longer in the fleet")
                        continue
                    if (n, pm) in seen and seen[(n, pm)] != state:
                        print(f"note: {cid} lists {n} under both {seen[(n, pm)]} and {state} for {pm}")
                    seen[(n, pm)] = state
                    out[pm][n] = _RAW[state]
    ctx.cap_raw[cid] = out
    ctx.busy.discard(cid)
    return out


def confidence(cap: dict, pm: str) -> str:
    c = cap.get("confidence", "proven")
    return c.get(pm, "proven") if isinstance(c, dict) else c


def is_scored(cap: dict, pm: str) -> bool:
    """Best-effort columns and the acceptance gate are shown/used, never scored."""
    return cap.get("group") != GATE_GROUP and confidence(cap, pm) != "best-effort"


def score(caps: list, cells: dict) -> dict:
    """Overall met / gaps / na / scored / effort / pct for one connector.

    Distinct work, counted once: a PM-independent column (perPm=false) once,
    a per-PM column once per payment method it applies to. A payment method the
    connector does not accept (Card on an APM-only processor, a wallet on a
    card-only one) contributes only its acceptance cell — otherwise one unbuilt
    wallet arm would surface as a dozen gaps and bury the connector in the
    queue. `connector` (needed connector support) and best-effort columns are
    excluded, exactly as unknown and best-effort were before.
    """
    gate = cells.get(GATE_CAP) or cells.get(ACCEPT_CELL, {})
    accepted = {pm: gate.get(pm) == MET for pm in DEFAULT_PMS}
    met = gap = na = effort = 0
    for cap in caps:
        pms = cap_pms(cap)
        if not cap.get("perPm", True):
            pms = pms[:1]
        for pm in pms:
            if not is_scored(cap, pm):
                continue
            if cap.get("perPm", True) and not accepted.get(pm, True) and cap["id"] != ACCEPT_CELL:
                continue
            st = cells[cap["id"]].get(pm)
            if st == MET:
                met += 1
            elif st == GAP:
                gap += 1
                effort += cap["weight"]
            elif st == NA:
                na += 1
    scored = met + gap
    return {"met": met, "gaps": gap, "na": na, "scored": scored, "effort": effort,
            "pct": round(100 * met / scored) if scored else 0}


def export_capability(c: dict) -> dict:
    """The published shape of a rubric capability.

    grace-boss/db/export_dashboard.py rebuilds this file from the database and
    must produce it byte for byte, so it uses this exact key order. Keys a
    capability lacks are omitted, which keeps an old rubric's output unchanged.
    """
    out = {k: c[k] for k in ("id", "label", "description", "weight")}
    out["short"] = c.get("short", c["label"])
    for k in ("group", "pms", "perPm", "covers", "coreGap"):
        if k in c:
            out[k] = c[k]
    out["signal"] = c["signal"]
    if "exceptions" in c:
        out["exceptions"] = c["exceptions"]
    out["confidence"] = c.get("confidence", "proven")
    return out


ROSTER = Path(__file__).resolve().parent / "creds-roster.json"


def connector_tiers() -> dict:
    """{connector: 'sandbox_tested' | 'alpha' | 'no_docs'}.

    Three sources, in precedence order:

    no_docs        the field probe reports not one `supported` result, so
                   scripts/generators/docs/generate.py skips the connector
                   entirely ("No flows found ... skipping") and no doc file is
                   ever written. Causal, not correlated.
    sandbox_tested the connector appears in the committed creds roster. The
                   operator's rule is that holding credentials means the
                   connector works, so presence is the whole test.
    alpha          everything else — no credentials.

    The roster is a committed snapshot because the nightly refresh runs in CI
    against a sparse clone and cannot see a local credentials file.
    """
    with_creds = set()
    try:
        with_creds = set(json.loads(ROSTER.read_text())["with_creds"])
    except (json.JSONDecodeError, OSError, KeyError, TypeError):
        pass  # no roster -> every connector reads as alpha, which is the safe way to be wrong

    # A connector with no `supported` result anywhere in its probe gets no docs.
    # Check every payment-method arm, not just `default`: one supported arm is
    # enough for generate.py to emit a page.
    undocumented = set()
    for f in sorted(PROBE.glob("*.json")):
        try:
            flows = json.loads(f.read_text()).get("flows")
        except (json.JSONDecodeError, OSError):
            continue
        if not isinstance(flows, dict):
            continue
        supported = any(
            (arm or {}).get("status") == "supported"
            for arms in flows.values()
            if isinstance(arms, dict)
            for arm in arms.values()
        )
        if not supported:
            undocumented.add(f.stem.replace("_", "").lower())

    out = {}
    for c in S.connector_set():
        if c.replace("_", "").lower() in undocumented:
            out[c] = "no_docs"
        elif c in with_creds:
            out[c] = "sandbox_tested"
        else:
            out[c] = "alpha"
    return out


def probe_secondary() -> dict:
    """Per-connector 'request buildable' counts. Secondary signal only.

    Probe filenames strip underscores, so `tsys_transit.rs` is
    `tsystransit.json`. Joining on the raw name silently drops three connectors.
    """
    by_norm = {}
    for f in sorted(PROBE.glob("*.json")):
        try:
            d = json.loads(f.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        if isinstance(d.get("flows"), dict):
            by_norm[f.stem.replace("_", "").lower()] = d["flows"]

    out = {}
    for c in S.connector_set():
        fl = by_norm.get(c.replace("_", "").lower())
        if fl is None:
            out[c] = None
            continue
        buildable = sum(
            1
            for v in fl.values()
            if (v.get("default") or {}).get("status") == "supported"
        )
        out[c] = {"buildableFlows": buildable, "probedFlows": len(fl)}
    return out


def assert_no_hyperswitch() -> None:
    """No signal may read the separate hyperswitch repo."""
    bad = []
    for p in Path(__file__).resolve().parent.glob("*.py"):
        for m in re.finditer(r"[\"'](/[^\"']*hyperswitch[^\"']*)[\"']", p.read_text()):
            if "hyperswitch-prism" not in m.group(1):
                bad.append(f"{p.name}: {m.group(1)}")
    if bad:
        raise SystemExit("hyperswitch paths leaked into UCS-only sources:\n  " + "\n  ".join(bad))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--baselines", action="store_true",
                    help="print each verified column's met count per payment method, for the rubric")
    args = ap.parse_args()

    assert_no_hyperswitch()
    flows = EF.extract()
    EF.assert_healthy(flows)
    # The compiler-forced three-way split; flows_signal needs the not_supported
    # bucket to tell "not built yet" from "the processor cannot do this".
    buckets = EF.partition()

    rubric = json.loads(RUBRIC.read_text())
    caps = rubric["capabilities"]
    ctx = Ctx(rubric, flows, buckets)
    raw = {cap["id"]: eval_cap(ctx, cap["id"]) for cap in caps}
    probe = probe_secondary()
    tiers = connector_tiers()
    pm_ids = [p["id"] for p in rubric.get("payment_methods", [])] or DEFAULT_PMS

    rows = []
    for c in S.connector_set():
        cells = {}
        for cap in caps:
            per = raw[cap["id"]]
            # payment-method order comes from the rubric, never from evaluation order
            cells[cap["id"]] = {pm: _STATE[per[pm][c]] for pm in pm_ids if pm in per}
        rows.append({
            "name": c,
            "tier": tiers[c],
            "cells": cells,
            "flows": flows[c],
            "probe": probe[c],
            **score(caps, cells),
        })

    rows.sort(key=lambda r: (-r["pct"], r["effort"], r["name"]))
    payload = {
        "generatedAt": datetime.datetime.now().isoformat(timespec="seconds"),
        "source": "UCS only (hyperswitch-prism). Scored from Rust source; the field probe is a secondary signal.",
        "provenance": S.git_provenance(REPO_ROOT) if hasattr(S, "git_provenance") else None,
    }
    for key, out_key in (("payment_methods", "paymentMethods"), ("groups", "groups")):
        if key in rubric:
            payload[out_key] = rubric[key]
    payload["capabilities"] = [export_capability(c) for c in caps]
    if "checklist" in rubric:
        payload["checklist"] = rubric["checklist"]
    payload["connectors"] = rows
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, indent=2) + "\n")

    # Drift guard for the arm-aware detectors, which were checked connector by
    # connector against source. Only a DROP warns: GRACE implementing
    # connectors raises these counts every week, while code that changed shape
    # under a pattern shows up as support silently vanishing.
    from collections import Counter
    counts = {cap["id"]: {pm: sum(1 for r in rows if r["cells"][cap["id"]].get(pm) == MET)
                          for pm in cap_pms(cap)} for cap in caps}
    for cap in caps:
        base = cap.get("baseline") or {}
        for pm, was in base.items():
            now = counts[cap["id"]].get(pm)
            if now is not None and was - now > max(2, round(0.1 * was)):
                print(f"warning: {cap['id']}[{pm}] met fell {was} -> {now}; re-check its detector against "
                      f"source, then refresh the baseline with --baselines")
    if args.baselines:
        print(json.dumps(counts, indent=1))

    cells_per = sum(len(cap_pms(c)) for c in caps)
    tally = Counter(st for r in rows for per in r["cells"].values() for st in per.values())
    print(f"✅ {len(rows)} connectors × {len(caps)} capabilities × {len(pm_ids)} payment methods "
          f"({cells_per} applicable cells each) → {args.out}")
    print(f"   cells: " + " · ".join(f"{k} {tally[k]}" for k in (MET, GAP, CONNECTOR, NA)))
    print(f"   at MVP: {sum(1 for r in rows if r['gaps'] == 0)} · "
          f"gaps {sum(r['gaps'] for r in rows)} · "
          f"n/a {sum(r['na'] for r in rows)} · "
          f"effort {sum(r['effort'] for r in rows)} pts")


if __name__ == "__main__":
    main()
