"""The command line. From the desk folder:

python -m crypto update     download prices and funding, and check them
python -m crypto research   test every idea and let the skeptic judge it
python -m crypto scan       hourly job: new prices, unusual activity, headlines, paper account
python -m crypto report     the daily report
"""

import argparse
import json
import time
from pathlib import Path

from . import anomalies, market, news, notify, paper, report, research, settings
from .store import Store


def main() -> None:
    p = argparse.ArgumentParser(prog="crypto", description="Crypto research desk. Paper only.")
    p.add_argument("command", choices=["update", "research", "scan", "report"])
    p.add_argument("--db", default=str(settings.HERE / "data" / "crypto.duckdb"), help="the DuckDB file")
    p.add_argument("--out", help="also write the results to this folder")
    p.add_argument("--force", action="store_true", help="run scan once by hand while the desk is switched off")
    a = p.parse_args()
    config, now = settings.load(), int(time.time() * 1000)
    if a.command == "scan" and not (config["enabled"] or a.force):
        print('The crypto desk is switched off ("enabled": false in config.json). Nothing was done.')
        return
    store, out = Store(a.db), {}

    if a.command in ("update", "scan"):
        out["bars"] = market.update_bars(store, config, now)
        out["funding"] = market.update_funding(store, config, now)
    if a.command == "update":
        out["quality"] = {s: market.quality(store, s) for s in config["symbols"]}
        out["crossCheck"] = market.cross_check(store, config, now)
        store.db.execute("INSERT OR REPLACE INTO state VALUES ('crossCheck', ?)", [json.dumps(out["crossCheck"])])
        print(json.dumps({k: out[k] for k in ("quality", "crossCheck")}, indent=1))
    if a.command == "research":
        out["snippet"] = research.snippet(store)
        out["research"] = research.run_all(store, config)
        out["experiments"] = store.experiments(out["research"]["run"])
        quality = {s: market.quality(store, s) for s in config["symbols"]}
        check = store.one("SELECT value FROM state WHERE key = 'crossCheck'")
        page = report.results(store, out["research"], out["snippet"], quality, json.loads(check[0]) if check else {})
        print(page)
        if a.out:
            Path(a.out).mkdir(parents=True, exist_ok=True)
            (Path(a.out) / "results.md").write_text(page)
    if a.command == "scan":
        out["anomalies"] = anomalies.update(store, config)
        out["news"] = news.update(store, config)
        out["paper"] = paper.step(store, config)
    if a.command == "report":
        out["report"] = report.build(store, config)
        print(out["report"])
        print(f"Telegram: {notify.send(out['report'], config)}")
    if a.out:
        folder = Path(a.out)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{a.command}.json").write_text(json.dumps(out, indent=1, default=str) + "\n")


if __name__ == "__main__":
    main()
