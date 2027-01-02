"""NSE bhavcopy loader: raw daily bars from the recorded 2024-12-27 archive rows."""

from __future__ import annotations

import io
import zipfile

import pytest

from backtest.loaders import nse_bhavcopy_loader as mod
from backtest.loaders.registry import FALLBACK_CHAINS, frame_caliber, price_caliber
from tests.loader_contract import assert_loader_contract

HEADER = (
    "TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,"
    "StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,"
    "SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,"
    "Rmks,Rsvd1,Rsvd2,Rsvd3,Rsvd4\n"
)
ROWS = {
    "2024-12-27": (
        "2024-12-27,2024-12-27,CM,NSE,STK,2885,INE002A01018,RELIANCE,EQ,,,,,RELIANCE INDUSTRIES LTD,"
        "1218.30,1227.90,1217.00,1221.05,1221.50,1216.55,,1221.05,,,7000397,8562895530.20,174882,F1,1,,,,,\n"
        "2024-12-27,2024-12-27,CM,NSE,STK,9999,INE000000000,RELIANCE,BE,,,,,RELIANCE BE,"
        "1.00,2.00,0.50,1.50,1.50,1.00,,1.50,,,10,15.00,1,F1,1,,,,,\n"
    ),
    "2024-12-26": (
        "2024-12-26,2024-12-26,CM,NSE,STK,2885,INE002A01018,RELIANCE,EQ,,,,,RELIANCE INDUSTRIES LTD,"
        "1210.00,1220.00,1205.00,1216.55,1216.00,1210.00,,1216.55,,,5000000,6000000000.00,100000,F1,1,,,,,\n"
    ),
}


def _zip(day: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("b.csv", HEADER + ROWS[day])
    return buffer.getvalue()


class _Response:
    def __init__(self, status: int, content: bytes = b"") -> None:
        self.status_code, self.content = status, content

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(self.status_code)


@pytest.fixture
def archive(monkeypatch, tmp_path):
    monkeypatch.setenv("NSE_BHAVCOPY_CACHE", str(tmp_path))
    calls: list[str] = []

    def fake_get(url, **_):
        day = url.split("_")[-3]
        calls.append(day)
        iso = f"{day[:4]}-{day[4:6]}-{day[6:]}"
        return _Response(200, _zip(iso)) if iso in ROWS else _Response(404)

    monkeypatch.setattr(mod, "throttled_get", fake_get)
    return calls


def test_serves_raw_equity_series_only(archive) -> None:
    out = mod.DataLoader().fetch(["RELIANCE.NS", "RELIANCE.BO", "MISSING.NS"], "2024-12-26", "2024-12-27")
    assert list(out) == ["RELIANCE.NS"]
    frame = out["RELIANCE.NS"]
    assert list(frame.index.strftime("%Y-%m-%d")) == ["2024-12-26", "2024-12-27"]
    assert frame.loc["2024-12-27", ["open", "high", "low", "close", "volume"]].tolist() == [
        1218.30, 1227.90, 1217.00, 1221.05, 7000397.0]
    assert frame.attrs["quote_currency"] == "INR"
    assert_loader_contract(frame, context="nse_bhavcopy RELIANCE.NS")


def test_weekend_skipped_holiday_cached_and_refetch_free(archive) -> None:
    loader = mod.DataLoader()
    loader.fetch(["RELIANCE.NS"], "2024-12-25", "2024-12-29")  # Wed holiday 404, Thu, Fri, Sat/Sun
    assert archive == ["20241225", "20241226", "20241227"]
    loader.fetch(["RELIANCE.NS"], "2024-12-25", "2024-12-29")
    assert archive == ["20241225", "20241226", "20241227"]  # past 404 is cached, no refetch


def test_failed_day_is_skipped_not_fatal(monkeypatch, archive) -> None:
    def boom(url, **_):
        raise OSError("down")

    monkeypatch.setattr(mod, "throttled_get", boom)
    assert mod.DataLoader().fetch(["RELIANCE.NS"], "2024-12-26", "2024-12-27") == {}


def test_intraday_refused(archive) -> None:
    assert mod.DataLoader().fetch(["RELIANCE.NS"], "2024-12-26", "2024-12-27", interval="5m") == {}
    assert archive == []


def test_registered_raw_in_india_chain() -> None:
    assert "nse_bhavcopy" in FALLBACK_CHAINS["india_equity"]
    assert price_caliber("nse_bhavcopy", "india_equity") == "raw"
    assert frame_caliber(None, "nse_bhavcopy", "india_equity", "RELIANCE.NS") == "raw"
