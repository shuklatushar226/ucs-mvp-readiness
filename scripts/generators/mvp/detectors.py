"""Arm-aware, flow-scoped capability detectors for the per-payment-method matrix.

Every detector returns {connector: YES | NO | NA | UNKNOWN}, the same four raw
values sources.py uses:

  YES      the source implements it
  NO       not built: a NotImplemented refusal, or a known trap      -> gap
  NA       the processor does not support it: NotSupported refusal  -> na
  UNKNOWN  the source neither implements nor refuses it             -> "needed
           connector support": nobody has recorded whether the processor can,
           so the connector's support team has to be asked

Same hard rule as sources.py: only UCS (hyperswitch-prism) source is read.

Production code only. test.rs fixtures carry JSON such as `"cavv": "..."` and
whole wallet payloads, and matching those scored connectors on capabilities
their real code never touches.
"""

from __future__ import annotations

import re
from functools import lru_cache

import sources as S
from rust_arms import Source, compile_rx, refusal_kind, refuses

YES, NO, UNKNOWN, NA = S.YES, S.NO, S.UNKNOWN, S.NA

_TEST_FILE = re.compile(r"(?:^|/)(?:tests?|\w+_tests?)\.rs$|/tests?/")


@lru_cache(maxsize=None)
def src(name: str) -> Source:
    parts = []
    top = S.CONNECTORS / f"{name}.rs"
    if top.is_file():
        parts.append(top.read_text(errors="ignore"))
    sub = S.CONNECTORS / name
    if sub.is_dir():
        for f in sorted(sub.rglob("*.rs")):
            rel = f.relative_to(S.CONNECTORS).as_posix()
            if not _TEST_FILE.search(rel):
                parts.append(f.read_text(errors="ignore"))
    return Source("\n".join(parts))


# --- combinators -----------------------------------------------------------------

def any_of(*vals: str) -> str:
    """Supported through any route: YES beats NO beats UNKNOWN beats NA."""
    for v in (YES, NO, UNKNOWN):
        if v in vals:
            return v
    return NA


def all_of(*vals: str) -> str:
    """Every precondition, in dependency order.

    NA anywhere wins (one impossible part makes the whole impossible); otherwise
    the FIRST unmet part decides. Order matters: for "manual capture on Apple
    Pay" an unknown Apple Pay acceptance is the real question, and a missing
    manual-capture mapping on a connector that never built Capture is the gap
    that Capture already reports.
    """
    if NA in vals:
        return NA
    for v in vals:
        if v != YES:
            return v
    return YES


def _combine_refusals(kinds) -> str:
    """Several refusals: any 'gap' means work is possible somewhere -> NO."""
    return NO if "gap" in kinds else NA


# --- regions ---------------------------------------------------------------------

# Matched against impl/fn HEADERS. Substrings, not words: the request types are
# named after the flow (`SaferpayCaptureRequest`, `XRepeatPaymentRequest`), and a
# word-bounded `Capture` missed saferpay's and globalpayments_heartland's capture
# bodies, both of which do send `capture_money`.
FLOW_HEADER = {
    # `Authorize(?!d)`, not `Authorize\b`: nmi builds its request in
    # `fn try_from(data: &NmiAuthorizeRouterData<T>)`, and a word boundary missed
    # every such alias (and with it nmi's CIT handling)
    "Authorize": r"Authorize(?!d)|PaymentsAuthorizeData|(?i:authoriz(?:e|ation)_request)",
    "RepeatPayment": r"RepeatPayment|(?i:repeat_payment)",
    "SetupMandate": r"SetupMandate|(?i:setup_mandate)",
    "Capture": r"(?i:captur)",
    "Refund": r"(?i:refund)",
}


def region(name: str, flow: str):
    s = src(name)
    return s.regions(compile_rx(FLOW_HEADER[flow]))


# --- arm classification ------------------------------------------------------------

# A body made only of literals and paths — `None`, `(None, None)`,
# `Some(TesouroWalletType::ApplePay)` — reads metadata off the variant; it
# neither uses nor refuses the payment data. tesouro has three such
# `Encrypted(_)` arms and refuses the encrypted token in the one that builds
# the request.
_TRIVIAL_TOKEN = re.compile(r"[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*|\d+|\S")
_TRIVIAL_WORDS = {"None", "true", "false", "Ok", "Some", "(", ")", "{", "}", ","}


# an arm guard: the `if` of `Pattern if cond =>`, in the masked pattern text
_GUARD = re.compile(r"\bif\b")


def _is_trivial(body: str) -> bool:
    """Linear token check (a nested-quantifier regex backtracked for minutes).

    Bare identifiers are NOT trivial: `Decrypted(d) => d` returns the token.
    Only literals and `Enum::Variant` paths are.
    """
    for tok in _TRIVIAL_TOKEN.findall(body):
        if tok in _TRIVIAL_WORDS or tok.isdigit() or "::" in tok:
            continue
        return False
    return True


def _arm_verdicts(s: Source, pattern_rx: re.Pattern, within=None, need_binding_rx: re.Pattern | None = None,
                  uses_rx: re.Pattern | None = None):
    """(accepted, [refusal kinds]) over arms whose pattern matches.

    need_binding_rx: for token-form arms, an `Encrypted(_)` arm that does not
    refuse only counts as support if its body still reaches the token
    (`uses_rx`, e.g. a getter); a named binding is enough on its own.

    A GUARDED refusal (`Variant(x) if <cond> => Err(..)`) refuses a sub-case,
    not the variant: authorizedotnet's SetupMandate refuses Apple Pay only
    `if` the token is decrypted, and saves the encrypted one through the next
    arm. Counting it scored $0 mandate setup on Apple Pay as unsupported.
    """
    accepted, kinds = False, []
    for pat, body, st, _ in s.arms_matching(pattern_rx, within):
        if refuses(body):
            if not _GUARD.search(s.masked[st:st + len(pat)]):
                kinds.append(refusal_kind(body, s))
            continue
        if _is_trivial(body):
            continue
        if need_binding_rx is not None and need_binding_rx.search(pat):
            if not (uses_rx and uses_rx.search(body)):
                continue
        accepted = True
    return accepted, kinds


def _text_matches(s: Source, rx: re.Pattern):
    """Matches against the ORIGINAL text (string arguments such as
    `get_wallet_token_as_json("Apple Pay")` are blanked in the mask) that do
    not start inside a comment or a string."""
    for mo in rx.finditer(s.text):
        if s.masked[mo.start()] == s.text[mo.start()]:
            yield mo


def _bindings(s: Source, variant_rx: str, within=None) -> bool:
    """`if let <variant>(..) =` / `let <variant>(..) = .. else` — an accepting use."""
    rx = compile_rx(rf"\b(?:if\s+let|let)\s+(?:Some\()?\s*(?:[\w:]*::)?(?:{variant_rx})\s*\(")
    text = s.masked if within is None else s.region_masked(within)
    return bool(rx.search(text))


def _let_else_refusals(s: Source, variant_rx: str):
    """`let <variant>(x) = .. else { return Err(..) }` refuses every OTHER variant."""
    kinds = []
    rx = compile_rx(rf"\blet\s+(?:[\w:]*::)?(?:{variant_rx})\s*\([^)]*\)\s*=[^;{{]*?\belse\s*\{{")
    for mo in rx.finditer(s.masked):
        body = s.text[mo.end() - 1: mo.end() + 600]
        if refuses(body):
            kinds.append(refusal_kind(body, s))
    return kinds


def variant_support(name: str, variant_rx: str, within=None, extra_accept: str | None = None) -> str:
    """Does the connector take the arm for `variant_rx`, refuse it, or never mention it?"""
    s = src(name)
    rx = compile_rx(rf"(?:^|[^\w])(?:[\w:]*::)?(?:{variant_rx})\b")
    accepted, kinds = _arm_verdicts(s, rx, within)
    if not accepted and _bindings(s, variant_rx, within):
        accepted = True
    if not accepted and extra_accept:
        text = s.masked if within is None else s.region_masked(within)
        accepted = bool(compile_rx(extra_accept).search(text))
    if accepted:
        return YES
    if kinds:
        return _combine_refusals(kinds)
    return UNKNOWN


# --- payment-method acceptance --------------------------------------------------------

CARD_VARIANT = r"PaymentMethodData::Card(?=\s*\()"
WALLET_VARIANT = {
    "applepay": r"WalletData(?:PaymentMethod)?::ApplePay(?=\s*[(|,=)])",
    "googlepay": r"WalletData(?:PaymentMethod)?::GooglePay(?=\s*[(|,=)])",
}

WALLET_TOKEN = {
    "applepay": {
        "encrypted": r"ApplePayPaymentData::Encrypted",
        "decrypted": r"ApplePayPaymentData::Decrypted",
        # getters that only succeed for that token form
        "encrypted_get": r"get_encrypted_apple_pay_payment_data_(?:mandatory|optional)\s*\(|"
                         r"get_applepay_decoded_payment_data\s*\(|"
                         r"get_wallet_token(?:_as_json)?(?:::<[^>]*>)?\s*\([^)]{0,80}?\"Apple",
        "decrypted_get": r"get_decrypted_apple_pay_payment_data_(?:mandatory|optional)\s*\(",
    },
    "googlepay": {
        "encrypted": r"GpayTokenizationData::Encrypted",
        "decrypted": r"GpayTokenizationData::Decrypted",
        "encrypted_get": r"get_encrypted_google_pay_(?:payment_data_mandatory|token)\s*\(|"
                         r"get_encrypted_token_type\s*\(|"
                         r"get_wallet_token(?:_as_json)?(?:::<[^>]*>)?\s*\([^)]{0,80}?\"Google",
        "decrypted_get": None,
    },
}
# generic helpers that read the ENCRYPTED token of whichever wallet they are given
_GENERIC_ENCRYPTED_GET = (r"(?:\.|::)get_wallet_token(?:_as_json)?(?:::<[^>]*>)?\s*\(|(?:\.|::)get_encoded_wallet_token\s*\(|"
                          r"get_applepay_decoded_payment_data\s*\(|get_encrypted_google_pay_token\s*\(")


def card_accept() -> dict:
    out = {}
    for c in S.connector_set():
        out[c] = variant_support(c, CARD_VARIANT)
    return out


def wallet_mentioned(name: str, wallet: str) -> str:
    return variant_support(name, WALLET_VARIANT[wallet])


def _getter_verdicts(s: Source, getter_rx: str):
    """Getter calls: accepted unless immediately used to refuse (`.is_some() {return Err`)."""
    accepted, kinds = False, []
    for mo in _text_matches(s, compile_rx(getter_rx)):
        tail = s.masked[mo.end(): mo.end() + 220]
        m = re.match(r"[^;{]*?\)?\s*(?:\.is_some\(\)|\.is_ok\(\))\s*\{\s*(?=return\s+Err)", tail)
        if m:
            kinds.append(refusal_kind(s.text[mo.end() + m.end(): mo.end() + m.end() + 600], s))
        else:
            accepted = True
    return accepted, kinds


# bluesnap: `serde_json::to_string(&apple_pay_data.payment_data)` forwards the
# whole token to the processor without matching on its form.
_FORWARD_TOKEN = re.compile(
    r"serde_json::to_(?:string|value|vec)\s*\(\s*&?[\w.]*\.(?:payment_data|tokenization_data)\b"
)


def _wallet_arm_bodies(s: Source, wallet: str):
    """Bodies of the wallet's accepting arms, plus one level of same-file helpers
    they call — nexinets hands `applepay_data` to `get_applepay_details(..)`."""
    rx = compile_rx(rf"(?:^|[^\w])(?:[\w:]*::)?(?:{WALLET_VARIANT[wallet]})\b")
    bodies = [b for p, b, _, _ in s.arms_matching(rx) if not refuses(b)]
    helpers = []
    for b in bodies:
        for name in set(re.findall(r"\b([a-z_][a-z0-9_]*)\s*\(", b)):
            h = s.fn_body(name)
            if h:
                helpers.append(h)
    return bodies + helpers


def wallet_token(wallet: str, kind: str) -> dict:
    """{connector: raw} — does the connector take this wallet's `kind` token form?

    kind 'encrypted' = connector (processor-side) decryption: the encrypted blob
    is forwarded, or tokenized first (checkout's Tokenize flow takes the blob,
    its Authorize refuses it — the accepting arm wins).
    kind 'decrypted' = DPAN + cryptogram + ECI, whoever decrypted it (HS or the
    merchant): prism receives the same `decrypted_data` oneof either way.
    """
    spec = WALLET_TOKEN[wallet]
    other = "decrypted" if kind == "encrypted" else "encrypted"
    out = {}
    for c in S.connector_set():
        s = src(c)
        mention = wallet_mentioned(c, wallet)
        if mention in (NO, NA):
            out[c] = mention          # the whole wallet is refused
            continue
        uses = compile_rx("|".join(x for x in (spec.get(f"{kind}_get"), _GENERIC_ENCRYPTED_GET
                                                if kind == "encrypted" else None) if x))
        accepted, kinds = _arm_verdicts(
            s, compile_rx(rf"(?:[\w:]*::)?{spec[kind]}\b"),
            need_binding_rx=compile_rx(rf"{spec[kind]}\s*\(\s*(?:_|\.\.)\s*\)"),
            uses_rx=uses,
        )
        if not accepted and _bindings(s, spec[kind]):
            accepted = True
        if spec.get(f"{kind}_get"):
            a, k = _getter_verdicts(s, spec[f"{kind}_get"])
            accepted, kinds = accepted or a, kinds + k
        # a `let <other>(x) = .. else { return Err }` refuses this kind
        kinds += _let_else_refusals(s, spec[other])
        # a mandatory getter for the OTHER kind refuses this one implicitly
        if spec.get(f"{other}_get"):
            for mo in _text_matches(s, compile_rx(spec[f"{other}_get"])):
                if "mandatory" in s.text[mo.start():mo.end()]:
                    kinds.append("gap")
        if not accepted and kind == "encrypted" and mention == YES:
            bodies = _wallet_arm_bodies(s, wallet)
            if any(_FORWARD_TOKEN.search(b) or compile_rx(_GENERIC_ENCRYPTED_GET).search(b) for b in bodies):
                accepted = True
        if accepted:
            out[c] = YES
        elif kinds:
            out[c] = _combine_refusals(kinds)
        else:
            out[c] = UNKNOWN
    return out


# --- capture method -----------------------------------------------------------------

_MANUAL_ARM = r"CaptureMethod::Manual(?!Multiple)\b"
_AUTO_ARM = r"CaptureMethod::Automatic\b|CaptureMethod::SequentialAutomatic\b"
_READS_CAPTURE = re.compile(
    r"is_auto_capture\s*\(|is_manual_capture\s*\(|CaptureMethod::Manual\b|"
    r"\.capture_method\b|get_capture_method\s*\("
)
_IF_REFUSE = r"if\s+(!?)\s*[\w.&()?\s]*?{call}\s*\(\s*\)\s*\??\s*\{{\s*return\s+Err\s*\("


def capture_mode(mode: str) -> dict:
    """{connector: raw} — is `mode` ('manual' | 'automatic') honoured in Authorize?

    manual: YES when the authorize path reads the capture method (an
    is_auto_capture() branch or a Manual arm) and does not refuse Manual. A
    connector with Capture built that never reads the flag sends every
    authorization one way (payme hardcodes "authorize", juspay auto_capture:
    false) — scored NO, the flag is ignored.
    automatic: YES unless Automatic is refused; UCS defaults to Automatic, so
    acceptance is the absence of a refusal.
    """
    arm_rx = compile_rx(_MANUAL_ARM if mode == "manual" else _AUTO_ARM)
    if_rx = compile_rx(_IF_REFUSE.format(call="is_auto_capture"))
    out = {}
    for c in S.connector_set():
        s = src(c)
        kinds = [refusal_kind(b, s) for p, b, _, _ in s.arms_matching(arm_rx) if refuses(b)]
        for mo in if_rx.finditer(s.masked):
            negated = mo.group(1) == "!"
            # `if !is_auto_capture() { return Err }` refuses manual; without `!` refuses auto
            if (mode == "manual") == negated:
                kinds.append(refusal_kind(s.text[mo.end() - 4: mo.end() + 600], s))
        accepted_arm = any(not refuses(b) for p, b, _, _ in s.arms_matching(arm_rx))
        if mode == "manual":
            if accepted_arm or (_READS_CAPTURE.search(s.masked) and not kinds):
                out[c] = YES
            elif kinds:
                out[c] = _combine_refusals(kinds)
            else:
                out[c] = NO
        else:
            out[c] = YES if accepted_arm or not kinds else _combine_refusals(kinds)
    return out


# --- mandates -------------------------------------------------------------------------

# setup_mandate_details is how HS's `mandate_data` arrives; noon stores the
# card only when it is present, and reading only OffSession scored it a gap.
_CIT_READ = re.compile(
    r"is_customer_initiated_mandate_payment\s*\(|is_mandate_payment\s*\(|"
    r"FutureUsage::OffSession|\.setup_future_usage\b|\.off_session\b|\.setup_mandate_details\b"
)


def cit_mandate(flows: dict) -> dict:
    """Non-zero CIT that stores the credential, in Authorize.

    YES: the authorize path reads OffSession / the CIT-mandate helpers AND some
    response returns a mandate reference or network transaction id.
    Otherwise NO when the processor demonstrably stores credentials (SetupMandate
    or RepeatPayment is built — the capability exists, this path is unbuilt),
    else UNKNOWN: nothing says whether the processor can.
    """
    returns = S.field_populated("mandate_reference")
    ntid = S.field_populated("network_txn_id")
    out = {}
    for c in S.connector_set():
        s = src(c)
        auth = region(c, "Authorize")
        reads = bool(_CIT_READ.search(s.region_masked(auth) if auth else s.masked))
        if "Authorize" not in flows.get(c, []):
            out[c] = NO
        elif reads and (returns.get(c) == YES or ntid.get(c) == YES):
            out[c] = YES
        elif {"SetupMandate", "RepeatPayment"} & set(flows.get(c, [])):
            out[c] = NO
        else:
            out[c] = UNKNOWN
    return out


# `PaymentMethodData::Wallet(wallet_data) => <handler>(wallet_data)`: the whole
# wallet family handed on to a builder, with a named binding (not `_`).
_WALLET_FAMILY_BINDING = re.compile(r"PaymentMethodData::Wallet\s*\(\s*[a-z_]\w*\s*\)")


def setup_mandate_wallet(wallet: str) -> dict:
    """$0 SetupMandate for this wallet, inside the SetupMandate request path.

    YES on an arm naming the wallet, or when the path hands the whole wallet
    family to a builder (`Wallet(w) => PaymentDetails::try_from(w)?`, as
    authorizedotnet does) for a wallet the connector takes elsewhere — unless
    an UNGUARDED arm on the path refuses that wallet by name (bankofamerica's
    SetupMandate lists ApplePay | GooglePay => NotImplemented). A generic
    `Wallet(_) => Err` is boilerplate that never names the wallet, so it is
    not read as an answer either way.
    """
    tokens = {k: wallet_token(wallet, k) for k in ("encrypted", "decrypted")}
    named = compile_rx(rf"(?:^|[^\w])(?:[\w:]*::)?(?:{WALLET_VARIANT[wallet]})\b")
    out = {}
    for c in S.connector_set():
        spans = region(c, "SetupMandate")
        if not spans:
            out[c] = UNKNOWN
            continue
        v = variant_support(c, WALLET_VARIANT[wallet], within=spans)
        if v != YES:
            s = src(c)
            unguarded = lambda p, st: not _GUARD.search(s.masked[st:st + len(p)])
            refused_by_name = any(refuses(b) and unguarded(p, st)
                                  for p, b, st, _ in s.arms_matching(named, spans))
            delegates = any(not refuses(b) and unguarded(p, st)
                            for p, b, st, _ in s.arms_matching(_WALLET_FAMILY_BINDING, spans))
            taken = YES in (tokens["encrypted"][c], tokens["decrypted"][c])
            if delegates and taken and not refused_by_name:
                v = YES
        # silent inside a built SetupMandate path: the builder's catch-all
        # refuses everything it does not list, so it is unbuilt work
        out[c] = NO if v == UNKNOWN else v
    return out


_MANDATE = {
    "cmi": r"MandateReferenceId::ConnectorMandateId",
    "nti": r"MandateReferenceId::NetworkMandateId",
    "nt_nti": r"MandateReferenceId::NetworkTokenWithNTI",
}
_MIT_PM = {
    "card_nti": r"PaymentMethodData::CardDetailsForNetworkTransactionId",
    "wallet_nti": r"PaymentMethodData::DecryptedWalletTokenDetailsForNetworkTransactionId",
    "network_token": r"PaymentMethodData::NetworkToken",
}


def repeat_payment_arm(mandate: str, pm_variant: str | None = None) -> dict:
    """RepeatPayment handles this mandate reference (and the payment-method arm HS
    pairs with it) — looked for inside the RepeatPayment request path only.

    Silent is UNKNOWN, not NO: a RepeatPayment that only replays the processor's
    own token says nothing about whether the processor accepts a network
    transaction id from elsewhere.
    """
    out = {}
    for c in S.connector_set():
        spans = region(c, "RepeatPayment")
        if not spans:
            out[c] = UNKNOWN
            continue
        m = variant_support(c, _MANDATE[mandate], within=spans,
                            extra_accept=(r"\bconnector_mandate_id\s*\(|get_connector_mandate_id\s*\("
                                          if mandate == "cmi" else None))
        if pm_variant is None or m != YES:
            # Inside a built RepeatPayment, connector-mandate replay is the
            # baseline MIT path; not handling it is unbuilt work, not a
            # question for the processor (peachpayments never reads
            # mandate_reference at all).
            out[c] = NO if (mandate == "cmi" and m == UNKNOWN) else m
            continue
        p = variant_support(c, _MIT_PM[pm_variant], within=spans)
        # The mandate arm is handled but the payment-method arm HS pairs with it
        # is not (shift4 takes NetworkMandateId only with a raw Card; tsys binds
        # the NTI and drops it): the processor evidently does MIT by NTI, so the
        # missing piece is ours — a gap, not an open question.
        out[c] = NO if p == UNKNOWN else p
    return out


# --- after-authorization reads -----------------------------------------------------------

def reads_in_flow(flow: str, field_rx: str) -> dict:
    """The flow's request path reads `field_rx` (e.g. capture_money for partial capture)."""
    rx = compile_rx(field_rx)
    out = {}
    for c in S.connector_set():
        spans = region(c, flow)
        if not spans:
            out[c] = UNKNOWN
            continue
        out[c] = YES if rx.search(src(c).region_masked(spans)) else NO
    return out


def reads_field(field_rx: str, flow: str | None = None) -> dict:
    """The field is read anywhere (or within `flow`'s path); silent is UNKNOWN."""
    rx = compile_rx(field_rx)
    out = {}
    for c in S.connector_set():
        s = src(c)
        text = s.masked if flow is None else s.region_masked(region(c, flow))
        out[c] = YES if rx.search(text) else UNKNOWN
    return out


# --- 3DS --------------------------------------------------------------------------------

_THREE_DS_INLINE = re.compile(r"AuthenticationType::ThreeDs\b|\.is_three_ds\s*\(")
_REDIRECT = re.compile(r"RedirectForm::|redirection_data\s*:\s*(?:Some|redirect)")


def three_ds_card(flows: dict) -> dict:
    """Card 3DS: prism's 3DS flows with real protocol artifacts (native_three_ds),
    OR 3DS run inside Authorize — the auth type mapped to the processor's 3DS flag
    and a redirect returned. Refused: `if .. is_three_ds() { return Err(..) }`."""
    native = S.native_three_ds(flows)
    # three refusal idioms: `if ..is_three_ds() { return Err }` (bankofamerica),
    # the same without `return` (fiserv), and `auth_type == ..ThreeDs { Err }`
    # (tesouro, jpmorgan)
    # Any `if` whose condition asks for 3DS and whose block returns Err —
    # including conjunctions: zift refuses `if is_three_ds() &&
    # authentication_data.is_none()` (native 3DS) while doing external 3DS.
    # A negated test (`if !..is_three_ds()`) refuses the opposite and is skipped.
    if_rx = compile_rx(r"\bif\s+(?P<cond>[^{;]*?)\{\s*(?:return\s+)?Err\s*\(")
    asks_3ds = compile_rx(r"(?<![!\w])(?:[\w.()&]*\.)?is_three_ds\s*\(\s*\)|==\s*(?:[\w:]*::)?AuthenticationType::ThreeDs")
    negated = compile_rx(r"!\s*(?:[\w.()&]*\.)?is_three_ds\s*\(")
    arm_rx = compile_rx(r"AuthenticationType::ThreeDs\b")
    out = {}
    for c in S.connector_set():
        s = src(c)
        if native.get(c) == YES:
            out[c] = YES
            continue
        kinds = [refusal_kind(s.text[mo.end() - 4: mo.end() + 600], s) for mo in if_rx.finditer(s.masked)
                 if asks_3ds.search(mo.group("cond")) and not negated.search(mo.group("cond"))]
        kinds += [refusal_kind(b, s) for p, b, _, _ in s.arms_matching(arm_rx) if refuses(b)]
        maps_flag = any(not refuses(b) for p, b, _, _ in s.arms_matching(arm_rx))
        uses = bool(_THREE_DS_INLINE.search(s.masked))
        redirects = bool(_REDIRECT.search(s.masked))
        if uses and redirects and (maps_flag or not kinds):
            out[c] = YES
        elif kinds:
            out[c] = _combine_refusals(kinds)
        elif maps_flag:
            # powertranz: ThreeDs => Some(true) is sent, but every response sets
            # redirection_data: None, so a challenge can never be completed —
            # the processor does 3DS, the redirect handling is unbuilt.
            out[c] = NO
        else:
            out[c] = UNKNOWN
    return out


# an arm for some other payment method (NetworkToken, BankRedirect, ...): a
# refusal there is not a statement about raw cards
_NON_CARD_PM = re.compile(r"PaymentMethodData::(?!Card\s*\()\w+")


def external_three_ds_card() -> dict:
    """Consumes an externally-run 3DS result: `request.authentication_data` read AND
    its cavv / eci / ds-transaction id mapped. Refused: `authentication_data.is_some()`
    guarding a `return Err`."""
    read = compile_rx(r"request\s*\.\s*authentication_data\b")
    # cavv / eci are what an externally authenticated payment must carry.
    # threeds_server_transaction_id is NOT evidence: redsys reads it for its own
    # native 3DS session and drops an external cavv/eci entirely.
    fields = compile_rx(r"\.\s*(?:cavv|eci)\b")
    refuse = compile_rx(r"authentication_data\s*\.\s*(?:is_some|as_ref\(\)\s*\.\s*is_some)\s*\(\s*\)\s*\{\s*(?:return\s+)?Err\s*\(")
    out = {}
    for c in S.connector_set():
        s = src(c)
        # This column is Card only. A refusal inside wallet code (jpmorgan's
        # `fn from_decrypted_wallet`, an `ApplePay | GooglePay if .. is_some()`
        # arm) or another payment method's arm (jpmorgan's NetworkToken arm)
        # says nothing about cards.
        wallet_spans = [(st, en) for kind, nm, hdr, st, en in s.items() if kind == "fn" and "wallet" in nm]
        wallet_spans += [(st, en) for pat, b, st, en in s.arms()
                         if "Wallet" in pat or _NON_CARD_PM.search(pat)]
        kinds = [refusal_kind(s.text[mo.end() - 4: mo.end() + 600], s) for mo in refuse.finditer(s.masked)
                 if not any(a <= mo.start() < b for a, b in wallet_spans)]
        if read.search(s.masked) and fields.search(s.masked) and not kinds:
            out[c] = YES
        elif kinds:
            out[c] = _combine_refusals(kinds)
        else:
            out[c] = UNKNOWN
    return out
