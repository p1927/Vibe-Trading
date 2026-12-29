"""Every page of the React router must survive a reload on the built UI."""

import re
from pathlib import Path

from src.api.helpers import _should_spa_static_fallback

ROUTER = Path(__file__).resolve().parents[2] / "frontend" / "src" / "router.tsx"


def test_every_router_page_falls_back_to_index_html():
    pages = [p for p in re.findall(r'path:\s*"(/[^":]*)"', ROUTER.read_text()) if p != "/"]
    assert "/execution-advisor" in pages
    # StaticFiles hands the path over without its leading slash.
    assert [p for p in pages if not _should_spa_static_fallback(p.lstrip("/"))] == []


def test_api_paths_under_a_page_name_stay_404():
    assert not _should_spa_static_fallback("execution-advisor/nope")
