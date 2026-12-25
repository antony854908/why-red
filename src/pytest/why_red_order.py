"""pytest plugin why-red loads into its own runs to reorder tests and record what ran."""

import json
import os
import random

import pytest

_ran = []
_failed = []


@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(config, items):
    order = os.environ.get("WHY_RED_ORDER", "")
    if order == "reverse":
        items.reverse()
    elif order.startswith("shuffle:"):
        # Keep each file's tests together, as pytest does, and shuffle on both levels.
        rng = random.Random(int(order.split(":")[1]))
        files = {}
        for item in items:
            files.setdefault(item.nodeid.split("::")[0], []).append(item)
        groups = list(files.values())
        rng.shuffle(groups)
        for group in groups:
            rng.shuffle(group)
        items[:] = [item for group in groups for item in group]
    elif order.startswith("file:"):
        with open(order[5:], encoding="utf-8") as handle:
            wanted = json.load(handle)
        by_id = {item.nodeid: item for item in items}
        items[:] = [by_id[name] for name in wanted if name in by_id]


def pytest_runtest_logreport(report):
    if report.when == "setup":
        _ran.append(report.nodeid)
    if report.failed and report.nodeid not in _failed:
        _failed.append(report.nodeid)


def pytest_sessionfinish(session):
    target = os.environ.get("WHY_RED_ORDER_OUT")
    # With pytest-xdist only the controller writes, workers have workerinput.
    if target and not hasattr(session.config, "workerinput"):
        with open(target, "w", encoding="utf-8") as handle:
            json.dump({"ran": _ran, "failed": _failed}, handle)
