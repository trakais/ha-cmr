"""Controller commands the cards run: layouts and upgrade jobs."""

from __future__ import annotations

import pytest

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from custom_components.cmr.const import DOMAIN

from .conftest import FakeController


async def test_rebuild_links(hass: HomeAssistant, controller: FakeController, make_entry, hass_ws_client) -> None:
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    client = await hass_ws_client(hass)

    await client.send_json({"id": 1, "type": "cmr/rebuild_links", "entry_id": entry.entry_id, "layout": "Main"})
    reply = await client.receive_json()
    assert reply["success"] and reply["result"] == {"layout": "Main"}
    assert ("POST", "cmr/layout/rebuild-links", {"numbers": "*2"}) in controller.calls

    await client.send_json({"id": 2, "type": "cmr/rebuild_links", "entry_id": entry.entry_id, "layout": "Nowhere"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "no_layout"


async def test_rebuild_links_needs_actions(hass: HomeAssistant, controller: FakeController, entry, hass_ws_client) -> None:
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "cmr/rebuild_links", "entry_id": entry.entry_id, "layout": "Main"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "not_allowed"
    assert not any(path == "cmr/layout/rebuild-links" for _, path, _ in controller.calls)


SCHEDULED = {".id": "*9", "channel": "testing", "labels": "ap", "schedule-time": "2026-10-09 03:00:00",
             "starts-in": "2d16h", "state": "scheduled"}


async def test_job_devices(hass: HomeAssistant, controller: FakeController, entry, hass_ws_client) -> None:
    """Read-only, so no actions option needed; CMR's reason comes through as given."""
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "cmr/job_devices", "entry_id": entry.entry_id, "job_id": "*4"})
    reply = await client.receive_json()
    assert reply["success"]
    devices = reply["result"]["devices"]
    assert [(d["identity"], d["device_key"], d["state"], d["error"]) for d in devices] == [
        ("Site-AP2", "S0000000006", "done", None),
        ("Site-AP1", "S0000000003", "pending", "no upgrade available"),
    ]
    assert ("POST", "cmr/upgrade/job/show-devices", {".id": "*4", "duration": "1s"}) in controller.calls

    await client.send_json({"id": 2, "type": "cmr/job_devices", "entry_id": entry.entry_id, "job_id": "*77"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "no_job"


async def test_job_devices_unsupported(hass: HomeAssistant, controller: FakeController, entry, hass_ws_client) -> None:
    controller.has_job_devices = False  # an older build without the command
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": "cmr/job_devices", "entry_id": entry.entry_id, "job_id": "*4"})
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "unsupported"


async def test_job_actions(hass: HomeAssistant, controller: FakeController, make_entry, hass_ws_client) -> None:
    controller.data["cmr/upgrade/job"].insert(0, dict(SCHEDULED))
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    client = await hass_ws_client(hass)

    async def act(msg_id: int, job_id: str, action: str) -> dict:
        await client.send_json(
            {"id": msg_id, "type": "cmr/job_action", "entry_id": entry.entry_id, "job_id": job_id, "action": action}
        )
        return await client.receive_json()

    reply = await act(1, "*9", "run_next")
    assert reply["success"] and ("POST", "cmr/upgrade/job/run-next", {".id": "*9"}) in controller.calls
    # A finished job can't run again or be cancelled.
    for msg_id, action in ((2, "run_next"), (3, "cancel")):
        reply = await act(msg_id, "*4", action)
        assert not reply["success"] and reply["error"]["code"] == "not_allowed_now"
    reply = await act(4, "*9", "cancel")
    assert reply["success"] and ("POST", "cmr/upgrade/job/remove", {"numbers": "*9"}) in controller.calls
    await entry.runtime_data.async_refresh()  # the command's own refresh request is debounced
    jobs = {job[".id"]: job for job in entry.runtime_data.data.upgrade_jobs}
    assert jobs["*9"]["state"] == "cancelled"


async def test_job_actions_need_actions(hass: HomeAssistant, controller: FakeController, entry, hass_ws_client) -> None:
    client = await hass_ws_client(hass)
    await client.send_json(
        {"id": 1, "type": "cmr/job_action", "entry_id": entry.entry_id, "job_id": "*4", "action": "cancel"}
    )
    reply = await client.receive_json()
    assert not reply["success"] and reply["error"]["code"] == "not_allowed"


async def test_install_pins_the_checked_version(
    hass: HomeAssistant, controller: FakeController, make_entry
) -> None:
    """Both the offered release and an explicit choice reach CMR as concrete versions."""
    for name in ("Site-GW", "Site-AP2"):
        controller.device(name)["available-version"] = "7.91"
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    registry = er.async_get(hass)
    gateway = registry.async_get_entity_id("update", DOMAIN, "S0000000002_update")
    access_point = registry.async_get_entity_id("update", DOMAIN, "S0000000006_update")

    await hass.services.async_call("update", "install", {"entity_id": gateway}, blocking=True)
    assert ("POST", "cmr/device/upgrade", {"numbers": "*6", "duration": "2s", "channel": "7.91"}) in controller.calls

    await hass.services.async_call("update", "install", {"entity_id": access_point, "version": "7.90.1"}, blocking=True)
    assert ("POST", "cmr/device/upgrade", {"numbers": "*7", "duration": "2s", "channel": "7.90.1"}) in controller.calls


async def test_failed_install_ends_with_its_job(hass: HomeAssistant, controller: FakeController, make_entry) -> None:
    """A pinned version the controller doesn't have fails at once with "no upgrade
    available". The entity stops showing an install when that job is done, so the
    user can retry right away instead of after the 20-minute timeout."""
    controller.install_job_state = "done"
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    access_point = er.async_get(hass).async_get_entity_id("update", DOMAIN, "S0000000006_update")

    for _ in range(2):  # the second install would be refused while one is "in progress"
        await hass.services.async_call("update", "install", {"entity_id": access_point, "version": "7.90.1"}, blocking=True)
        await entry.runtime_data.async_refresh()
        await hass.async_block_till_done()
        assert hass.states.get(access_point).attributes["in_progress"] is False


async def test_install_keeps_its_target_while_the_device_reboots(
    hass: HomeAssistant, controller: FakeController, make_entry
) -> None:
    """A rebooting device loses its available-version; the entity keeps the target
    instead of briefly reading "up to date"."""
    controller.install_job_state = "processing"
    gateway_raw = controller.device("Site-GW")
    gateway_raw["available-version"] = "7.91"
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    gateway = er.async_get(hass).async_get_entity_id("update", DOMAIN, "S0000000002_update")

    await hass.services.async_call("update", "install", {"entity_id": gateway}, blocking=True)
    gateway_raw["connected"] = "false"
    gateway_raw.pop("available-version")
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    state = hass.states.get(gateway)
    assert state.attributes["in_progress"] is True
    assert state.attributes["latest_version"] == "7.91"

    gateway_raw.update(connected="true", version="7.91")
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    state = hass.states.get(gateway)
    assert state.attributes["in_progress"] is False
    assert (state.state, state.attributes["installed_version"]) == ("off", "7.91")


async def test_reboot_button(hass: HomeAssistant, controller: FakeController, make_entry) -> None:
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    registry = er.async_get(hass)
    reboot = registry.async_get_entity_id("button", DOMAIN, "S0000000006_reboot")
    assert hass.states.get(reboot).attributes["device_class"] == "restart"

    await hass.services.async_call("button", "press", {"entity_id": reboot}, blocking=True)
    assert ("POST", "cmr/device/reboot", {"numbers": "*7"}) in controller.calls

    # An offline device can't be rebooted.
    controller.device("Site-AP2")["connected"] = "false"
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    assert hass.states.get(reboot).state == "unavailable"


async def test_no_reboot_button_without_actions(hass: HomeAssistant, entry) -> None:
    assert er.async_get(hass).async_get_entity_id("button", DOMAIN, "S0000000006_reboot") is None


@pytest.mark.parametrize(("target", "supported"), [
    ("7.26" + suffix, True) for suffix in ("_ab12", "alpha1", "beta1", "rc2", "", ".1")
] + [(v, False) for v in ("6.49.19", "7.25.99", "7.25rc2", "7.26rc", "7.26suffix", "testing")])
async def test_explicit_install_checks_the_series_before_sending(
    hass: HomeAssistant, controller: FakeController, make_entry, target, supported
) -> None:
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    entity_id = er.async_get(hass).async_get_entity_id("update", DOMAIN, "S0000000006_update")
    call = hass.services.async_call("update", "install", {"entity_id": entity_id, "version": target}, blocking=True)
    if supported:
        await call
        assert ("POST", "cmr/device/upgrade", {"numbers": "*7", "duration": "2s", "channel": target}) in controller.calls
    else:
        with pytest.raises(HomeAssistantError) as err:
            await call
        assert err.value.translation_key == "unsupported_version"
        assert not any(path == "cmr/device/upgrade" for _, path, _ in controller.calls)


async def test_rule_uses_live_members_and_respects_stop_policy(hass: HomeAssistant, controller, make_entry) -> None:
    gw = controller.device("Site-GW")
    gw["available-version"] = "7.91"
    controller.data["cmr/upgrade"] = [
        {".id": "*F", "name": "disabled", "labels": "all", "disabled": "true"},
        {".id": "*A", "name": "gateways", "labels": "gw", "channel": "testing"},
        {".id": "*B", "name": "others", "labels": "all"},
    ]
    for device in controller.devices:
        device.pop("upgrade-rule", None)
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    button = er.async_get(hass).async_get_entity_id("button", DOMAIN, "S0000000001_run_rule_*A")
    assert hass.states.get(button).attributes["devices"] == ["Site-GW"]

    async def press():
        await hass.services.async_call("button", "press", {"entity_id": button}, blocking=True)

    stale = {**gw, ".id": "*20", "connected": "false"}
    controller.devices.append(stale)
    with pytest.raises(HomeAssistantError) as err:
        await press()
    assert err.value.translation_key == "rule_would_stop"
    stale["connected"] = "true"
    stale["available-version"] = stale["version"]
    with pytest.raises(HomeAssistantError) as err:
        await press()
    assert err.value.translation_key == "rule_would_stop"
    assert not any(path == "cmr/upgrade/trigger" for _, path, _ in controller.calls)
    rule = controller.data["cmr/upgrade"][1]
    rule["fail-policy"] = "continue"
    await press()
    assert ("POST", "cmr/upgrade/trigger", {"numbers": "*A"}) in controller.calls
    rule["channel"] = "7.25.9"
    controller.calls.clear()
    with pytest.raises(HomeAssistantError) as err:
        await press()
    assert err.value.translation_key == "unsupported_version"
    assert not any(path == "cmr/upgrade/trigger" for _, path, _ in controller.calls)


async def test_scheduled_job_rechecks_targets_and_still_allows_cancel(
    hass: HomeAssistant, controller, make_entry, hass_ws_client
) -> None:
    job = dict(SCHEDULED)
    controller.data["cmr/upgrade/job"].append(job)
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    client = await hass_ws_client(hass)

    async def act(i, action):
        await client.send_json({"id": i, "type": "cmr/job_action", "entry_id": entry.entry_id,
                                "job_id": "*9", "action": action})
        return await client.receive_json()

    controller.device("Site-AP1")["available-version"] = "7.25.8"
    assert (await act(1, "run_next"))["error"]["code"] == "unsupported_version"
    job["channel"] = "7.25rc2"
    assert (await act(2, "run_next"))["error"]["code"] == "unsupported_version"
    assert not any(path == "cmr/upgrade/job/run-next" for _, path, _ in controller.calls)
    job["channel"] = "7.26rc2"
    assert (await act(3, "run_next"))["success"]
    job["channel"] = "7.25"
    assert (await act(4, "cancel"))["success"]


async def test_default_install_rechecks_the_offer_shown_to_the_user(hass, controller, make_entry) -> None:
    device = controller.device("Site-GW")
    device.update(version="7.26beta1", **{"available-version": "7.26rc2"})
    entry = make_entry(allow_upgrades=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    entity = er.async_get(hass).async_get_entity_id("update", DOMAIN, "S0000000002_update")
    assert hass.states.get(entity).state == "on"
    device.update(version="7.26rc2", **{"available-version": "7.23.2"})
    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call("update", "install", {"entity_id": entity}, blocking=True)
    assert err.value.translation_key == "offer_changed"
    await entry.runtime_data.async_refresh()
    assert hass.states.get(entity).state == "off"
    assert hass.states.get(entity).attributes["latest_version"] == "7.26rc2"
    assert not any(path == "cmr/device/upgrade" for _, path, _ in controller.calls)
