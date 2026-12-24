import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))  # desk/
for name in ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "CRYPTO_DESK_TELEGRAM"):
    os.environ.pop(name, None)

from crypto import settings  # noqa: E402
from crypto.store import HOUR, Store  # noqa: E402

START = 1_577_836_800_000  # 2020-01-01 00:00 UTC


def made_up(hours: int, seed: int, wobble: float = 0.012, gaps: int = 0) -> pd.DataFrame:
    """Made-up prices, for testing the machinery only. No result from them is ever reported."""
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.standard_t(4, hours) * wobble / 1.4))
    opened = np.concatenate([[100], close[:-1]]) * (1 + rng.normal(0, 0.0005, hours))
    spread = 1 + np.abs(rng.normal(0, 0.003, hours))
    df = pd.DataFrame({
        "ts": START + np.arange(hours) * HOUR, "open": opened,
        "high": np.maximum(opened, close) * spread, "low": np.minimum(opened, close) / spread,
        "close": close, "volume": rng.lognormal(3, 1, hours),
    })
    if gaps:
        for at in rng.integers(100, hours - 100, gaps):
            df = df[(df["ts"] < START + at * HOUR) | (df["ts"] >= START + (at + rng.integers(1, 30)) * HOUR)]
    return df.reset_index(drop=True)


@pytest.fixture
def config():
    c = settings.load()
    c["symbols"], c["holdoutFrom"] = ["BTC/USD", "ETH/USD"], "2021-07-01"
    return c


@pytest.fixture
def store():
    s = Store()
    rng = np.random.default_rng(3)
    for k, symbol in enumerate(["BTC/USD", "ETH/USD"]):
        s.save_bars("test", symbol, made_up(24 * 800, seed=k + 1, gaps=8))
        ts = START + np.arange(0, 24 * 800, 8) * HOUR
        s.save_funding("test", symbol, pd.DataFrame({"ts": ts, "rate": rng.normal(1e-4, 1e-4, len(ts))}))
    return s
