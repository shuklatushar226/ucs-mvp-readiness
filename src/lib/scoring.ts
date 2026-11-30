import type {
  MvpCapability,
  MvpCellState,
  MvpChecklistLine,
  MvpConfidence,
  MvpConnector,
  MvpPaymentMethod,
} from "../types/mvp";

/**
 * Per-payment-method scoring, mirroring build_mvp.py's score() so the matrix
 * and the generator never disagree about what counts.
 *
 * A payment method is accepted when ACCEPT_CAP is met for it. On a method the
 * connector does not accept, only that acceptance cell counts: a card-only
 * processor is not "20% Apple Pay ready" because its refunds work, and one
 * unbuilt wallet arm does not surface as a dozen gaps.
 */
export const ACCEPT_CAP = "pay_auto";
export const ALL_PMS: MvpPaymentMethod[] = ["card", "applepay", "googlepay"];

export function capPms(cap: MvpCapability): MvpPaymentMethod[] {
  return cap.pms ?? ALL_PMS;
}

export function appliesTo(cap: MvpCapability, pm: MvpPaymentMethod): boolean {
  return capPms(cap).includes(pm);
}

export function confidenceOf(cap: MvpCapability, pm: MvpPaymentMethod): MvpConfidence {
  const c = cap.confidence;
  return typeof c === "string" ? c : c?.[pm] ?? "proven";
}

export function isScored(cap: MvpCapability, pm: MvpPaymentMethod): boolean {
  return confidenceOf(cap, pm) !== "best-effort";
}

export function cellOf(c: MvpConnector, capId: string, pm: MvpPaymentMethod): MvpCellState | undefined {
  return c.cells[capId]?.[pm];
}

export function acceptanceOf(c: MvpConnector, pm: MvpPaymentMethod): MvpCellState | undefined {
  return cellOf(c, ACCEPT_CAP, pm);
}

export interface PmScore {
  accepted: boolean;
  /** pay_auto's state for this method — why it is or is not accepted. */
  acceptance: MvpCellState | undefined;
  met: number;
  gaps: number;
  na: number;
  /** cells needing connector support (ask the vendor), whether or not scored */
  connector: number;
  scored: number;
  effort: number;
  pct: number;
}

export function pmScore(c: MvpConnector, caps: MvpCapability[], pm: MvpPaymentMethod): PmScore {
  const acceptance = acceptanceOf(c, pm);
  const accepted = acceptance === "met";
  let met = 0, gaps = 0, na = 0, connector = 0, effort = 0;
  for (const cap of caps) {
    if (!appliesTo(cap, pm)) continue;
    if (!accepted && cap.id !== ACCEPT_CAP) continue;
    const st = cellOf(c, cap.id, pm);
    if (st === "connector") connector++;
    if (!isScored(cap, pm)) continue;
    if (st === "met") met++;
    else if (st === "gap") { gaps++; effort += cap.weight; }
    else if (st === "na") na++;
  }
  const scored = met + gaps;
  return { accepted, acceptance, met, gaps, na, connector, scored, effort, pct: scored ? Math.round((100 * met) / scored) : 0 };
}

/**
 * Several columns that must all hold, in dependency order — build_mvp.py's
 * all_of over states: n/a anywhere wins (one impossible part makes the whole
 * impossible), otherwise the first unmet part decides. Columns that do not
 * apply to the method are skipped; if none apply, the line is not applicable.
 */
export function combine(states: (MvpCellState | undefined)[]): MvpCellState | undefined {
  const present = states.filter((s): s is MvpCellState => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.includes("na")) return "na";
  return present.find((s) => s !== "met") ?? "met";
}

export function checklistCaps(line: MvpChecklistLine, pm: MvpPaymentMethod): string[] {
  return Array.isArray(line.all_of) ? line.all_of : line.all_of[pm] ?? [];
}

export function checklistState(c: MvpConnector, line: MvpChecklistLine, pm: MvpPaymentMethod) {
  return combine(checklistCaps(line, pm).map((id) => cellOf(c, id, pm)));
}

export interface SupportQuestion {
  pm?: MvpPaymentMethod;
  cap?: MvpCapability;
  text: string;
}

/**
 * Everything to ask the connector's support team, deduplicated:
 *   - a payment method whose acceptance itself needs connector support is ONE
 *     question ("do you accept Apple Pay?"), not one per column;
 *   - a payment-method-independent column (refund, void, overcapture...) is
 *     asked once, not once per method.
 */
export function supportQuestions(
  c: MvpConnector,
  caps: MvpCapability[],
  pmLabel: (pm: MvpPaymentMethod) => string,
): SupportQuestion[] {
  const out: SupportQuestion[] = [];
  const askedShared = new Set<string>();
  for (const pm of ALL_PMS) {
    const acc = acceptanceOf(c, pm);
    if (acc === undefined) continue;
    if (acc === "connector") {
      out.push({
        pm,
        text: pm === "card"
          ? `Do you accept card payments?`
          : `Do you accept ${pmLabel(pm)}? If so, as the encrypted token, the decrypted token (DPAN + cryptogram + ECI), or both?`,
      });
      continue;
    }
    if (acc !== "met") continue;
    for (const cap of caps) {
      if (!appliesTo(cap, pm) || cap.id === ACCEPT_CAP || cellOf(c, cap.id, pm) !== "connector") continue;
      if (cap.perPm === false) {
        if (askedShared.has(cap.id)) continue;
        askedShared.add(cap.id);
        out.push({ cap, text: `${cap.label}: do you support it?` });
      } else {
        out.push({ pm, cap, text: `${pmLabel(pm)} · ${cap.label}: do you support it?` });
      }
    }
  }
  return out;
}

export function supportEmail(name: string, questions: SupportQuestion[], commit?: string): string {
  const lines = questions.map((q, i) => `${i + 1}. ${q.text}`);
  return [
    `Questions for the ${name} support team`,
    `(open items from the UCS MVP readiness matrix${commit ? `, prism ${commit}` : ""} — the integration`,
    ` neither implements nor refuses these, so we need your confirmation)`,
    "",
    ...lines,
  ].join("\n");
}
