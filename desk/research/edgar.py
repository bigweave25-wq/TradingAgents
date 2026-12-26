"""SEC EDGAR, read only: GET requests to www.sec.gov and data.sec.gov, and nothing else.

The SEC asks every automated client to identify itself and to stay under ten requests a second. The
User-Agent carries the contact address from the SEC_CONTACT_EMAIL secret if one is set (it is only ever put
in that header: never printed or logged); without it a generic client name is sent. Errors carry the HTTP
status and nothing from the response body.
"""

from __future__ import annotations

import io
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from typing import Callable

HOSTS = {"www.sec.gov", "data.sec.gov"}


class EdgarError(Exception):
    pass


class Client:
    def __init__(self, contact: str = "", opener: Callable[..., object] | None = None,
                 sleep: Callable[[float], None] = time.sleep, pace: float = 0.15) -> None:
        agent = "TradingAgentsResearch" + (f" {contact}" if contact else "")
        self._headers = {"User-Agent": agent, "Accept-Encoding": "identity"}
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep
        self._pace = pace
        self.requests = 0

    @classmethod
    def from_env(cls, **kw) -> "Client":
        return cls(os.environ.get("SEC_CONTACT_EMAIL", "").strip(), **kw)

    def get(self, url: str) -> str:
        return self.raw(url).decode("utf-8", "replace")

    def raw(self, url: str) -> bytes:
        if urllib.parse.urlparse(url).hostname not in HOSTS:  # belt and braces: the SEC's own hosts only
            raise EdgarError("refusing a request to another host")
        last = 0
        for attempt in range(5):
            self._sleep(self._pace)
            self.requests += 1
            req = urllib.request.Request(url, headers=self._headers, method="GET")
            try:
                with self._open(req, timeout=90) as res:  # type: ignore[call-arg]
                    return res.read()
            except urllib.error.HTTPError as e:
                last = e.code
                if e.code == 404:
                    raise EdgarError("HTTP 404 from the SEC") from None
                if e.code in (403, 429, 500, 502, 503, 504):
                    self._sleep(min(60.0, 3.0 * 2 ** attempt))
                    continue
                raise EdgarError(f"HTTP {e.code} from the SEC") from None
            except (urllib.error.URLError, TimeoutError, OSError):
                last = -1
                self._sleep(min(30.0, 2.0 ** (attempt + 1)))
        raise EdgarError(f"SEC request failed after retries (last status {last})")

    def json(self, url: str):
        try:
            return json.loads(self.get(url))
        except json.JSONDecodeError:
            raise EdgarError("the SEC answered something that is not JSON") from None


def pad_cik(cik: int | str) -> str:
    return f"{int(cik):010d}"


def parse_form_idx(text: str, form: str = "13F-HR") -> list[dict]:
    """The fixed-width quarterly form index: [{form, name, cik, filed}] for one form type."""
    lines = text.splitlines()
    head = next((i for i, ln in enumerate(lines) if ln.startswith("Form Type")), None)
    if head is None:
        return []
    h = lines[head]
    c_name, c_cik, c_date, c_file = h.find("Company Name"), h.find("CIK"), h.find("Date Filed"), h.find("File Name")
    out = []
    for ln in lines[head + 1 :]:
        if len(ln) <= c_file or ln[:c_name].strip() != form:
            continue
        cik = ln[c_cik:c_date].strip()
        if cik.isdigit():
            out.append(dict(form=form, name=ln[c_name:c_cik].strip(), cik=int(cik), filed=ln[c_date:c_file].strip()))
    return out


def norm_name(s: str) -> str:
    return re.sub(r"[^A-Z0-9 ]", "", s.upper().replace("&", " ")).replace("  ", " ").strip()


def list_filings(sub: dict, forms: tuple[str, ...], since: str, older: Callable[[str], dict] | None = None) -> list[dict]:
    """Filings of one filer from its submissions JSON: [{form, filed, report, acc}] on or after `since`."""
    blocks = [sub.get("filings", {}).get("recent", {})]
    if older:
        for f in sub.get("filings", {}).get("files", []):
            if f.get("filingTo", "9999") >= since:
                blocks.append(older(f["name"]))
    out = []
    for b in blocks:
        for form, filed, rep, acc in zip(b.get("form", []), b.get("filingDate", []), b.get("reportDate", []),
                                         b.get("accessionNumber", [])):
            if form in forms and filed >= since:
                out.append(dict(form=form, filed=filed, report=rep, acc=acc))
    return sorted(out, key=lambda x: x["filed"])


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_infotable(xml_text: str) -> list[dict]:
    """The holdings of a 13F information table: shares of stock only (no puts, calls or bonds).
    [{name, cusip, value, shares}]; value is dollars (thousands before 2023): only ratios inside one filing are used."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    out = []
    for el in root.iter():
        if _local(el.tag) != "infoTable":
            continue
        f: dict[str, str] = {}
        for sub in el.iter():
            t = _local(sub.tag)
            if sub.text and sub.text.strip() and t in ("nameOfIssuer", "cusip", "value", "sshPrnamt", "sshPrnamtType", "putCall"):
                f.setdefault(t, sub.text.strip())
        if f.get("putCall") or f.get("sshPrnamtType", "SH") != "SH":
            continue
        try:
            out.append(dict(name=f.get("nameOfIssuer", ""), cusip=f["cusip"].upper(), value=float(f["value"]),
                            shares=float(f["sshPrnamt"])))
        except (KeyError, ValueError):
            continue
    return out


def pick_infotable(index: dict) -> str | None:
    """The information table's file name among a filing's files (its index.json): the XML that is not the cover."""
    names = [(i.get("name", ""), int(i.get("size") or 0)) for i in index.get("directory", {}).get("item", [])]
    xml = [(n, s) for n, s in names if n.lower().endswith(".xml") and "primary_doc" not in n.lower()]
    if not xml:
        return None
    hit = [x for x in xml if "info" in x[0].lower() or "table" in x[0].lower()]
    return max(hit or xml, key=lambda x: x[1])[0]


FAILS_PAGE = "https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data"


def fails_links(html: str) -> dict[str, str]:
    """{"YYYYMMa" or "YYYYMMb": URL} of the half-month files linked on the SEC's fails-to-deliver page."""
    return {m[2]: urllib.parse.urljoin(FAILS_PAGE, m[1])
            for m in re.finditer(r'href="([^"]*cnsfails(\d{6}[ab])[^"/]*\.zip)"', html, re.I)}


def parse_fails(blob: bytes) -> list[tuple[str, str, str]]:
    """[(YYYY-MM-DD, CUSIP, ticker)] of one fails-to-deliver file: the only free, official list that names the
    CUSIP and the ticker of a stock side by side on each day. The fails themselves are not used."""
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            text = "\n".join(z.read(n).decode("latin-1") for n in z.namelist())
    except zipfile.BadZipFile:
        return []
    out = []
    for ln in text.splitlines():
        p = [x.strip().upper() for x in ln.split("|", 3)]
        if len(p) == 4 and re.fullmatch(r"\d{8}", p[0]) and len(p[1]) == 9 and p[2]:
            out.append((f"{p[0][:4]}-{p[0][4:6]}-{p[0][6:]}", p[1], p[2]))
    return out
