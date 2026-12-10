"""Polls the CMR controller and keeps the latest snapshot."""

from __future__ import annotations

import asyncio
from collections import Counter
from datetime import datetime, timedelta
import logging
from typing import TYPE_CHECKING, Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_SCAN_INTERVAL
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .api import CmrApi, CmrApiError, CmrAuthError, CmrNotFoundError
from .const import CONF_ALLOW_UPGRADES, DEFAULT_SCAN_INTERVAL, DOMAIN
from .models import CmrSnapshot, parse_snapshot, strip_secrets

if TYPE_CHECKING:
    from .background import BackgroundStore
    from .catalog import ProductCatalog
    from .eventlog import CmrEventLog

_LOGGER = logging.getLogger(__name__)

# Menus read every poll. The first two are required; the rest are optional so
# an older controller without layouts or upgrade rules still works.
REQUIRED_PATHS = ("cmr", "cmr/device")
OPTIONAL_PATHS = (
    "cmr/alert",
    "cmr/upgrade",
    "cmr/upgrade/job",
    "cmr/layout",
    "cmr/layout/node",
    "cmr/layout/link",
    "cmr/wifi",
    "cmr/wifi/radio",
)
# Menus whose items can hold secrets (a WiFi passphrase), dropped as they arrive.
SECRET_PATHS = frozenset({"cmr/wifi", "cmr/wifi/radio"})

# Menus with fields the controller computes on print (device `alerts`, link
# `links`): a GET leaves them out, a `print` with `detail` returns them.
DETAIL_PATHS = frozenset({"cmr/device", "cmr/layout/link"})
# `show-devices` lists the devices on which a state alert is active right now
# (event alerts never are). It prints a table (identities may hold spaces); as
# a value it yields records, so the script prints one device id per line.
ALERT_DEVICES_SCRIPT = ':foreach d in=[/cmr/alert/show-devices {rule} on-only=yes as-value] do={{:put ($d->".id")}}'

type CmrConfigEntry = ConfigEntry[CmrCoordinator]


class CmrCoordinator(DataUpdateCoordinator[CmrSnapshot]):
    """Fetches all CMR menus in parallel on every update."""

    config_entry: CmrConfigEntry

    def __init__(self, hass: HomeAssistant, entry: CmrConfigEntry, api: CmrApi) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=timedelta(
                seconds=entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL)
            ),
        )
        self.api = api
        self.layout_edit_lock = asyncio.Lock()
        # The upgrade controls are entities, so this option only takes effect
        # on a reload; remembered to tell that change from the live ones.
        self.allow_upgrades = bool(entry.options.get(CONF_ALLOW_UPGRADES))
        # Repair issue ids currently open for devices waiting to be paired.
        self.pairing_issues: set[str] = set()
        # Last raw responses, kept for diagnostics and as a fallback when an
        # optional menu fails transiently.
        self.raw: dict[str, Any] = {}
        self.last_poll: datetime | None = None
        # The router platform's vendor name, as the controller reports it.
        self.platform: str | None = None
        self._platform_read = False
        self.eventlog: CmrEventLog | None = None
        self.catalog: ProductCatalog | None = None
        self.backgrounds: BackgroundStore | None = None
        self._missing: set[str] = set()
        # None until tried; False if the user may not run console commands.
        self._console_ok: bool | None = None
        # Rule id -> (when read, device keys it is active on); see async_alert_devices.
        self._alert_devices: dict[str, tuple[datetime, list[str]]] = {}

    @property
    def missing_menus(self) -> frozenset[str]:
        """Optional menus this controller doesn't have (an older build)."""
        return frozenset(self._missing)

    @property
    def console_ok(self) -> bool:
        """Console commands work for this user (assumed until one is refused)."""
        return self._console_ok is not False

    async def async_alert_devices(self, rule_id: str) -> list[str] | None:
        """Keys of the devices on which a state alert is active right now.

        An event alert is never active anywhere, so it needs no lookup. The
        lookup runs on the console through `/execute`, which gives device ids
        (REST rows carry identities only). Cached for one poll interval: a
        card opening several rules shouldn't hit the controller for each
        click. None when console commands are refused for this user.
        """
        if self._console_ok is False or self.data is None:
            return None
        rule = next((r for r in self.data.alerts.values() if r.rest_id == rule_id), None)
        if rule is None:
            raise ValueError(f"No alert rule {rule_id}")
        if rule.kind == "event":
            return []
        cached = self._alert_devices.get(rule_id)
        if cached and dt_util.utcnow() - cached[0] < (self.update_interval or timedelta(seconds=DEFAULT_SCAN_INTERVAL)):
            return cached[1]
        try:
            result = await self.api.post("execute", {"script": ALERT_DEVICES_SCRIPT.format(rule=rule_id), "as-string": ""})
        except CmrAuthError as err:
            _LOGGER.info("Can't run console commands as this user (%s); alert device lists stay empty", err.detail)
            self._console_ok = False
            return None
        text = result.get("ret", "") if isinstance(result, dict) else ""
        by_rest_id = {device.rest_id: device.key for device in self.data.devices.values()}
        keys = [by_rest_id[line.strip()] for line in text.splitlines() if line.strip() in by_rest_id]
        self._alert_devices[rule_id] = (dt_util.utcnow(), keys)
        return keys

    def _retain_registered_keys(self, snapshot: CmrSnapshot) -> None:
        """Keep existing HA entities and automations when a paired device gains its serial."""
        registry = dr.async_get(self.hass)
        entry_id = self.config_entry.entry_id
        names = Counter(d.identity for d in snapshot.devices.values())
        previous = {d.rest_id: d for d in self.data.devices.values() if d.unpaired} if self.data else {}
        for device in snapshot.devices.values():
            registered = registry.async_get_device_by_identifier((DOMAIN, device.key), entry_id)
            if registered:
                # The serial is added as an alias when pairing completes.
                device.registry_key = next((key for domain, key in registered.identifiers
                                            if domain == DOMAIN and key.startswith(("ids:", "identity:"))), None)
                continue
            candidates = [device.pairing_key]
            before = previous.get(device.rest_id)
            if before and before.same_pairing_device(device):
                candidates.append(before.key)
            if names[device.identity] == 1:
                candidates.append(f"identity:{device.identity}")
            for key in candidates:
                if key.startswith("identity:") and names[device.identity] > 1:
                    continue
                old = registry.async_get_device_by_identifier((DOMAIN, key), entry_id)
                if old and (not old.serial_number or old.serial_number == device.serial):
                    device.registry_key = key
                    break
        snapshot.devices = {d.key: d for d in snapshot.devices.values()}

    async def async_upgrade_snapshot(self, *paths: str) -> CmrSnapshot:
        """Check current targets and rule membership immediately before starting a fleet job."""
        rows = await asyncio.gather(*(self.api.get(path) for path in paths))
        return parse_snapshot(dict(zip(paths, rows, strict=True)))

    async def _async_update_data(self) -> CmrSnapshot:
        paths = REQUIRED_PATHS + OPTIONAL_PATHS
        results = await asyncio.gather(
            *(self.api.post(f"{path}/print", {"detail": True}) if path in DETAIL_PATHS else self.api.get(path) for path in paths),
            return_exceptions=True,
        )
        raw: dict[str, Any] = {}
        for path, result in zip(paths, results, strict=True):
            if isinstance(result, CmrAuthError):
                raise ConfigEntryAuthFailed(str(result)) from result
            if isinstance(result, BaseException):
                if path in REQUIRED_PATHS:
                    raise UpdateFailed(f"Reading /{path} failed: {result}") from result
                if isinstance(result, CmrNotFoundError):
                    if path not in self._missing:
                        _LOGGER.info("Controller has no /%s menu; skipping it", path)
                        self._missing.add(path)
                    raw[path] = []
                elif isinstance(result, CmrApiError):
                    _LOGGER.debug("Reading /%s failed, keeping last data: %s", path, result)
                    raw[path] = self.raw.get(path, [])
                else:
                    raise result
                continue
            raw[path] = [strip_secrets(item) for item in result] if path in SECRET_PATHS and isinstance(result, list) else result
        if not self._platform_read:
            try:
                resource = await self.api.get("system/resource")
            except CmrApiError as err:
                _LOGGER.debug("Reading /system/resource failed, will retry: %s", err)
            else:
                self._platform_read = True
                self.platform = resource.get("platform") if isinstance(resource, dict) else None
        self.raw = raw
        self.last_poll = dt_util.utcnow()
        snapshot = parse_snapshot(raw)
        self._retain_registered_keys(snapshot)
        if self.catalog is not None:
            # The cached photos right away; a day-old catalog refetches in the background.
            await self.catalog.async_load()
            self.catalog.async_schedule_refresh()
        if self.backgrounds is not None:
            self.backgrounds.async_sync(snapshot.layouts)
        if self.eventlog is not None:
            try:
                await self.eventlog.async_process(self.api, self.data, snapshot)
            except Exception:
                # The timeline is a bonus; never fail the poll because of it.
                _LOGGER.exception("Processing controller events failed")
        return snapshot

