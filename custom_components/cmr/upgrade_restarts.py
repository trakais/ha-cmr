"""Correlate fleet changes with the individual devices in CMR upgrade jobs."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from .actions import async_job_devices
from .api import CmrApi, CmrApiError
from .models import CmrSnapshot, JobDevice, parse_job_devices

_INSTALLING = {"downloading", "sending", "upgrading", "rebooting"}
_RETURN_GRACE = timedelta(minutes=2)
_JOB_GRACE = timedelta(minutes=20)


@dataclass
class Restart:
    job: str
    target: str
    expires: datetime
    timed_out: bool = False
    returned: bool = False
    reported_late: bool = False


class UpgradeRestarts:
    def __init__(self) -> None:
        self.devices: dict[str, Restart] = {}

    async def poll(self, api: CmrApi, previous: CmrSnapshot | None, snapshot: CmrSnapshot, now: datetime) -> None:
        self.devices = {k: v for k, v in self.devices.items() if k in snapshot.devices and v.expires > now}
        prior = {j.get(".id"): j.get("state") for j in previous.upgrade_jobs} if previous else {}
        for job in snapshot.upgrade_jobs:
            job_id, state = job.get(".id"), job.get("state")
            active = state in {"processing", "rebooting"}
            just_ended = previous is not None and state == "done" and prior.get(job_id) != "done"
            if not job_id or not (active or just_ended):
                continue
            try:
                rows = await async_job_devices(api, job_id)
            except CmrApiError:
                continue
            for row in parse_job_devices(rows, snapshot):
                self._observe(job_id, row, snapshot, previous, now)

    def _observe(
        self, job: str, row: JobDevice, snapshot: CmrSnapshot, previous: CmrSnapshot | None, now: datetime
    ) -> None:
        if not row.device_key:
            return
        key = row.device_key
        tracked = self.devices.get(key)
        same_job = tracked is not None and tracked.job == job
        timed_out = "did not come back" in (row.error or "").lower()
        if row.error and not timed_out:
            if same_job:
                self.devices.pop(key)
            return
        if same_job and timed_out:
            tracked.timed_out = True
        target = row.upgrade_version
        if not target or target == row.current_version:
            return
        device = snapshot.devices[key]
        before = previous.devices.get(key) if previous else None
        reached = device.connected and device.version == target
        if reached and before and (before.version != target or not before.connected):
            expires = now + _RETURN_GRACE
        elif not reached and (row.state in _INSTALLING or timed_out):
            expires = now + _JOB_GRACE
        else:
            return
        if same_job:
            if not tracked.returned:
                tracked.expires = expires
        else:
            self.devices[key] = Restart(job, target, expires, timed_out)

    def annotate(self, events: list[dict[str, Any]], snapshot: CmrSnapshot, now: datetime) -> None:
        for event in events:
            key = event.get("device_key")
            restart = self.devices.get(key)
            if not restart:
                continue
            device = snapshot.devices[key]
            kind = event["data"].get("event")
            if kind == "version" and device.connected and device.version == restart.target:
                restart.returned = True
                restart.expires = min(restart.expires, now + _RETURN_GRACE)
                event["data"]["job_id"] = restart.job
                continue
            if event["category"] != "device" or kind not in {"disconnected", "connected", "rebooted"}:
                continue
            if kind == "disconnected":
                if restart.returned:
                    # A second outage is independent of the completed restart.
                    self.devices.pop(key)
                    continue
                title = f"{device.identity} is restarting for its RouterOS upgrade"
            else:
                restart.returned = True
                restart.expires = min(restart.expires, now + _RETURN_GRACE)
                if device.version == restart.target:
                    title = f"{device.identity} returned running RouterOS {restart.target}"
                else:
                    title = f"{device.identity} restarted during its RouterOS upgrade"
            event.update(category="upgrade", severity="info", title=title)
            event["data"]["job_id"] = restart.job
        # A final job row can arrive one poll after the device's return.
        for key, restart in self.devices.items():
            device = snapshot.devices[key]
            if restart.timed_out and not restart.reported_late and device.connected and device.version == restart.target:
                restart.reported_late = restart.returned = True
                restart.expires = min(restart.expires, now + _RETURN_GRACE)
                events.append({
                    "time": now, "source": "fleet", "category": "upgrade", "severity": "notice",
                    "title": f"{device.identity} reached RouterOS {restart.target} after the job timed out",
                    "device_key": key, "device_name": device.identity, "message": "",
                    "data": {"event": "late_success", "job_id": restart.job, "version": restart.target},
                })
