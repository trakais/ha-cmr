"""Buttons: check for new RouterOS versions, run an upgrade rule now, reboot a device."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from homeassistant.components.button import ButtonDeviceClass, ButtonEntity, ButtonEntityDescription
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .actions import async_reboot
from .api import CmrApiError
from .const import CONF_ALLOW_UPGRADES, DOMAIN
from .coordinator import CmrConfigEntry, CmrCoordinator
from .entity import CmrDeviceEntity, CmrEntity, async_add_per_device
from .models import RELEASE_CHANNELS, CmrDevice, CmrSnapshot, is_newer, to_bool, unchecked_upgrade_target

CHECK_VERSIONS = ButtonEntityDescription(
    key="check_versions",
    translation_key="check_versions",
    entity_category=EntityCategory.CONFIG,
)
RUN_RULE = ButtonEntityDescription(key="run_rule", translation_key="run_rule")
REBOOT = ButtonEntityDescription(
    key="reboot",
    translation_key="reboot",
    device_class=ButtonDeviceClass.RESTART,
    entity_category=EntityCategory.CONFIG,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: CmrConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    controller_key = entry.unique_id or ""
    async_add_entities([CmrCheckVersionsButton(coordinator, controller_key, CHECK_VERSIONS)])
    if not entry.options.get(CONF_ALLOW_UPGRADES):
        return

    known: set[str] = set()

    @callback
    def add_rules() -> None:
        new = [
            rule_id
            for rule in coordinator.data.upgrade_rules
            if (rule_id := str(rule.get(".id", ""))) and rule_id not in known
        ]
        if new:
            known.update(new)
            async_add_entities(
                CmrRunRuleButton(coordinator, controller_key, rule_id) for rule_id in new
            )

    add_rules()
    entry.async_on_unload(coordinator.async_add_listener(add_rules))
    async_add_per_device(entry, async_add_entities, lambda key: [CmrRebootButton(coordinator, key, REBOOT)])


class CmrCheckVersionsButton(CmrEntity, ButtonEntity):
    """Ask the controller to check its upgrade channels now."""

    async def async_press(self) -> None:
        try:
            await self.coordinator.api.post("cmr/upgrade/version-check", {"duration": "5s"})
        except CmrApiError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="command_failed",
                translation_placeholders={"detail": err.detail},
            ) from err
        await self.coordinator.async_request_refresh()


@dataclass
class RulePlan:
    members: list[CmrDevice]
    upgrades: list[CmrDevice]
    downgrades: list[tuple[CmrDevice, str]]
    stoppers: list[str]

    @classmethod
    def from_rule(cls, snapshot: CmrSnapshot, rule: dict[str, Any]) -> RulePlan:
        members = snapshot.rule_members(rule)
        pin = rule.get("channel")
        if pin in RELEASE_CHANNELS:
            pin = None
        upgrades, downgrades, stoppers = [], [], []
        stop = rule.get("fail-policy") not in {"continue", "continue-order"}
        for device in members:
            target = pin or device.available_version
            newer = is_newer(target, device.version)
            if newer:
                upgrades.append(device)
            elif target and device.version and target != device.version:
                downgrades.append((device, target))
            if stop and (not device.connected or not newer):
                stoppers.append(device.identity)
        return cls(members, upgrades, downgrades, stoppers)


class CmrRunRuleButton(CmrEntity, ButtonEntity):
    """Start an upgrade rule's job now (`/cmr/upgrade/trigger`).

    Refuses while any covered device would be moved to an *older* version: the
    controller treats any different version as an upgrade.
    """

    def __init__(self, coordinator: CmrCoordinator, controller_key: str, rule_id: str) -> None:
        super().__init__(coordinator, controller_key, RUN_RULE, f"run_rule_{rule_id}")
        self._rule_id = rule_id

    @property
    def rule(self) -> dict[str, Any] | None:
        return next(
            (r for r in self.coordinator.data.upgrade_rules if str(r.get(".id")) == self._rule_id),
            None,
        )

    @property
    def available(self) -> bool:
        return super().available and self.rule is not None

    @property
    def name(self) -> str | None:
        rule = self.rule
        return f"Run upgrade rule {rule.get('name')}" if rule else None

    @property
    def icon(self) -> str:
        return "mdi:play-circle-outline"

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        rule = self.rule
        if rule is None:
            return None
        plan = RulePlan.from_rule(self.coordinator.data, rule)
        return {
            "devices": [d.identity for d in plan.members],
            "would_upgrade": [d.identity for d in plan.upgrades],
            "would_downgrade": [d.identity for d, _ in plan.downgrades],
            "would_stop": plan.stoppers,
        }

    async def async_press(self) -> None:
        try:
            snapshot = await self.coordinator.async_upgrade_snapshot("cmr/device", "cmr/upgrade")
        except CmrApiError as err:
            raise HomeAssistantError(translation_domain=DOMAIN, translation_key="command_failed",
                                     translation_placeholders={"detail": err.detail}) from err
        rule = next((r for r in snapshot.upgrade_rules if r.get(".id") == self._rule_id), None)
        if rule is None:
            raise HomeAssistantError(translation_domain=DOMAIN, translation_key="device_gone")
        if to_bool(rule.get("disabled")):
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="rule_disabled",
                translation_placeholders={"rule": str(rule.get("name"))},
            )
        plan = RulePlan.from_rule(snapshot, rule)
        if plan.members and (blocked := unchecked_upgrade_target(rule.get("channel"), plan.members)):
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="unsupported_version",
                translation_placeholders={"version": blocked},
            )
        if plan.downgrades:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="rule_would_downgrade",
                translation_placeholders={
                    "rule": str(rule.get("name")),
                    "devices": ", ".join(f"{d.identity} ({d.version} → {v})" for d, v in plan.downgrades),
                },
            )
        if not plan.upgrades:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="rule_nothing_to_do",
                translation_placeholders={"rule": str(rule.get("name"))},
            )
        if plan.stoppers:
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="rule_would_stop",
                translation_placeholders={"rule": str(rule.get("name")), "devices": ", ".join(plan.stoppers)},
            )
        try:
            await self.coordinator.api.post("cmr/upgrade/trigger", {"numbers": self._rule_id})
        except CmrApiError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="command_failed",
                translation_placeholders={"detail": err.detail},
            ) from err
        await self.coordinator.async_request_refresh()


class CmrRebootButton(CmrDeviceEntity, ButtonEntity):
    """Reboot one device through the controller (`/cmr/device/reboot`)."""

    @property
    def available(self) -> bool:
        device = self.device
        return super().available and device is not None and device.connected and not device.pending

    async def async_press(self) -> None:
        device = self.device
        if device is None:
            raise HomeAssistantError(translation_domain=DOMAIN, translation_key="device_gone")
        try:
            await async_reboot(self.coordinator.api, device.rest_id)
        except CmrApiError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="reboot_failed",
                translation_placeholders={"device": device.identity, "detail": err.detail},
            ) from err
        await self.coordinator.async_request_refresh()
