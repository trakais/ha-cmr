"""Events from what changed between two polls of the controller.

Pure Python (no Home Assistant imports), so every kind of change is tested.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from .models import CmrDevice, CmrSnapshot, is_newer

# Alert rule severity -> timeline severity.
ALERT_SEVERITY = {"critical": "error", "high": "warning", "medium": "notice", "low": "info"}


def diff_snapshots(
    old: CmrSnapshot, new: CmrSnapshot, now: datetime, pushed: frozenset[str] = frozenset()
) -> list[dict[str, Any]]:
    """Devices, alert rules and upgrade jobs that changed since the last poll.

    `pushed`: ids of rules whose HTTP action reaches this Home Assistant; their
    occurrences arrive one by one as pushed alerts, so they aren't counted here.
    """
    events: list[dict[str, Any]] = []
    controller_key = new.controller.key if new.controller else None

    # Positional-only, so event data may use any key (e.g. a rule's "severity").
    def add(
        category: str, severity: str, title: str, device: CmrDevice | None = None, /, **data: Any
    ) -> None:
        events.append(
            {
                "time": now,
                "source": "fleet",
                "category": category,
                "severity": severity,
                "title": title,
                "message": "",
                "data": data,
                "device_key": device.key if device else controller_key,
                "device_name": device.identity if device else None,
            }
        )

    pending_rows = {d.rest_id: d for d in old.devices.values() if d.unpaired and d.rest_id}
    paired_keys = set()
    for key, device in new.devices.items():
        before = old.devices.get(key)
        if before is None and not device.unpaired:
            pending = pending_rows.get(device.rest_id)
            if pending and pending.same_pairing_device(device):
                before = pending
                paired_keys.add(before.key)
        label = device.identity
        if before is None:
            if device.unpaired:
                where = "on the controller" if device.pending else "on the device"
                add(
                    "device", "notice", f"{label} is waiting to be paired (approve {where})", device,
                    event="pending", approve=where,
                )
            else:
                add("device", "notice", f"New device {label} ({device.board or 'unknown model'})", device, event="added")
            continue
        if before.unpaired and not device.unpaired:
            add("device", "notice", f"{label} was paired", device, event="paired")
        if before.connected and not device.connected:
            add("device", "warning", f"{label} disconnected from the controller", device, event="disconnected")
        elif not before.connected and device.connected:
            add("device", "info", f"{label} is back online", device, event="connected")
        if device.uptime is not None and before.uptime is not None and device.uptime + 60 < before.uptime:
            add("device", "notice", f"{label} rebooted", device, event="rebooted", uptime=device.uptime)
        if device.version and before.version and device.version != before.version:
            verb = "upgraded" if is_newer(device.version, before.version) else "changed"
            add(
                "upgrade", "notice", f"{label} {verb} from {before.version} to {device.version}",
                device, event="version", old=before.version, new=device.version,
            )
    for key, device in old.devices.items():
        if key not in new.devices and key not in paired_keys:
            add("device", "warning", f"{device.identity} removed from the controller", device, event="removed")

    for rule_id, rule in new.alerts.items():
        before = old.alerts.get(rule_id)
        if before is None:
            continue
        if rule.kind == "event":
            # Event alerts never stay active: their occurrences show in `fired`.
            count = rule.fired - before.fired
            if count > 0 and rule_id not in pushed:
                add(
                    "alert", ALERT_SEVERITY.get(rule.severity, "notice"),
                    f"Alert {rule.name} fired" + (f" {count} times" if count > 1 else ""),
                    event="fired", rule=rule.name, rule_id=rule_id, severity=rule.severity, count=count,
                )
        elif not before.devices_on and rule.devices_on:
            add(
                "alert", ALERT_SEVERITY.get(rule.severity, "notice"),
                f"Alert {rule.name} active on {rule.devices_on} device(s)",
                event="active", rule=rule.name, rule_id=rule_id, severity=rule.severity,
            )
        elif before.devices_on and not rule.devices_on:
            add("alert", "info", f"Alert {rule.name} cleared", event="cleared", rule=rule.name, rule_id=rule_id)
        if rule.action_failures > before.action_failures:
            add(
                "alert", "warning", f"Alert {rule.name}: action failed", event="action_failed",
                rule=rule.name, rule_id=rule_id, failures=rule.action_failures,
            )

    old_jobs = {str(job.get(".id")): job for job in old.upgrade_jobs}
    for job in new.upgrade_jobs:
        job_id = str(job.get(".id"))
        target = job.get("channel") or "?"
        labels = job.get("labels") or "all"
        before = old_jobs.get(job_id)
        if before is None:
            add(
                "upgrade", "notice", f"Upgrade job to {target} for {labels}: {job.get('state', 'created')}",
                event="job", job_id=job_id, state=job.get("state"),
            )
        elif before.get("state") != job.get("state"):
            success = job.get("success") or ""
            ok, _, total = success.partition("/")
            failed = ok.isdigit() and total.isdigit() and int(ok) < int(total)
            add(
                "upgrade", "warning" if failed else "notice",
                f"Upgrade job to {target} for {labels}: {job.get('state')}"
                + (f" ({success} succeeded)" if success else ""),
                event="job", job_id=job_id, state=job.get("state"), success=success,
            )
    return events
