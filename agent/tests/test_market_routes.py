"""Market pulse HTTP contract through real routing, with offline data sources."""

from datetime import date, datetime
import json

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from src.api import market_routes as market


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(market.router)
    app.dependency_overrides[market.require_auth] = lambda: None
    with TestClient(app) as connection:
        yield connection


def test_session_clock_transitions_and_holidays(client):
    def state(when, venue):
        return next(r for r in market._sessions(datetime.fromisoformat(when)) if r["market"] == venue)

    assert len(client.get("/api/market/sessions").json()["sessions"]) == 4
    holiday = state("2026-10-01T02:00:00+00:00", "a_share")
    assert holiday["state"] == "closed" and not holiday["estimated"]
    assert market._transitions("a_share", date(2099, 1, 1))[1]
    hk = state("2026-12-10T04:15:00+00:00", "hk_equity")
    assert hk["state"] == "break" and hk["local_time"] == "12:15"
    assert datetime.fromisoformat(hk["next_change"]).hour == 5  # UTC
    assert state("2026-12-10T04:00:00+00:00", "a_share")["state"] == "break"
    assert state("2026-12-10T05:00:00+00:00", "a_share")["state"] == "open"
    assert state("2026-11-26T15:00:00+00:00", "us_equity")["state"] == "closed"
    assert state("2026-11-27T18:00:00+00:00", "us_equity")["state"] == "post"
    assert state("2026-12-10T10:00:00+00:00", "us_equity")["state"] == "pre"
    assert state("2026-12-12T10:00:00+00:00", "crypto")["next_change"] is None


def test_routes_inherit_auth(client):
    def denied():
        raise HTTPException(401)

    client.app.dependency_overrides[market.require_auth] = denied
    for url in ("sessions", "news?symbol=SPY", "filings?symbol=AAPL"):
        assert client.get("/api/market/" + url).status_code == 401
    assert client.post("/api/market/transcribe?language=en", content=bytes(8000)).status_code == 401
    assert client.post("/api/market/symbols", json={"query": "Apple"}).status_code == 401


def test_news_filters_provider_markup_links_and_duplicates(client, monkeypatch):
    rows = [
        dict(title="<em>财经</em>日报", url="https://example.org/1", published="2026-01-01 09:00:00"),
        dict(title="Stale duplicate", url="https://example.org/1", published="2025-01-01 10:00:00"),
        dict(title="Unknown", url="https://example.org/2"),
        dict(title="Invalid", url="javascript:alert(0)"),
        dict(title="Bad", url="https://example.com@other.org"),
        dict(title="Latest", snippet="New <em>market</em>  data", url="https://example.org/3", published="2026-01-01 11:00:00"),
    ]
    monkeypatch.setattr(market.StockNewsTool, "execute", lambda self, **kw: json.dumps(
        dict(ok=True, source="eastmoney", data=dict(articles=rows + rows))))
    data = client.get("/api/market/news").json()
    assert [a["title"] for a in data["articles"]] == ["Latest", "财经日报", "Unknown"]
    assert data["articles"][0]["snippet"] == "New market data"
    assert data["articles"][1]["snippet"] is None
    assert data["articles"][1]["published"] == "2026-01-01T01:00:00+00:00"
    assert data["articles"][2]["published"] is None


def test_news_qualifies_bare_ticker_and_hides_diagnostics(client, monkeypatch):
    calls = []

    def execute(self, **kw):
        calls.append(kw["code"])
        return json.dumps(dict(ok=False, error="private details"))

    monkeypatch.setattr(market.StockNewsTool, "execute", execute)
    assert client.get("/api/market/news?symbol=BTC-USDT").status_code == 422
    response = client.get("/api/market/news?symbol=spy")
    assert calls == ["SPY.US"]
    assert response.status_code == 502 and "private" not in response.text


def test_filing_days_not_period_ends(client, monkeypatch):
    from src.tools import sec_filings_tool as sec

    monkeypatch.setattr(sec, "cik_for", lambda ticker: "0000123" if ticker == "ABC" else None)
    monkeypatch.setattr(sec, "get_submissions", lambda cik: {"filings": {"recent": {
        "form": ["10-Q", "8-K"], "filingDate": ["2026-04-15"] * 2,
        "reportDate": ["2026-03-31"] * 2, "accessionNumber": ["123-45"] * 2,
        "primaryDocument": ["q.htm"] * 2,
    }}})
    url = "/api/market/filings?symbol=ABC.US"
    assert client.get(url).json()["filings"] == [
        {"date": "2026-04-15", "form": "10-Q", "url": "https://www.sec.gov/Archives/edgar/data/123/12345/q.htm"},
        {"date": "2026-04-15", "form": "8-K", "url": "https://www.sec.gov/Archives/edgar/data/123/12345/q.htm"},
    ]
    monkeypatch.setattr(sec, "get_submissions", lambda cik: 1 / 0)
    assert client.get(url).status_code == 503


def test_chart_audio_is_bounded_and_never_automatically_searched(client, monkeypatch):
    def reject(*args, **kwargs):
        pytest.fail("Unexpected provider call")

    monkeypatch.setattr(market.SymbolSearchTool, "execute", reject)
    monkeypatch.setattr(market, "_speech_model", reject)
    route = "/api/market/transcribe?language=en"
    assert client.post(route, content=bytes(6401)).status_code == 422
    assert client.post(route, content=bytes(384001)).status_code == 413
    assert client.post(route + "x", content=bytes(8000)).status_code == 422
    with market._voice_lock:
        assert client.post(route, content=bytes(8000)).status_code == 429
    monkeypatch.setattr(market, "_transcribe", lambda audio, language: f"{language} {len(audio)}")
    assert client.post(route, content=bytes(8000)).json() == {"text": "en 8000"}


def test_chart_lookup_only_returns_public_identity(client, monkeypatch):
    def search(self, query, limit):
        assert query == "Apple" and limit == 6
        return json.dumps({"data": {"candidates": [{"symbol": "AAPL.US", "diagnostic": "internal"}]}})

    monkeypatch.setattr(market.SymbolSearchTool, "execute", search)
    path = "/api/market/symbols"
    assert client.post(path, json={"query": " "}).status_code == 422
    result = client.post(path, json={"query": "Apple"}).json()["results"][0]
    assert result["symbol"] == "AAPL.US" and "diagnostic" not in result
    monkeypatch.setattr(market.SymbolSearchTool, "execute", lambda *a, **kw: '{"ok":false,"error":"private"}')
    unavailable = client.post(path, json={"query": "Apple"})
    assert unavailable.status_code == 502 and "private" not in unavailable.text


def test_missing_voice_model_releases_lock_and_hides_local_paths(client, monkeypatch):
    def missing():
        raise FileNotFoundError("/private/models")

    monkeypatch.setattr(market, "_speech_model", missing)
    result = client.post("/api/market/transcribe?language=zh", content=bytes(8000))
    assert result.status_code == 503 and "/private" not in result.text
    assert not market._voice_lock.locked()


def test_nifty_news_reads_the_hub_not_a_us_vendor(client, monkeypatch):
    from trade_integrations.dataflows.news_hub_bridge import replay_gate

    seen = {}

    def headlines(**kw):
        seen.update(kw)
        return [
            dict(title="RBI holds rates", url="https://example.in/rbi", published_at="2026-12-29T04:00:00+00:00",
                 sources=[dict(publisher="Mint", url="https://example.in/rbi")], summary="Unchanged."),
            dict(title="Day only", url="https://example.in/day", published_at="2026-12-28", source="rss"),
            dict(title="No link", url=""),
        ]

    monkeypatch.setattr(replay_gate, "current_headlines", headlines)
    monkeypatch.setattr(market.StockNewsTool, "execute", lambda *a, **kw: pytest.fail("Unexpected vendor call"))
    data = client.get("/api/market/news?symbol=NIFTY").json()
    assert (seen["ticker"], seen["market"]) == ("NIFTY", "IN")
    assert [(a["title"], a["source"], a["published"]) for a in data["articles"]] == [
        ("RBI holds rates", "Mint", "2026-12-29T04:00:00+00:00"), ("Day only", "rss", None)]


def test_hub_news_is_not_cached_across_a_replay_arm(client, monkeypatch):
    """J-NEWS-001: arming or seeking a replay changes what the hub may show at once."""
    from trade_integrations.dataflows.news_hub_bridge import replay_gate

    story = dict(title="Live story", url="https://example.in/live", source="rss")
    hub = [[story], []]  # before the replay is armed, and after
    monkeypatch.setattr(replay_gate, "current_headlines", lambda **_: hub.pop(0))
    url = "/api/market/news?symbol=NIFTY"
    assert [a["title"] for a in client.get(url).json()["articles"]] == ["Live story"]
    assert client.get(url).json()["articles"] == []


def test_china_clock_reads_the_published_year_beyond_the_vendor_calendar():
    # 2027-01-01 is a Friday the State Council closes; exchange_calendars records XSHG only to 2026.
    changes, estimated = market._transitions("a_share", date(2027, 1, 1))
    assert changes[0][0].date() == date(2027, 1, 4) and not estimated

def test_news_is_current_after_hours_but_historical_during_explicit_replay(client, monkeypatch):
    from trade_integrations.autonomous_agents.replay_clock import in_live_agent_scope
    from trade_integrations.dataflows.news_hub_bridge import replay_gate
    from trade_integrations.stock_simulator import integration

    modes = iter(("market_closed_fallback", "explicit"))
    monkeypatch.setattr(integration, "simulator_status", lambda: {"mode": "replay", "reason": next(modes)})
    monkeypatch.setattr(
        replay_gate,
        "current_headlines",
        lambda **_: [{"title": "Latest headline", "url": "https://example.in/new"}] if in_live_agent_scope() else [],
    )

    route = "/api/market/news?symbol=NIFTY"
    assert [a["title"] for a in client.get(route).json()["articles"]] == ["Latest headline"]
    assert client.get(route).json()["articles"] == []
