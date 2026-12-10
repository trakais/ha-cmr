"""Home Assistant setup tests against a fake controller.

Needs `pytest-homeassistant-custom-component` (see README, Development); the
directory is skipped when it isn't installed.
"""

from __future__ import annotations

from collections.abc import Callable
import copy
from datetime import UTC, datetime, timedelta
import json
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_SSL, CONF_USERNAME, CONF_VERIFY_SSL
from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.cmr.api import CmrApi, CmrApiError, CmrAuthError, CmrNotFoundError, CmrRouterError
from custom_components.cmr.const import CONF_WEBHOOK_ID, DOMAIN

FIXTURES = Path(__file__).parents[1] / "fixtures"

# Recorded from a real controller, anonymised. The `alerts` and `links`
# values are computed fields that REST leaves out; the fake controller
# serves them the way the real one does (see below).
CONTROLLER = json.loads((FIXTURES / "controller.json").read_text())

# (seconds ago, topics, message): stamped when served, so time filters see them as fresh.
LOG_LINES = [
    (150, "interface,info", "ether6 link down"),
    (143, "interface,info", "ether6 link up (speed 1G, full duplex)"),
    (60, "wireless,info", "02:00:5E:10:00:01@wifi1-Site-AP1(Home) disconnected, connection lost, signal strength -71"),
    (30, "system,error,critical", "login failure for user admin from 203.0.113.9 via ssh"),
]
# (seconds ago, source, client MAC, event, BSSID); the remote AP never appears in the controller's own log.
WIFI_ROWS = [
    (180, "Remote-AP@198.51.100.216", "3C:DC:75:C0:85:AC", "disconnected", "D0:EA:11:AE:17:FE"),
    (175, "Remote-AP@198.51.100.216", "3C:DC:75:C0:85:AC", "connected", "D0:EA:11:AE:17:FE"),
    # The same event the controller's log line reports, from the AP's point of view.
    (60, "Site-AP1@192.0.2.15", "02:00:5E:10:00:01", "disconnected", "D0:EA:11:AE:17:00"),
]


def stamp(seconds_ago: int) -> str:
    """A controller timestamp (the fake clock runs at UTC)."""
    return (datetime.now(UTC) - timedelta(seconds=seconds_ago)).strftime("%Y-%m-%d %H:%M:%S")


class FakeController:
    """Answers the REST calls the integration makes, from the fixture."""

    def __init__(self) -> None:
        self.data: dict[str, Any] = copy.deepcopy(CONTROLLER)
        self.calls: list[tuple[str, str, dict[str, Any] | None]] = []
        self.auth_ok = True
        self.has_cmr = True
        self.console_ok = True
        # Set to override the generated rows (e.g. [{}] for a controller that serves no fields).
        self.wifi_logs: list[dict[str, Any]] | None = None
        # Alert rule id -> device ids it fires on (`show-devices on-only=yes`).
        self.alert_devices: dict[str, list[str]] = {"*1": ["*7"]}
        self.has_job_devices = True
        # Router files by name: (contents, last-modified), for layout pictures.
        self.files: dict[str, tuple[bytes, str]] = {}
        # Without the ftp and test policies the router refuses `/file/read`.
        self.file_read_ok = True
        # Set to a job state ("done", "processing") to have `/cmr/device/upgrade`
        # create a job the way the real controller does (no labels; a channel only when pinned).
        self.install_job_state: str | None = None
        # Upgrade job id -> `show-devices` rows, as the controller prints them over REST.
        self.job_devices: dict[str, list[dict[str, str]]] = {
            "*4": [
                {".section": "0", "channel": "development", "current-version": "7.90_ab12",
                 "device": "Site-AP2@192.0.2.24", "state": "done", "upgrade-version": "7.90_ab12"},
                {".section": "0", "channel": "development", "current-version": "7.90_ab12",
                 "device": "Site-AP1@192.0.2.15", "error": "no upgrade available", "state": "pending"},
            ],
        }

    @property
    def devices(self) -> list[dict[str, Any]]:
        return self.data["cmr/device"]

    def device(self, identity: str) -> dict[str, Any]:
        return next(d for d in self.devices if d["identity"] == identity)

    async def request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
        self.calls.append((method, path, payload))
        if not self.auth_ok:
            raise CmrAuthError(f"{method} {path}: HTTP 401")
        if path.startswith("cmr") and not self.has_cmr:
            raise CmrNotFoundError(f"{method} {path}: no such command", "no such command")
        if method == "GET":
            return self._get(path)
        if method == "PATCH":
            return self._patch(path, payload or {})
        return self._post(path, payload or {})

    def _patch(self, path: str, payload: dict[str, Any]) -> Any:
        menu, _, item_id = path.rpartition("/")
        for item in self.data.get(menu, []):
            if item[".id"] == item_id:
                item.update(payload)
                return item
        raise CmrNotFoundError(f"PATCH {path}: no such item", "no such item")

    def _get(self, path: str) -> Any:
        if path.startswith("cmr/device/*"):
            return dict(next(d for d in self.devices if d[".id"] == path.split("/")[-1]))
        if path.startswith("file?name="):
            name = unquote(path.removeprefix("file?name="))
            if name not in self.files:
                return []
            data, modified = self.files[name]
            return [{".id": "*F1", "name": name, "size": str(len(data)), "last-modified": modified, "type": ".png file"}]
        if path == "system/resource":
            return {"platform": "ExampleVendor", "board-name": "RB-TEST"}
        if path == "system/clock":
            return {"gmt-offset": "+00:00", "time": "12:00:00", "date": "2026-10-04"}
        if path == "log":
            return [
                {".id": f"*{i + 1}", "time": stamp(ago), "topics": topics, "message": message}
                for i, (ago, topics, message) in enumerate(LOG_LINES)
            ]
        if path not in self.data:
            raise CmrNotFoundError(f"GET {path}: no such command", "no such command")
        return self._print(path, detail=False)

    def _print(self, menu: str, detail: bool) -> list[dict[str, Any]]:
        items = copy.deepcopy(self.data[menu])
        # Computed on print: only a `print` with `detail` returns them.
        if not detail and (field := {"cmr/device": "alerts", "cmr/layout/link": "links"}.get(menu)):
            for item in items:
                item.pop(field, None)
        return items

    def _post(self, path: str, payload: dict[str, Any]) -> Any:
        if path == "file/read":
            if not self.file_read_ok:
                raise CmrAuthError("POST file/read: HTTP 400: not enough permissions", "not enough permissions")
            if payload["file"] not in self.files:
                raise CmrRouterError("POST file/read: HTTP 400", "no such file")
            chunk = int(payload["chunk-size"])
            assert 1 <= chunk <= 32768  # the router's limit
            offset = int(payload["offset"])
            # What the client gets from the router's raw bytes by reading them as Latin-1.
            return [{"data": self.files[payload["file"]][0][offset:offset + chunk].decode("latin-1")}]
        if path in ("cmr/device/print", "cmr/layout/link/print"):
            return self._print(path.removesuffix("/print"), detail=bool(payload.get("detail")))
        if path == "log/print":
            return []
        if path == "cmr/device/wifi-logs":
            assert payload.get("numbers") and "time-start" in payload
            if self.wifi_logs is not None:
                return list(self.wifi_logs)
            return [
                {"source": source, "time": stamp(ago), "address": mac, "event": event, "bssid": bssid}
                for ago, source, mac, event, bssid in WIFI_ROWS
            ]
        if path == "execute":
            if not self.console_ok:
                raise CmrAuthError("POST execute: not enough permissions", "not enough permissions")
            script = payload.get("script", "")
            if "show-devices" in script:
                rule_id = script.split("show-devices ", 1)[1].split()[0]
                if rule_id not in {r[".id"] for r in self.data["cmr/alert"]}:
                    raise CmrNotFoundError("POST execute: no such item", "no such item")
                return {"ret": "".join(f"{d}\n" for d in self.alert_devices.get(rule_id, []))}
            return {"ret": ""}
        if path == "cmr/alert/unset":
            for rule in self.data["cmr/alert"]:
                if rule[".id"] == payload.get("numbers"):
                    rule.pop(payload.get("value-name"), None)
            return []
        if path == "cmr/device/pair":
            for d in self.devices:
                if d[".id"] == payload.get("numbers"):
                    d.pop("pending", None)
                    d.pop("remote-pending", None)
                    d.pop("state", None)
            return [{"device": payload.get("numbers"), "status": "paired"}]
        if path == "cmr/device/upgrade" and self.install_job_state:
            job = {".id": f"*{len(self.data['cmr/upgrade/job']) + 100:X}", "state": self.install_job_state,
                   "schedule-time": stamp(0), "start-time": stamp(0)}
            if "channel" in payload:
                job["channel"] = payload["channel"]
            if self.install_job_state == "done":
                job["success"] = "0/1"  # e.g. a pinned version the controller doesn't have
            self.data["cmr/upgrade/job"].append(job)
            return []
        if path in ("cmr/upgrade/version-check", "cmr/upgrade/trigger", "cmr/device/upgrade", "cmr/device/reboot"):
            return []
        if path == "cmr/upgrade/job/show-devices":
            if not self.has_job_devices:
                raise CmrNotFoundError(f"POST {path}: no such command", "no such command")
            if "numbers" in payload:
                raise CmrApiError(f"POST {path}: HTTP 400", "unknown parameter numbers")
            assert payload.get("duration")  # the real command runs until stopped
            return list(self.job_devices.get(payload.get(".id"), []))
        if path == "cmr/upgrade/job/remove":
            for job in self.data["cmr/upgrade/job"]:
                if job[".id"] == payload.get("numbers"):
                    job["state"] = "cancelled"
            return []
        if path == "cmr/upgrade/job/run-next":
            return []
        if path == "cmr/layout/rebuild-links":
            if payload.get("numbers") not in {layout[".id"] for layout in self.data["cmr/layout"]}:
                raise CmrNotFoundError(f"POST {path}: no such item", "no such item")
            return []
        raise CmrNotFoundError(f"POST {path}: no such command", "no such command")


@pytest.fixture(autouse=True)
def _custom_integrations(enable_custom_integrations: None) -> None:
    """Let Home Assistant load custom_components/."""


@pytest.fixture(autouse=True)
def _wifi_logs(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Tests run with the shipped default (fleet Wi-Fi feed off) unless marked `wifi_logs`."""
    from custom_components.cmr import eventlog

    if "wifi_logs" in request.keywords:
        monkeypatch.setattr(eventlog, "WIFI_LOGS_ENABLED", True)


@pytest.fixture(autouse=True)
def _no_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    """The product catalog is never fetched from the internet; tests that need it patch their own."""
    from custom_components.cmr import catalog

    async def fetch(_session: Any, _url: str) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(catalog, "async_fetch_products", fetch)


@pytest.fixture
def controller(monkeypatch: pytest.MonkeyPatch) -> FakeController:
    fake = FakeController()

    async def request(
        self: CmrApi, method: str, path: str, payload: dict[str, Any] | None = None, *, encoding: str | None = None
    ) -> Any:
        return await fake.request(method, path.strip("/"), payload)

    monkeypatch.setattr(CmrApi, "_request", request)
    return fake


ENTRY_DATA = {
    CONF_HOST: "192.0.2.254",
    CONF_USERNAME: "homeassistant",
    CONF_PASSWORD: "secret-test-password",
    CONF_SSL: True,
    CONF_VERIFY_SSL: False,
    CONF_WEBHOOK_ID: "test-webhook-id",
}


@pytest.fixture
def make_entry(hass: HomeAssistant) -> Callable[..., MockConfigEntry]:
    def _make(**options: Any) -> MockConfigEntry:
        entry = MockConfigEntry(
            domain=DOMAIN,
            title="CMR Site-Core",
            unique_id="S0000000001",
            data=ENTRY_DATA,
            options=options,
        )
        entry.add_to_hass(hass)
        return entry

    return _make


@pytest.fixture
async def entry(hass: HomeAssistant, controller: FakeController, make_entry: Callable[..., MockConfigEntry]) -> MockConfigEntry:
    """A loaded config entry."""
    entry = make_entry()
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry
