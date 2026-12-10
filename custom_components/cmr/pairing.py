"""Pairing: the step every new device waits for.

With the controller's default `pairing-requirement=confirm`, a device that
connects is listed with the P flag until `/cmr/device/pair` is run on the
controller. Each such device becomes a Repair issue; when actions are
allowed, the issue is fixable and approves the pairing from Home Assistant.
A device that requires its own password can be paired from Repairs.
"""

from __future__ import annotations

import asyncio
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import issue_registry as ir

from .api import CmrApi, CmrApiError
from .const import DOMAIN
from .coordinator import CmrConfigEntry
from .models import CmrDevice


def pairing_issue_id(entry: CmrConfigEntry, device: CmrDevice) -> str:
    return f"pairing_{entry.entry_id}_{device.key}"


async def async_pair(api: CmrApi, device: CmrDevice, username: str | None = None, password: str | None = None) -> str:
    """Approve the pairing of one device on the controller.

    Credentials are only needed when the device's own requirement is
    `password`: they are those of a user on the device.
    """
    payload: dict[str, Any] = {"numbers": device.rest_id}
    if username or password:
        payload["username"] = username or "admin"
    if password:
        payload["password"] = password
    if device.needs_password and not password and not device.pending:
        raise CmrApiError("Enter this device's username and password in Settings → Repairs.")
    response = await api.post("cmr/device/pair", payload)
    rows = response if isinstance(response, list) else [response]
    status = next((str(r["status"]) for r in rows if isinstance(r, dict) and r.get("status")), "")
    for attempt in range(4):
        if attempt:
            await asyncio.sleep(0.5)
        current = CmrDevice.from_rest(await api.get(f"cmr/device/{device.rest_id}"))
        if not device.same_pairing_device(current):
            raise CmrApiError("This device is no longer waiting at that controller record.")
        if not current.unpaired:
            return current.key
        if "invalid" in status.lower() or current.needs_password and not password:
            break
    raise CmrApiError(status if status and status.lower() not in {"paired", "success", "ok"}
                      else current.state or "Device is still waiting for pairing.")


@callback
def async_sync_pairing_issues(hass: HomeAssistant, entry: CmrConfigEntry) -> None:
    """One Repair issue per device waiting to be paired; gone once it is."""
    coordinator = entry.runtime_data
    wanted = {
        pairing_issue_id(entry, device): device
        for device in coordinator.data.devices.values()
        if device.unpaired
    }
    for issue_id in coordinator.pairing_issues - set(wanted):
        ir.async_delete_issue(hass, DOMAIN, issue_id)
    for issue_id, device in wanted.items():
        fixable = (device.pending or device.needs_password) and coordinator.allow_upgrades
        # An issue is either fixable (with a fix flow) or explained by a
        # description, so each case has its own translation key.
        key = "pairing_pending" if fixable else "pairing_pending_manual" if device.pending else "pairing_remote"
        ir.async_create_issue(
            hass,
            DOMAIN,
            issue_id,
            is_fixable=fixable,
            is_persistent=False,
            severity=ir.IssueSeverity.WARNING,
            translation_key=key,
            translation_placeholders={"identity": device.identity, "board": device.board or "unknown model"},
            data={"entry_id": entry.entry_id, "device_key": device.key},
        )
    coordinator.pairing_issues = set(wanted)


@callback
def async_clear_pairing_issues(hass: HomeAssistant, entry: CmrConfigEntry) -> None:
    for issue_id in entry.runtime_data.pairing_issues:
        ir.async_delete_issue(hass, DOMAIN, issue_id)
    entry.runtime_data.pairing_issues = set()
