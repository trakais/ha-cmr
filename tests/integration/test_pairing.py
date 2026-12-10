"""Devices waiting to be paired: Repair issues, the fix flow, the websocket command."""

from __future__ import annotations

import pytest

from homeassistant.core import HomeAssistant
from homeassistant.helpers import issue_registry as ir

from custom_components.cmr.const import DOMAIN

from .conftest import FakeController

NEW_DEVICE = {
    ".id": "*42", "identity": "New-AP", "board": "wAP ax", "version": "7.90_ab12", "peer": "peer-new",
    "address": "192.0.2.77", "labels": "", "auto-labels": "192.0.2.77,arm,wAP ax,New-AP", "packages": "system",
    "connected": "true", "pending": "true", "serial": "S0000000042", "ids": "0" * 64,
}


def pairing_issue(hass: HomeAssistant, entry, key: str) -> ir.IssueEntry | None:
    return ir.async_get(hass).async_get_issue(DOMAIN, f"pairing_{entry.entry_id}_{key}")


async def test_pending_device_becomes_a_repair_issue(hass: HomeAssistant, controller: FakeController, make_entry) -> None:
    controller.devices.append(dict(NEW_DEVICE))
    entry = make_entry()  # actions not allowed
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    issue = pairing_issue(hass, entry, "S0000000042")
    assert issue and issue.translation_key == "pairing_pending_manual" and issue.is_fixable is False
    assert issue.translation_placeholders == {"identity": "New-AP", "board": "wAP ax"}

    # The device-side variant is a reminder only.
    controller.device("New-AP").pop("pending")
    controller.device("New-AP")["remote-pending"] = "true"
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    issue = pairing_issue(hass, entry, "S0000000042")
    assert issue and issue.translation_key == "pairing_remote" and issue.is_fixable is False

    # Paired: the issue is gone.
    controller.device("New-AP").pop("remote-pending")
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    assert pairing_issue(hass, entry, "S0000000042") is None


async def test_fix_flow_pairs_the_device(hass: HomeAssistant, controller: FakeController, make_entry, hass_client) -> None:
    controller.devices.append(dict(NEW_DEVICE))
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    issue = pairing_issue(hass, entry, "S0000000042")
    assert issue and issue.is_fixable is True and issue.translation_key == "pairing_pending"

    client = await hass_client()
    response = await client.post("/api/repairs/issues/fix", json={"handler": DOMAIN, "issue_id": issue.issue_id})
    assert response.status == 200
    flow = await response.json()
    assert flow["type"] == "form" and flow["step_id"] == "confirm"
    assert flow["description_placeholders"]["identity"] == "New-AP"

    response = await client.post(f"/api/repairs/issues/fix/{flow['flow_id']}", json={})
    assert response.status == 200
    result = await response.json()
    assert result["type"] == "create_entry"
    assert ("POST", "cmr/device/pair", {"numbers": "*42"}) in controller.calls
    await hass.async_block_till_done()
    assert pairing_issue(hass, entry, "S0000000042") is None
    assert entry.runtime_data.data.devices["S0000000042"].pending is False


async def test_websocket_pair(hass: HomeAssistant, controller: FakeController, make_entry, hass_ws_client) -> None:
    controller.devices.append(dict(NEW_DEVICE))
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    client = await hass_ws_client(hass)

    await client.send_json({"id": 1, "type": "cmr/pair", "entry_id": entry.entry_id, "device_key": "S0000000001"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "not_pending"

    await client.send_json(
        {"id": 2, "type": "cmr/pair", "entry_id": entry.entry_id, "device_key": "S0000000042", "username": "admin", "password": "pw"}
    )
    reply = await client.receive_json()
    assert reply["success"] and reply["result"] == {"device_key": "S0000000042"}
    assert ("POST", "cmr/device/pair", {"numbers": "*42", "username": "admin", "password": "pw"}) in controller.calls


async def test_topology_tracking_hint(hass: HomeAssistant, controller: FakeController, make_entry) -> None:
    controller.data["cmr"]["track-topology"] = "false"
    entry = make_entry()
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    issue = ir.async_get(hass).async_get_issue(DOMAIN, f"topology_tracking_{entry.entry_id}")
    assert issue and issue.translation_key == "topology_tracking_off"

    del controller.data["cmr"]["track-topology"]  # back to the default (yes)
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    assert ir.async_get(hass).async_get_issue(DOMAIN, f"topology_tracking_{entry.entry_id}") is None


@pytest.mark.wifi_logs
async def test_wifi_logs_without_fields_are_not_polled(hass: HomeAssistant, controller: FakeController, make_entry) -> None:
    """Some controllers answer with empty rows; one look is enough."""
    controller.wifi_logs = [{}, {}, {}]
    entry = make_entry()
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.eventlog._wifi_logs_ok is False
    calls_before = sum(path == "cmr/device/wifi-logs" for _, path, _ in controller.calls)
    await entry.runtime_data.async_refresh()
    assert sum(path == "cmr/device/wifi-logs" for _, path, _ in controller.calls) == calls_before == 1


async def test_websocket_pair_refused_without_actions(hass: HomeAssistant, controller: FakeController, entry, hass_ws_client) -> None:
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "cmr/pair", "entry_id": entry.entry_id, "device_key": "S0000000001"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "not_allowed"


async def test_wifi_logs_not_queried_by_default(hass: HomeAssistant, controller: FakeController, entry) -> None:
    """Released builds leave the fleet Wi-Fi feed off: it is never requested."""
    await entry.runtime_data.async_refresh()
    assert not any(path == "cmr/device/wifi-logs" for _, path, _ in controller.calls)


async def test_diagnostic_sensors_are_disabled_by_default(hass: HomeAssistant, entry) -> None:
    from homeassistant.helpers import entity_registry as er

    registry = er.async_get(hass)
    by_key = {e.unique_id: e for e in er.async_entries_for_config_entry(registry, entry.entry_id)}
    gw = "S0000000002"
    assert by_key[f"{gw}_channel"].disabled_by is er.RegistryEntryDisabler.INTEGRATION
    assert by_key[f"{gw}_version"].disabled_by is er.RegistryEntryDisabler.INTEGRATION
    assert by_key[f"{gw}_uptime"].disabled_by is None
    assert by_key[f"{gw}_active_alerts"].disabled_by is None
    # Per device: connected, firmware, up since, active alerts, alert event.
    enabled = [e for e in by_key.values() if e.unique_id.startswith(gw) and e.disabled_by is None]
    assert sorted(e.domain for e in enabled) == ["binary_sensor", "event", "sensor", "sensor", "update"]


async def test_migration_disables_diagnostic_sensors(hass: HomeAssistant, controller: FakeController) -> None:
    """Entries from before 1.2 get the lighter default once; other entities stay."""
    from homeassistant.helpers import entity_registry as er
    from pytest_homeassistant_custom_component.common import MockConfigEntry

    from .conftest import ENTRY_DATA

    entry = MockConfigEntry(domain=DOMAIN, title="CMR Site-Core", unique_id="S0000000001", data=ENTRY_DATA, version=1, minor_version=1)
    entry.add_to_hass(hass)
    registry = er.async_get(hass)
    old = {
        key: registry.async_get_or_create("sensor", DOMAIN, f"S0000000002_{key}", config_entry=entry)
        for key in ("channel", "address", "version", "uptime", "active_alerts")
    }
    assert all(item.disabled_by is None for item in old.values())

    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.minor_version == 2
    state = {key: registry.async_get(item.entity_id).disabled_by for key, item in old.items()}
    assert state == {
        "channel": er.RegistryEntryDisabler.INTEGRATION,
        "address": er.RegistryEntryDisabler.INTEGRATION,
        "version": er.RegistryEntryDisabler.INTEGRATION,
        "uptime": None,
        "active_alerts": None,
    }


async def test_two_factory_devices_keep_their_ha_ids_after_pairing_and_reload(
    hass: HomeAssistant, controller, make_entry
) -> None:
    from homeassistant.helpers import device_registry as dr, entity_registry as er

    first = {**NEW_DEVICE, "identity": "MikroTik", "ids": "a" * 64}
    del first["serial"]
    second = {**first, ".id": "*43", "ids": "b" * 64}
    controller.devices.extend([first, second])
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()

    def records():
        return {d.rest_id: d for d in entry.runtime_data.data.devices.values() if d.identity == "MikroTik"}

    def registered(key):
        device = dr.async_get(hass).async_get_device_by_identifier((DOMAIN, key), entry.entry_id)
        entity_id = er.async_get(hass).async_get_entity_id("update", DOMAIN, f"{key}_update")
        assert entity_id and hass.states.get(entity_id)
        assert er.async_get(hass).async_get(entity_id).device_id == device.id
        return device.id, entity_id

    keys = [records()[r].key for r in ("*42", "*43")]
    assert keys[0] != keys[1]
    ids = [registered(k) for k in keys]
    first.update(serial="S0000000042", ids=first["ids"] + "/" + "c"*64)
    first.pop("pending")
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    events = [e["data"]["event"] for e in entry.runtime_data.eventlog.events
              if e["source"] == "fleet" and e["device_name"] == "MikroTik"]
    assert events == ["paired"]
    await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert [records()[r].key for r in ("*42", "*43")] == keys
    assert [registered(k) for k in keys] == ids
    assert dr.async_get(hass).async_get_device_by_identifier((DOMAIN, first["serial"]), entry.entry_id).id == ids[0][0]


async def test_remote_pairing_requires_readback(hass: HomeAssistant, controller, make_entry, hass_ws_client, monkeypatch) -> None:
    raw = {**NEW_DEVICE, "remote-pending": "true", "state": "device:password required, cmr:ok"}
    del raw["pending"]
    controller.devices.append(raw)
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert pairing_issue(hass, entry, raw["serial"]).is_fixable
    client = await hass_ws_client(hass)

    async def pair(i, **credentials):
        await client.send_json({"id": i, "type": "cmr/pair", "entry_id": entry.entry_id,
                                "device_key": raw["serial"], **credentials})
        return await client.receive_json()

    assert (await pair(1))["error"]["code"] == "pair_failed"
    assert not any(path == "cmr/device/pair" for _, path, _ in controller.calls)
    real = controller._post

    def reject_password(path, body):
        return [{"status": "invalid user name or password (6)"}] if path == "cmr/device/pair" else real(path, body)

    monkeypatch.setattr(controller, "_post", reject_password)
    reply = await pair(2, password="example")
    assert reply["error"]["code"] == "pair_failed" and "invalid user" in reply["error"]["message"]
    assert ("GET", "cmr/device/*42", None) in controller.calls
    assert pairing_issue(hass, entry, raw["serial"]).is_fixable
    monkeypatch.setattr(controller, "_post", real)
    assert (await pair(3, password="example"))["success"]
    assert ("POST", "cmr/device/pair", {"numbers": "*42", "username": "admin", "password": "example"}) in controller.calls


async def test_existing_identity_based_entity_keeps_its_custom_name(hass, controller, make_entry):
    from homeassistant.helpers import device_registry as dr, entity_registry as er

    raw = {**NEW_DEVICE, "ids": "a" * 64}
    del raw["serial"]
    controller.devices.append(raw)
    entry = make_entry()
    key = f"identity:{raw['identity']}"
    old = dr.async_get(hass).async_get_or_create(config_entry_id=entry.entry_id, identifiers={(DOMAIN, key)})
    registry = er.async_get(hass)
    entity = registry.async_get_or_create("update", DOMAIN, f"{key}_update", config_entry=entry, device_id=old.id)
    registry.async_update_entity(entity.entity_id, new_entity_id="update.my_access_point")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    raw.update(serial="S0000000042")
    raw.pop("pending")
    await entry.runtime_data.async_refresh()
    assert entry.runtime_data.data.devices[key].serial == raw["serial"]
    assert registry.async_get_entity_id("update", DOMAIN, f"{key}_update") == "update.my_access_point"
    assert hass.states.get("update.my_access_point").attributes["installed_version"] == raw["version"]
    assert dr.async_get(hass).async_get_device_by_identifier((DOMAIN, raw["serial"]), entry.entry_id).id == old.id
