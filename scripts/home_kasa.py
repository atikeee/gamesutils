"""Local TP-Link Kasa control (python-kasa). No cloud. Requires: pip install python-kasa

Supports plugs, switches, dimmers, bulbs/light strips (brightness, color temp, color) and
individual outlets of power strips. Add devices in the MY DEVICES section below;
capabilities are auto-detected.

Flask usage:
    from scripts.home_kasa import get_device, status_all, DEVICES, KasaError
    get_device("bedroom_top").set_power("toggle")   # on|off|toggle
    get_device("bedroom_top").set_brightness(60)    # 1-100
    get_device("some_bulb").set_color_temp(2700)    # kelvin
    get_device("some_bulb").set_color(240, 100)     # hue 0-360, saturation 0-100[, brightness]
    get_device("bedroom_top").status()              # {"alias", "on", "brightness", "supports", ...}
    status_all()                                    # every device; errors reported per device
  Calls are blocking and thread-safe; catch KasaError for a clean JSON error.

CLI (--alias defaults to bedroom_top; put it before the command):
  python scripts/home_kasa.py devices
  python scripts/home_kasa.py discover                       # scan LAN for Kasa devices
  python scripts/home_kasa.py status-all
  python scripts/home_kasa.py status
  python scripts/home_kasa.py power on                       # on|off|toggle
  python scripts/home_kasa.py brightness 60
  python scripts/home_kasa.py --alias some_bulb color-temp 2700
  python scripts/home_kasa.py --alias some_bulb color 240 100 [80]
"""

import argparse
import asyncio
import contextlib
import json
import sys
import threading

DEFAULT_ALIAS = "bedroom_top"
TIMEOUT = 10

# ======================= MY DEVICES =======================
# To add a device: run `discover`, then add an entry with a short alias (used in CLI/URLs).
#   host  = device IP (reserve it in the router's DHCP settings)
#   child = optional, for one outlet of a power strip (HS300/KP303/...): index (0-based) or outlet name
# name/model/mac are informational.
DEVICES = {
    "bedroom_top": {
        "name": "Bedroom top",
        "model": "HS220",
        "host": "192.168.0.249",
        "mac": "10:27:F5:8A:69:A8",
    },
    # "desk_lamp":   {"name": "Desk lamp", "model": "KL130", "host": "192.168.0.x"},
    # "strip_tv":    {"name": "TV", "model": "HS300", "host": "192.168.0.y", "child": 0},
    # "strip_xmas":  {"name": "Xmas", "model": "HS300", "host": "192.168.0.y", "child": "Xmas tree"},
}
# ==========================================================


class KasaError(RuntimeError):
    pass


# python-kasa connections are bound to the event loop that opened them, so all
# calls run on one long-lived background loop and connections are reused.
_loop = None
_loop_lock = threading.Lock()


def _run(coro, timeout=TIMEOUT):
    global _loop
    with _loop_lock:
        if _loop is None:
            _loop = asyncio.new_event_loop()
            threading.Thread(target=_loop.run_forever, name="kasa-loop", daemon=True).start()
    try:
        return asyncio.run_coroutine_threadsafe(coro, _loop).result(timeout)
    except TimeoutError as exc:
        raise KasaError(f"Timed out after {timeout}s") from exc


class KasaDevice:
    def __init__(self, alias, host, child=None):
        self.alias = alias
        self.host = host
        self.child = child
        self._dev = None
        self._lock = None  # asyncio.Lock, created on the kasa loop

    async def _reset(self):
        if self._dev is not None:
            with contextlib.suppress(Exception):
                await self._dev.disconnect()
        self._dev = None

    async def _connected(self):
        from kasa import Device

        if self._dev is None:
            self._dev = await Device.connect(host=self.host)
        else:
            await self._dev.update()
        return self._target(self._dev)

    def _target(self, dev):
        """The device itself, or the configured outlet of a power strip."""
        if self.child is None:
            return dev
        children = getattr(dev, "children", None) or []
        if isinstance(self.child, int):
            if 0 <= self.child < len(children):
                return children[self.child]
        else:
            for c in children:
                if c.alias == self.child:
                    return c
        names = [c.alias for c in children]
        raise KasaError(f"'{self.alias}': outlet {self.child!r} not found on {self.host}; outlets: {names}")

    async def _refresh(self, target):
        # Child outlets are refreshed through their parent
        await self._dev.update()
        return self._target(self._dev) if self.child is not None else target

    async def _call(self, fn):
        if self._lock is None:
            self._lock = asyncio.Lock()
        last = None
        async with self._lock:
            for _ in range(2):
                try:
                    return await fn(await self._connected())
                except KasaError:
                    raise
                except Exception as exc:
                    last = exc
                    await self._reset()
        raise KasaError(f"'{self.alias}' ({self.host}) not responding: {last}")

    @staticmethod
    def _light(dev):
        from kasa import Module

        return dev.modules.get(Module.Light) if hasattr(dev, "modules") else None

    @classmethod
    def _supports(cls, dev, feature):
        """feature: brightness | color_temp | hsv. Works across python-kasa versions."""
        light = cls._light(dev)
        if light is None:
            return False
        if hasattr(light, "has_feature"):
            return light.has_feature(feature)
        legacy = {"brightness": "is_dimmable", "color_temp": "is_variable_color_temp", "hsv": "is_color"}
        return bool(getattr(light, legacy[feature], False))

    def _state(self, dev):
        light = self._light(dev)
        supports = [f for f in ("brightness", "color_temp", "hsv") if self._supports(dev, f)]
        state = {
            "alias": self.alias,
            "name": dev.alias,
            "model": dev.model,
            "host": self.host,
            "on": dev.is_on,
            "supports": ["power", *supports],
        }
        if "brightness" in supports:
            state["brightness"] = light.brightness
        if "color_temp" in supports:
            state["color_temp"] = light.color_temp
            rng = getattr(light, "valid_temperature_range", None)
            if rng:
                state["color_temp_range"] = [rng[0], rng[1]]
        if "hsv" in supports:
            h, s, v = light.hsv
            state["hsv"] = {"hue": h, "saturation": s, "value": v}
        return state

    def _light_action(self, feature, action):
        """Run action(light) on a light that supports feature, turn it on, return new status."""
        async def fn(dev):
            if not self._supports(dev, feature):
                raise KasaError(f"'{self.alias}' does not support {feature}")
            await action(self._light(dev))
            if not dev.is_on:
                await dev.turn_on()
            return self._state(await self._refresh(dev))

        return _run(self._call(fn))

    def status(self):
        async def fn(dev):
            return self._state(dev)

        return _run(self._call(fn))

    def set_power(self, state):
        """state: on | off | toggle. Returns the new status."""
        if state not in ("on", "off", "toggle"):
            raise KasaError("state must be on, off or toggle")

        async def fn(dev):
            on = not dev.is_on if state == "toggle" else state == "on"
            await (dev.turn_on() if on else dev.turn_off())
            return self._state(await self._refresh(dev))

        return _run(self._call(fn))

    def set_brightness(self, level):
        """level: 1-100. Also turns the light on."""
        level = int(level)
        if not 1 <= level <= 100:
            raise KasaError("brightness must be 1-100")
        return self._light_action("brightness", lambda light: light.set_brightness(level))

    def set_color_temp(self, kelvin):
        """kelvin: e.g. 2700 (warm) - 6500 (cool); range depends on the bulb."""
        kelvin = int(kelvin)

        async def action(light):
            rng = getattr(light, "valid_temperature_range", None)
            if rng and not rng[0] <= kelvin <= rng[1]:
                raise KasaError(f"color temp must be {rng[0]}-{rng[1]}K")
            await light.set_color_temp(kelvin)

        return self._light_action("color_temp", action)

    def set_color(self, hue, saturation, value=None):
        """hue 0-360, saturation 0-100, value (brightness) 1-100 optional."""
        hue, saturation = int(hue), int(saturation)
        if not (0 <= hue <= 360 and 0 <= saturation <= 100):
            raise KasaError("hue must be 0-360 and saturation 0-100")
        if value is not None and not 1 <= int(value) <= 100:
            raise KasaError("value must be 1-100")

        async def action(light):
            v = int(value) if value is not None else light.hsv[2] or 100
            await light.set_hsv(hue, saturation, v)

        return self._light_action("hsv", action)


_devices = {}
_devices_lock = threading.Lock()


def get_device(alias=DEFAULT_ALIAS):
    """Cached KasaDevice for an alias in DEVICES."""
    with _devices_lock:
        if alias not in _devices:
            cfg = DEVICES.get(alias)
            if cfg is None:
                raise KasaError(f"Unknown device '{alias}'; known: {', '.join(DEVICES)}")
            _devices[alias] = KasaDevice(alias, cfg["host"], cfg.get("child"))
        return _devices[alias]


def status_all():
    """Status of every configured device; an unreachable device gets an "error" entry instead."""
    result = []
    for alias, cfg in DEVICES.items():
        try:
            result.append(get_device(alias).status())
        except KasaError as exc:
            result.append({"alias": alias, "name": cfg.get("name"), "host": cfg["host"], "error": str(exc)})
    return result


def discover(timeout=5):
    from kasa import Discover

    async def scan():
        found = await Discover.discover(discovery_timeout=timeout)
        result = []
        for host, dev in found.items():
            with contextlib.suppress(Exception):
                await dev.update()
            result.append({"name": dev.alias, "model": dev.model, "host": host, "mac": dev.mac, "on": dev.is_on,
                           "outlets": [c.alias for c in getattr(dev, "children", None) or []]})
            with contextlib.suppress(Exception):
                await dev.disconnect()
        return result

    return _run(scan(), timeout=timeout + TIMEOUT)


# ---------- CLI ----------
def _print(obj):
    print(json.dumps(obj, indent=2, default=str))


def build_parser():
    p = argparse.ArgumentParser(description="Local TP-Link Kasa CLI")
    p.add_argument("--alias", default=DEFAULT_ALIAS)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("devices", help="show configured DEVICES")
    s = sub.add_parser("discover", help="scan the LAN for Kasa devices")
    s.add_argument("--timeout", type=int, default=5)
    sub.add_parser("status", help="state and capabilities of --alias")
    sub.add_parser("status-all", help="state of every configured device")
    s = sub.add_parser("power", help="on, off or toggle")
    s.add_argument("state", choices=("on", "off", "toggle"))
    s = sub.add_parser("brightness", help="set brightness 1-100 (turns on)")
    s.add_argument("level", type=int)
    s = sub.add_parser("color-temp", help="set white color temperature in kelvin (bulbs)")
    s.add_argument("kelvin", type=int)
    s = sub.add_parser("color", help="set color: hue 0-360, saturation 0-100, [brightness 1-100]")
    s.add_argument("hue", type=int)
    s.add_argument("saturation", type=int)
    s.add_argument("value", type=int, nargs="?")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.cmd == "devices":
            _print([{"alias": a, **d} for a, d in DEVICES.items()])
        elif args.cmd == "discover":
            _print(discover(args.timeout))
        elif args.cmd == "status":
            _print(get_device(args.alias).status())
        elif args.cmd == "status-all":
            _print(status_all())
        elif args.cmd == "power":
            _print(get_device(args.alias).set_power(args.state))
        elif args.cmd == "brightness":
            _print(get_device(args.alias).set_brightness(args.level))
        elif args.cmd == "color-temp":
            _print(get_device(args.alias).set_color_temp(args.kelvin))
        elif args.cmd == "color":
            _print(get_device(args.alias).set_color(args.hue, args.saturation, args.value))
    except Exception as exc:
        print(f"Error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
