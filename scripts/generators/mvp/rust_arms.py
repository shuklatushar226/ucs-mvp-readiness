"""Light-weight structure for the capability detectors: match arms and flow regions.

Not a Rust parser. It answers two questions that whole-file regexes got wrong:

  * "does this arm REFUSE?" — `ApplePayPaymentData::Encrypted(_) => Err(..)` and
    `ApplePayPaymentData::Encrypted(token) => Ok(..)` both contain the variant
    name, so a pattern search scores both as support. The arm body decides.
  * "is this handled in THE RIGHT FLOW?" — worldpay maps a network transaction
    id in Authorize and refuses it in RepeatPayment. A file-wide search sees the
    Authorize arm and calls MIT-by-NTI supported.

Method: mask comments and literal contents (same length, so offsets line up with
the original text), find every `=>`, and walk brackets outwards to recover the
arm's pattern and body. Flow regions are the bodies of `impl`/`fn` items whose
header names the flow, plus one level of same-file helpers they call.
"""

from __future__ import annotations

import re
from functools import lru_cache

_IDENT_CHAR = re.compile(r"[A-Za-z0-9_]")


def mask(text: str) -> str:
    """Same-length copy with comments and string/char literal contents blanked.

    Newlines are kept so line numbers still line up for anyone debugging.
    """
    out = list(text)
    n = len(text)
    i = 0

    def blank(a: int, b: int) -> None:
        for k in range(a, min(b, n)):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        c = text[i]
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            j = n if j < 0 else j
            blank(i, j)
            i = j
        elif c == "/" and i + 1 < n and text[i + 1] == "*":
            depth, j = 1, i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif text.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            blank(i, j)
            i = j
        elif c == "r" and (i == 0 or not _IDENT_CHAR.match(text[i - 1])) and re.match(r'r#*"', text[i:i + 8]):
            hashes = len(re.match(r"r(#*)\"", text[i:]).group(1))
            close = '"' + "#" * hashes
            j = text.find(close, i + 2 + hashes)
            j = n if j < 0 else j + len(close)
            blank(i + 1, j - 1)
            i = j
        elif c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            blank(i + 1, j)
            i = j + 1
        elif c == "'":
            # char literal ('x', '\n', '\u{1F600}') versus lifetime ('a, 'static)
            m = re.match(r"'(?:\\u\{[0-9a-fA-F]+\}|\\.|[^\\'\n])'", text[i:i + 12])
            if m:
                blank(i + 1, i + m.end() - 1)
                i += m.end()
            else:
                i += 1
        else:
            i += 1
    return "".join(out)


_OPEN, _CLOSE = "([{", ")]}"


def _pattern_start(m: str, p: int) -> int:
    """Start offset of the pattern that ends at the `=>` found at `p`."""
    depth = 0
    i = p - 1
    seen = False
    while i >= 0:
        c = m[i]
        if c in ")]":
            depth += 1
        elif c == "}":
            if depth == 0 and seen:
                # Either the previous arm's block body ends here, or this closes
                # a struct pattern such as `Foo { a, .. } | Bar { .. }`. What sits
                # immediately to the RIGHT tells them apart.
                right = m[i + 1:p].lstrip()
                if not re.match(r"(?:\||=>|\)|,|if\b|@)", right):
                    return i + 1
            depth += 1
        elif c in "([{":
            if depth == 0:
                return i + 1
            depth -= 1
        elif c in ",;" and depth == 0:
            return i + 1
        elif not c.isspace():
            seen = True
        i -= 1
    return 0


def _body_end(m: str, q: int) -> int:
    """End offset (exclusive) of the arm body starting at `q` (just after `=>`)."""
    n = len(m)
    while q < n and m[q].isspace():
        q += 1
    if q < n and m[q] == "{":
        depth = 0
        for j in range(q, n):
            if m[j] == "{":
                depth += 1
            elif m[j] == "}":
                depth -= 1
                if depth == 0:
                    return j + 1
        return n
    depth = 0
    for j in range(q, n):
        c = m[j]
        if c in _OPEN:
            depth += 1
        elif c in _CLOSE:
            if depth == 0:
                return j
            depth -= 1
        elif c == "," and depth == 0:
            return j
    return n


class Source:
    """One connector's concatenated source with its mask and lazily-built arms."""

    def __init__(self, text: str):
        self.text = text
        self.masked = mask(text)
        self._arms = None
        self._fns = None

    # -- arms -----------------------------------------------------------------
    def arms(self):
        """[(pattern, body, start, end)] for every `=>` arm, in source order."""
        if self._arms is None:
            out = []
            m = self.masked
            for mo in re.finditer(r"=>", m):
                p = mo.start()
                ps = _pattern_start(m, p)
                be = _body_end(m, p + 2)
                out.append((self.text[ps:p], self.text[p + 2:be], ps, be))
            self._arms = out
        return self._arms

    def arms_matching(self, pattern_rx: re.Pattern, within=None):
        """Arms whose PATTERN matches `pattern_rx` (masked text), optionally inside spans."""
        hits = []
        for pat, body, s, e in self.arms():
            if within is not None and not any(a <= s < b for a, b in within):
                continue
            if pattern_rx.search(self.masked[s:s + len(pat)]):
                hits.append((pat, body, s, e))
        return hits

    # -- items ----------------------------------------------------------------
    def items(self):
        """[(kind, name, header, body_start, body_end)] for every impl/fn item."""
        if self._fns is None:
            out = []
            m = self.masked
            for mo in re.finditer(r"\b(impl|fn)\b", m):
                kind = mo.group(1)
                # header runs to the first `{` or `;` at bracket depth 0
                depth, j = 0, mo.end()
                while j < len(m):
                    c = m[j]
                    if c in "([<":
                        depth += 1
                    elif c in ")]>":
                        depth = max(0, depth - 1)
                    elif c == "{" and depth == 0:
                        break
                    elif c == ";" and depth == 0:
                        j = -1
                        break
                    j += 1
                if j < 0 or j >= len(m):
                    continue
                header = self.text[mo.start():j]
                # balanced body
                d, k = 0, j
                while k < len(m):
                    if m[k] == "{":
                        d += 1
                    elif m[k] == "}":
                        d -= 1
                        if d == 0:
                            break
                    k += 1
                name = ""
                if kind == "fn":
                    nm = re.match(r"fn\s+([A-Za-z_]\w*)", self.text[mo.start():j])
                    name = nm.group(1) if nm else ""
                out.append((kind, name, header, j, k + 1))
            self._fns = out
        return self._fns

    def fn_body(self, name: str):
        for kind, nm, header, s, e in self.items():
            if kind == "fn" and nm == name:
                return self.text[s:e]
        return None

    def regions(self, header_rx: re.Pattern, expand_helpers: bool = True):
        """Body spans of impl/fn items whose header matches, plus called helpers.

        One level of helper expansion: a RepeatPayment TryFrom that calls
        `build_mit_request(..)` defined in the same connector pulls that body in,
        because that is where the mandate match usually lives.
        """
        spans = [(s, e) for kind, nm, header, s, e in self.items()
                 if header_rx.search(mask(header))]
        if expand_helpers and spans:
            fns = {nm: (s, e) for kind, nm, header, s, e in self.items() if kind == "fn" and nm}
            called = set()
            for s, e in spans:
                for c in re.findall(r"\b([a-z_][a-z0-9_]*)\s*\(", self.masked[s:e]):
                    if c in fns:
                        called.add(c)
            spans += [fns[c] for c in called]
        # merge overlaps (nested fns inside impl blocks)
        spans.sort()
        merged = []
        for s, e in spans:
            if merged and s <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e))
            else:
                merged.append((s, e))
        return merged

    def region_text(self, spans) -> str:
        return "\n".join(self.text[s:e] for s, e in spans)

    def region_masked(self, spans) -> str:
        return "\n".join(self.masked[s:e] for s, e in spans)


# --- refusal classification -----------------------------------------------------

_REFUSE_HEAD = re.compile(
    r"^\s*\{?\s*(?:return\s+)?(?:Err\s*\(|Err\(|[\w:]*(?:not_supported|not_implemented|"
    r"unsupported|needs_token|wallet_decryption_required)\w*\s*\()",
    re.S,
)
_NA_WORDS = re.compile(r"NotSupported|not_supported|Unsupported|unsupported|NotAvailable|not_available")
_GAP_WORDS = re.compile(r"NotImplemented|not_implemented|unimplemented|NotYetImplemented|pending implementation")


_LINE_COMMENT = re.compile(r"//[^\n]*")
_BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.S)


def refuses(body: str) -> bool:
    """True when an arm body's first action is to return an error.

    Comments are stripped first: datatrans refuses network-transaction-id MIT
    with `=> { // Datatrans MIT can only charge ...\\n Err(NotSupported ..) }`,
    and matching the raw text read the comment, missed the Err, and scored the
    refusal as support.
    """
    return bool(_REFUSE_HEAD.match(_BLOCK_COMMENT.sub(" ", _LINE_COMMENT.sub(" ", body))))


def refusal_kind(body: str, src: Source | None = None, _depth: int = 0) -> str:
    """'na' (the processor does not support it) or 'gap' (not built yet).

    Decided by the error the body raises: IntegrationError::NotSupported /
    *_not_supported helpers mean the processor lacks it; NotImplemented means
    it is not built. A refusal that names neither (MissingRequiredField,
    InvalidWallet, ...) is treated as a gap — work outstanding, never a claim
    that the processor cannot do it.
    """
    head = body[:600]
    na, gap = _NA_WORDS.search(head), _GAP_WORDS.search(head)
    if na and (not gap or na.start() < gap.start()):
        return "na"
    if gap:
        return "gap"
    if src is not None and _depth < 1:
        for name in re.findall(r"\b([a-z_][a-z0-9_]*)\s*\(", head):
            helper = src.fn_body(name)
            if helper:
                k = refusal_kind(helper, src, _depth + 1)
                if k == "na" or _GAP_WORDS.search(helper[:600]):
                    return k
    return "gap"


@lru_cache(maxsize=None)
def compile_rx(pattern: str) -> re.Pattern:
    return re.compile(pattern)
