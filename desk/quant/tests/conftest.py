import os
import shutil
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))  # desk/, so `import quant` works
sys.path.insert(0, HERE)
os.environ.pop("TELEGRAM_BOT_TOKEN", None)
os.environ.pop("TELEGRAM_CHAT_ID", None)

from synth import make_bars, register_test_features, unregister_test_features  # noqa: E402

RUNS = 300  # Monte Carlo runs in tests (1,000 in real runs)


@pytest.fixture(scope="session", autouse=True)
def test_features():
    register_test_features()
    yield
    unregister_test_features()


@pytest.fixture(scope="session")
def bars(tmp_path_factory):
    d = str(tmp_path_factory.mktemp("bars"))
    info = make_bars(d, n_sym=40, n_days=1800, seed=0)
    return d, info


@pytest.fixture(scope="session")
def first_run(bars, tmp_path_factory):
    """One improve run from an empty state: bootstrap + three named challengers."""
    from quant import improve

    st = str(tmp_path_factory.mktemp("state0"))
    s = improve.run(bars[0], st, only=["refit", "add:planted", "add:noise"], runs=RUNS, today="2025-12-01",
                    bootstrap_recipe=dict(exit="fixed10"), log=lambda *a: None)
    return st, s


@pytest.fixture
def state(first_run, tmp_path):
    d = str(tmp_path / "state")
    shutil.copytree(first_run[0], d)
    return d
