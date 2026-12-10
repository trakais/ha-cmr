"""An upgrade job explains only the devices it is actually restarting."""

from datetime import timedelta

from homeassistant.util import dt as dt_util

from .conftest import stamp


async def test_job_restart_outage_and_late_success(hass, controller, entry):
    coordinator = entry.runtime_data
    log = coordinator.eventlog
    ap = controller.device("Site-AP1")
    other = controller.device("Site-AP2")
    job = {".id": "*AB", "state": "processing", "labels": "all"}
    controller.data["cmr/upgrade/job"].append(job)
    rows = [
        {"device": f"{d['identity']}@{d['address']}", "current-version": d["version"],
         "upgrade-version": "7.91", "state": state}
        for d, state in ((ap, "rebooting"), (other, "pending"))
    ]
    controller.job_devices["*AB"] = rows

    def transitions(device, kind):
        return [e for e in log.events if e["source"] == "fleet" and e["device_key"] == device["serial"]
                and e["data"].get("event") == kind]

    for device in (ap, other):
        device.update(connected="false", **{"disconnected-since": stamp(3600)})
    await coordinator.async_refresh()
    assert transitions(ap, "disconnected")[-1]["data"]["job_id"] == "*AB"
    assert transitions(other, "disconnected")[-1]["category"] == "device"
    assert f"device_offline:{other['serial']}" in log.engine.active
    assert f"device_offline:{ap['serial']}" not in log.engine.active

    job["state"] = "done"
    rows[0].update(state="failed", error="device did not come back in time")
    await coordinator.async_refresh()
    ap.update(connected="true", version="7.91", uptime="1s")
    await coordinator.async_refresh()
    returned = transitions(ap, "connected")[-1]
    assert returned["category"] == "upgrade" and returned["data"]["job_id"] == "*AB"
    assert "after the job timed out" in transitions(ap, "late_success")[0]["title"]
    assert f"device_offline:{ap['serial']}" not in log.engine.active
    assert all(e["category"] == "upgrade" for e in transitions(ap, "rebooted"))

    ap.update(connected="false", **{"disconnected-since": stamp(3600)})
    await coordinator.async_refresh()
    assert len(transitions(ap, "late_success")) == 1
    assert transitions(ap, "disconnected")[-1]["category"] == "device"
    assert f"device_offline:{ap['serial']}" in log.engine.active


async def test_failed_download_and_expired_restart_report_real_outages(hass, controller, entry, freezer):
    coord = entry.runtime_data
    ap = controller.device("Site-AP1")
    job = {".id": "*AB", "state": "processing"}
    row = {"device": ap["identity"], "state": "downloading", "current-version": ap["version"], "upgrade-version": "7.91"}
    controller.data["cmr/upgrade/job"].append(job)
    controller.job_devices["*AB"] = [row]
    await coord.async_refresh()
    tracker = coord.eventlog._upgrade_restarts
    assert ap["serial"] in tracker.devices
    row.update(state="failed", error="download failed")
    job["state"] = "done"
    await coord.async_refresh()
    assert ap["serial"] not in tracker.devices
    job["state"] = "processing"
    row.update(state="rebooting", error="")
    await coord.async_refresh()
    assert ap["serial"] in tracker.devices
    controller.data["cmr/upgrade/job"].remove(job)
    await coord.async_refresh()
    freezer.tick(timedelta(minutes=21))
    await tracker.poll(coord.api, coord.data, coord.data, dt_util.utcnow())
    assert ap["serial"] not in tracker.devices


async def test_late_timeout_row_after_device_already_returned(controller, entry):
    coord = entry.runtime_data
    device = controller.device("Site-AP1")
    row = {"device": device["identity"], "state": "rebooting", "current-version": device["version"], "upgrade-version": "7.91"}
    job = {".id": "*CD", "state": "processing"}
    controller.data["cmr/upgrade/job"].append(job)
    controller.job_devices["*CD"] = [row]
    device.update(connected="false")
    await coord.async_refresh()
    device.update(connected="true", version="7.91")
    await coord.async_refresh()
    job["state"] = "done"
    row.update(state="failed", error="device did not come back in time")
    await coord.async_refresh()
    await coord.async_refresh()
    late = [e for e in coord.eventlog.events if e["data"].get("event") == "late_success"]
    assert [e["data"]["job_id"] for e in late] == ["*CD"]
