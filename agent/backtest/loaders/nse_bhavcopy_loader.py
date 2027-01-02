"""NSE bhavcopy loader: official unadjusted daily bars for NSE cash equities.

One zip per trading day from the public NSE archive (every listed symbol in a
single file). Prices are as traded, so the caliber is ``raw`` and the source can
feed paper matching, which refuses adjusted frames. Each day is cached on disk
(a 404 on a weekday is a holiday and is cached as an empty marker once the day
is past), so a refetch of a window costs no requests.

Symbol convention: ``RELIANCE.NS`` -> ``TckrSymb`` ``RELIANCE``, series ``EQ``.
BSE (``.BO``) symbols are not served.
"""

from __future__ import annotations

import datetime as dt
import io
import logging
import os
import tempfile
import zipfile
from pathlib import Path
from typing import Dict, List, Optional

import pandas as pd

from backtest.loaders._http import throttled_get
from backtest.loaders.base import normalize_declared_quote_currency, validate_date_range
from backtest.loaders.registry import register

logger = logging.getLogger(__name__)

URL = "https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_{day}_F_0000.csv.zip"
_COLUMNS = {"OpnPric": "open", "HghPric": "high", "LwPric": "low", "ClsPric": "close", "TtlTradgVol": "volume"}
_SERIES = "EQ"
#: One request per day: bound a single fetch so a wide window cannot hammer the archive.
MAX_DAYS = 400


def map_symbol(code: str) -> str | None:
    """``RELIANCE.NS`` -> ``RELIANCE``; None for a non-NSE symbol."""
    ticker = code.strip().upper()
    if not ticker.endswith(".NS"):
        return None
    return ticker[:-3]


def parse_bhavcopy(csv_text: str) -> pd.DataFrame:
    """Equity-series rows of one day's file, indexed by ticker, OHLCV floats."""
    frame = pd.read_csv(io.StringIO(csv_text), usecols=["TckrSymb", "SctySrs", *_COLUMNS])
    frame = frame[frame["SctySrs"] == _SERIES].drop(columns="SctySrs")
    frame = frame.rename(columns=_COLUMNS).set_index("TckrSymb")
    return frame.apply(pd.to_numeric, errors="coerce").dropna()


def _cache_dir() -> Path:
    path = Path(os.environ.get("NSE_BHAVCOPY_CACHE") or Path(tempfile.gettempdir()) / "nse_bhavcopy")
    path.mkdir(parents=True, exist_ok=True)
    return path


def _day_frame(day: dt.date) -> pd.DataFrame | None:
    """Parsed bhavcopy of one weekday; None when the archive has no file (holiday)."""
    cache = _cache_dir() / f"{day:%Y%m%d}.csv"
    if cache.exists():
        return parse_bhavcopy(cache.read_text()) if cache.stat().st_size else None
    response = throttled_get(
        URL.format(day=f"{day:%Y%m%d}"), host_key="nse_archive", min_interval=0.3, timeout=30.0
    )
    if response.status_code == 404:
        if day < dt.date.today():
            cache.write_text("")
        return None
    response.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        text = archive.read(archive.namelist()[0]).decode()
    cache.write_text(text)
    return parse_bhavcopy(text)


@register
class DataLoader:
    """Unadjusted NSE daily bars from the official bhavcopy archive."""

    name = "nse_bhavcopy"
    markets = {"india_equity"}
    volume_units = {"india_equity": "shares"}
    requires_auth = False

    def is_available(self) -> bool:
        return True

    def fetch(
        self,
        codes: List[str],
        start_date: str,
        end_date: str,
        *,
        interval: str = "1D",
        fields: Optional[List[str]] = None,
    ) -> Dict[str, pd.DataFrame]:
        """Return ``{code: OHLCV frame}`` for NSE equities that traded in the window."""
        validate_date_range(start_date, end_date)
        if str(interval).strip().lower() not in {"1d", "d", "day", "daily"}:
            logger.warning("nse_bhavcopy serves daily bars only; rejecting interval=%r", interval)
            return {}
        tickers = {code: map_symbol(code) for code in codes}
        wanted = {ticker for ticker in tickers.values() if ticker}
        if not wanted:
            return {}
        first, last = dt.date.fromisoformat(start_date[:10]), dt.date.fromisoformat(end_date[:10])
        days = [first + dt.timedelta(days=n) for n in range((last - first).days + 1)]
        days = [day for day in days if day.weekday() < 5]
        if len(days) > MAX_DAYS:
            logger.warning("nse_bhavcopy: window of %d days exceeds %d; serving the latest", len(days), MAX_DAYS)
            days = days[-MAX_DAYS:]
        rows: dict[str, list[pd.Series]] = {ticker: [] for ticker in wanted}
        for day in days:
            try:
                frame = _day_frame(day)
            except Exception as exc:  # noqa: BLE001 — a bad day must not drop the window
                logger.warning("nse_bhavcopy: %s failed: %s", day, type(exc).__name__)
                continue
            if frame is None:
                continue
            for ticker in wanted & set(frame.index):
                rows[ticker].append(frame.loc[ticker].rename(pd.Timestamp(day)))
        result: Dict[str, pd.DataFrame] = {}
        for code, ticker in tickers.items():
            if ticker and rows.get(ticker):
                frame = pd.DataFrame(rows[ticker])[["open", "high", "low", "close", "volume"]]
                frame.index.name = "trade_date"
                result[code] = normalize_declared_quote_currency(frame, code, "INR")
        return result
