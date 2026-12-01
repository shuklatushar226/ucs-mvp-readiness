# UCS MVP Readiness

Connector × capability readiness matrix for [juspay/hyperswitch-prism][prism] (UCS),
derived from Rust source and rebuilt daily.

**Live:** https://ucs-mvp-readiness.netlify.app

- `/mvp` — the matrix: 123 connectors × 19 capabilities × 3 payment methods (Card,
  Apple Pay, Google Pay), each row tiered by whether we hold credentials
- `/mvp/metrics` — numeric rollup, per payment method

Every page has a **connector filter** (the dropdown in the page header): tick one
or more connectors and the whole page narrows to them — stat cards, chip counts
and tables, not just the rows. The pick lives in the URL
(`/mvp?connectors=adyen,stripe`), so a filtered view can be shared as a link, and
the sidebar carries it from page to page. The search box still only narrows the
table, inside whatever the filter picked.

## The columns

The 19 columns are the 24-field MVP checklist with every merge the code forces:
two fields that produce the same prism request on the same code path are one
column, because no connector can support one without the other.

| Fields | Column | Why one |
|---|---|---|
| guest · one-time (manual) | `pay_manual` | same `Authorize`; a guest payment only omits `customer.id` |
| guest · one-time (automatic) | `pay_auto` | same |
| setup-mandate non-zero CIT, manual · automatic | `cit_mandate` | an `Authorize` with `OFF_SESSION`; manual is this column and `pay_manual` |
| setup-mandate zero CIT, manual · automatic | `zero_auth_mandate` | `SetupRecurring` at $0 — nothing is captured |
| wallet hyperswitch · merchant decryption | `wallet_decrypted` | both reach prism as the same `decrypted_data` oneof |

Each column lists the payment methods it applies to; elsewhere no cell exists
and the column is hidden (wallet decryption has no Card cell, external 3DS and
network-token NTI no wallet cells). The rubric's `checklist` maps the original
24 fields back onto the columns, and every connector's drawer shows them.

Cell states: **met**, **gap** (not built — our work), **needed connector support**
(the source neither implements nor refuses it, so the connector's support team
has to be asked; each drawer lists the questions, ready to paste into an email),
and **n/a** (the processor does not support it). When a vendor answers, record it
in the rubric column's `exceptions` — `na` if they cannot, `gap` if they can.

A refusal counts only when the code names the thing refused. A generic
`_ => Err(..)` or `PaymentMethodData::Wallet(_) => Err(..)` is exhaustive-match
boilerplate, so a cell only it covers stays *needed connector support*. A
guarded arm (`Pattern if cond => Err`) refuses only its sub-case.

Whether a connector takes a payment method at all is a hidden gate (`accepts`),
not a column: on a method it does not take, only its one-time-payment cell
counts. Where a connector always sends the same capture mode (payme and juspay
are auth-only; four APM processors are sale-only), the capture columns say so.

**Overcapture is blocked in prism core**: the Authorize proto has no overcapture
field, so no connector can request it yet. It is the last column, marked, and
not scored.

## Where the numbers come from

Everything is read out of the UCS Rust source. Nothing is hand-maintained, and
nothing is read from the separate `hyperswitch` repo — UCS and hyperswitch have
different connector implementations, so a hyperswitch capability says nothing
about the UCS connector of the same name. `build_mvp.py` asserts this.

The backbone is `ConnectorServiceTrait`, which has **no default methods**. The
compiler therefore forces every connector into exactly one of three buckets per
flow — implemented, `not_implemented:`, or `not_supported:` — and those buckets
must account for the entire fleet. `extract_flows.py` asserts that they do, which
is what caught the fleet growing 108 → 113 → 119 without anyone noticing.

Columns are `proven` (a compiler-enforced flow declaration or trait override),
`verified` (an arm-aware detector in `detectors.py` that reads the match arm's
BODY — `Encrypted(_) => Err(..)` is a refusal, not support — and looks for MIT
arms only inside the RepeatPayment request path; checked connector by connector,
with a `baseline` per column so a sudden drop prints a warning), or
`best-effort` (shown, not scored). Proven and verified columns are scored. A
payment method the connector does not accept counts only through its
acceptance cell, so a card-only processor is not partly "Apple Pay ready".

The field probe (`data/field_probe/`) is deliberately **not** a scoring source. It
records whether a request could be *built*, not whether the processor accepts it —
four connectors with permissive builders falsely probe as supporting 103 payment
methods.

## Refresh — how the data updates itself

The data is regenerated on the batch machine by [grace-boss][gb], not by a
GitHub workflow (the old `refresh.yml` is gone):

| When | What runs |
|---|---|
| `grace-catalog.timer`, 04:00 and 16:00 (≤5 min jitter; `Persistent=true` catches up a missed run after downtime; lingering keeps it running logged-out) | 1. fast-forward this checkout and grace-boss (`ExecStartPre … pull --ff-only`), so rubric edits merged on GitHub are used by the very next run · 2. `catalog_refresh.py` fast-forwards a sparse prism clone to `main`, runs `build_mvp.py`, and upserts the derived columns into postgres (operator columns — creds, docs, prod, pipeline — are never touched) · 3. `export_dashboard.py --push` rebuilds `src/data/mvp.json` from the database and commits **only if it changed** (`generatedAt` alone never commits) |
| `grace-tracker.timer`, every 10 minutes | the PR tracker (`src/data/tracker.json`), same change-only commit |
| any push to `main` | `.github/workflows/deploy.yml` builds and deploys to Netlify (secrets `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID`; never on `pull_request`) |

So a connector change merged into prism `main` reaches the site within one
catalog run plus a deploy. A vendor's answer is recorded in the rubric's
`exceptions`; once merged here, the next run uses it. To refresh now, on the
batch machine: `systemctl --user start grace-catalog.service`.

[gb]: https://github.com/shuklatushar226/grace-boss

## Local development

```bash
npm install
npm run dev                                   # serves the committed data

UCS_ROOT=/path/to/hyperswitch-prism npm run refresh   # regenerate from a checkout
npm run build                                 # tsc -b && vite build -> dist/
```

`UCS_ROOT` selects the UCS checkout to read; it defaults to this repo's parent,
which is only useful if you dropped it inside a prism tree. Output always goes to
this repo's `src/data/mvp.json`, never into `UCS_ROOT`.

[prism]: https://github.com/juspay/hyperswitch-prism
