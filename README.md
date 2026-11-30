# UCS MVP Readiness

Connector × capability readiness matrix for [juspay/hyperswitch-prism][prism] (UCS),
derived from Rust source and rebuilt daily.

**Live:** https://ucs-mvp-readiness.netlify.app

- `/mvp` — the matrix: 123 connectors × 19 capabilities × 3 payment methods (Card,
  Apple Pay, Google Pay), each row tiered by whether we hold credentials
- `/mvp/metrics` — numeric rollup, per payment method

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

**Overcapture is blocked in prism core**: the Authorize proto has no overcapture
field, so no connector can request it yet. The column is marked and not scored.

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

## Refresh

`.github/workflows/refresh.yml` runs daily at 03:17 UTC:

1. sparse-clones prism `main` (~25 MB of the ~160 MB repo),
2. regenerates `src/data/mvp.json`,
3. commits **only if the data moved** — `generatedAt` changes every run, so the
   comparison deliberately ignores it, otherwise the site would rebuild daily
   whether or not anything changed,
4. builds and deploys to Netlify.

The commit doubles as the repository activity that stops GitHub disabling the
schedule after 60 days idle. prism is public, so the clone needs no credentials.

The deploy uses two repo secrets, `NETLIFY_AUTH_TOKEN` and `NETLIFY_SITE_ID`,
rather than a Netlify↔GitHub link — that avoids the one-time UI authorization
and keeps the build on GitHub's runners. The workflow triggers on `schedule` and
`workflow_dispatch` only, never `pull_request`, so a fork PR can never reach
those secrets. If you would rather hold no token here, link the repo in the
Netlify UI instead and delete the last three steps; `netlify.toml` already
carries the build settings.

To run it by hand: **Actions → Refresh MVP data from prism main → Run workflow**.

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
