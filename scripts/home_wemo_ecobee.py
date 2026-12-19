"""Local smart-home control: ecobee over HomeKit, Wemo plugs over pywemo. No cloud, no API keys.
Requires: pip install aiohomekit pywemo

All devices are configured in the MY DEVICES section below.

Flask usage:
    from scripts.home_wemo_ecobee import get_device, warm_up, DEVICES, DeviceError
    warm_up()                                    # once at startup: pre-connects Wemo plugs
    get_device("plug1").set_power("on")          # on|off|toggle
    get_device("plug1").status()                 # {"alias", "name", "on", ...}
    get_device("ecobee").status()                # temps, mode, setpoints
    get_device("ecobee").set_mode("heat")        # off|heat|cool|auto
    get_device("ecobee").set_temperature(70)     # F
  Calls are blocking and thread-safe; catch DeviceError for a clean JSON error.

CLI (--alias defaults to ecobee; put it before the command):
  python scripts/home_wemo_ecobee.py devices                  # configured devices
  python scripts/home_wemo_ecobee.py status
  python scripts/home_wemo_ecobee.py sensors
  python scripts/home_wemo_ecobee.py mode heat                # off|heat|cool|auto
  python scripts/home_wemo_ecobee.py set-temp 70              # target for heat/cool mode (F)
  python scripts/home_wemo_ecobee.py set-temp --heat 68 --cool 75   # range for auto mode (F)
  python scripts/home_wemo_ecobee.py selftest
  python scripts/home_wemo_ecobee.py --alias plug1 power on   # on|off|toggle
  python scripts/home_wemo_ecobee.py --alias plug1 status

HomeKit (ecobee) one-time: fill homekit_code in DEVICES; the first command auto-pairs.
  python scripts/home_wemo_ecobee.py discover                 # find HomeKit device_id
  python scripts/home_wemo_ecobee.py unpair

Find Wemo plugs and their IPs/ports:
  python -c "import pywemo; [print(d.name, d.host, d.port) for d in pywemo.discover_devices()]"
"""

import argparse
import asyncio
import contextlib
import json
import re
import sys
import threading
from pathlib import Path

INSTANCE_DIR = Path(__file__).resolve().parent.parent / "instance"
DEFAULT_PAIRING_FILE = INSTANCE_DIR / "ecobee_homekit.json"
DEFAULT_ALIAS = "ecobee"

# ======================= MY DEVICES =======================
# transport "homekit": device_id from `discover`; first command auto-pairs with homekit_code.
# transport "wemo":    host = plug IP (reserve it in the router's DHCP settings);
#                      optional port skips port probing; name must match the Wemo app name.
DEVICES = {
    "ecobee": {
        "transport": "homekit",
        "name": "Thermostat",
        "model": "ecobee3 lite",
        "device_id": "0b:68:46:a6:d2:a3",
        "homekit_code": "",
    },
    "plug1": {
        "transport": "wemo",
        "name": "Plug 1",
        "model": "Wemo Mini",
        "host": "192.168.0.222",
        "port": 49154,
    },
    "plug2": {
        "transport": "wemo",
        "name": "Plug2",
        "model": "Wemo Mini",
        "host": "192.168.0.205",
        "port": 49153,
    },
}
# ==========================================================

HAP_SUFFIX = "-0000-1000-8000-0026BB765291"

# HomeKit short type codes
SVC_ACCESSORY_INFO = "3E"
SVC_THERMOSTAT = "4A"
SVC_TEMP_SENSOR = "8A"
SVC_HUMIDITY_SENSOR = "82"
SVC_OCCUPANCY_SENSOR = "86"
SVC_OUTLET = "47"
SVC_SWITCH = "49"

CH_NAME = "23"
CH_MODEL = "21"
CH_CURRENT_STATE = "F"
CH_TARGET_STATE = "33"
CH_CURRENT_TEMP = "11"
CH_TARGET_TEMP = "35"
CH_DISPLAY_UNITS = "36"
CH_HUMIDITY = "10"
CH_COOL_THRESHOLD = "D"
CH_HEAT_THRESHOLD = "12"
CH_OCCUPANCY = "71"
CH_ON = "25"
CH_OUTLET_IN_USE = "26"

TARGET_MODES = {0: "off", 1: "heat", 2: "cool", 3: "auto"}
MODE_VALUES = {v: k for k, v in TARGET_MODES.items()}
CURRENT_STATES = {0: "idle", 1: "heating", 2: "cooling"}


class DeviceError(RuntimeError):
    pass


class HomeKitError(DeviceError):
    pass


class WemoError(DeviceError):
    pass


def short_type(t):
    t = t.upper()
    if t.endswith(HAP_SUFFIX):
        t = t[: -len(HAP_SUFFIX)]
    return t.lstrip("0") or "0"


def c_to_f(c):
    return None if c is None else round(c * 9 / 5 + 32, 1)


def f_to_c(f):
    return round((float(f) - 32) * 5 / 9, 1)


def normalize_pin(pin):
    digits = re.sub(r"\D", "", pin)
    if len(digits) != 8:
        raise HomeKitError("HomeKit code must have 8 digits, e.g. 123-45-678")
    return f"{digits[:3]}-{digits[3:5]}-{digits[5:]}"


def index_accessories(accessories):
    """Flatten /accessories JSON into [{aid, name, services: {svc_type: {char_type: char}}}]."""
    result = []
    for acc in accessories:
        services = {}
        for svc in acc.get("services", []):
            chars = {short_type(c["type"]): c for c in svc.get("characteristics", [])}
            services.setdefault(short_type(svc["type"]), chars)
        info = services.get(SVC_ACCESSORY_INFO, {})
        result.append({
            "aid": acc["aid"],
            "name": info.get(CH_NAME, {}).get("value"),
            "model": info.get(CH_MODEL, {}).get("value"),
            "services": services,
        })
    return result


def _value(chars, code):
    return chars.get(code, {}).get("value")


class HomeKitDevice:
    # One HomeKit session at a time: accessories reject overlapping pair-verify sessions
    _lock = threading.Lock()

    def __init__(self, alias=DEFAULT_ALIAS, pairing_file=None):
        self.pairing_file = Path(pairing_file or DEFAULT_PAIRING_FILE)
        self.charmap_file = self.pairing_file.with_name(self.pairing_file.stem + "_charmap.json")
        self.alias = alias

    # ---------- plumbing ----------
    @contextlib.asynccontextmanager
    async def _controller(self):
        # Imported here so Wemo-only use skips the slow aiohomekit/zeroconf import
        from aiohomekit import Controller
        from aiohomekit.characteristic_cache import CharacteristicCacheFile
        from aiohomekit.zeroconf import ZeroconfServiceListener
        from zeroconf.asyncio import AsyncServiceBrowser, AsyncZeroconf

        self.pairing_file.parent.mkdir(parents=True, exist_ok=True)
        zc = AsyncZeroconf()
        controller = Controller(async_zeroconf_instance=zc, char_cache=CharacteristicCacheFile(self.charmap_file))
        async with zc:
            # aiohomekit requires a browser for both IP (tcp) and Thread/CoAP (udp) transports
            browser = AsyncServiceBrowser(
                zc.zeroconf, ["_hap._tcp.local.", "_hap._udp.local."], listener=ZeroconfServiceListener()
            )
            try:
                async with controller:
                    if self.pairing_file.exists():
                        controller.load_data(str(self.pairing_file))
                    yield controller
            finally:
                await browser.async_cancel()

    async def _ensure_paired(self, controller):
        if self.alias in controller.aliases:
            return
        cfg = DEVICES.get(self.alias, {})
        if not cfg.get("device_id") or not cfg.get("homekit_code"):
            raise HomeKitError(
                f"Not paired (alias '{self.alias}') and no device_id/homekit_code in DEVICES")
        discovery = await controller.async_find(cfg["device_id"])
        if discovery.paired:
            raise HomeKitError(
                f"'{self.alias}' is already paired to another controller; reset its HomeKit pairing first")
        finish_pairing = await discovery.async_start_pairing(self.alias)
        pairing = await finish_pairing(normalize_pin(cfg["homekit_code"]))
        # finish_pairing only registers on the transport; save_data reads controller.aliases
        controller.load_pairing(self.alias, pairing.pairing_data)
        controller.save_data(str(self.pairing_file))

    def _pairing(self, controller):
        if self.alias not in controller.aliases:
            raise HomeKitError(f"Not paired (alias '{self.alias}'); run 'pair' first")
        return controller.aliases[self.alias]

    async def _accessories(self, controller):
        await self._ensure_paired(controller)
        data = await self._pairing(controller).list_accessories_and_characteristics()
        return index_accessories(data)

    @staticmethod
    def _thermostat(accessories):
        for acc in accessories:
            if SVC_THERMOSTAT in acc["services"]:
                return acc["aid"], acc["services"][SVC_THERMOSTAT]
        raise HomeKitError("No thermostat service found on paired device")

    @staticmethod
    def _outlet(accessories):
        for acc in accessories:
            for svc_type in (SVC_OUTLET, SVC_SWITCH):
                if CH_ON in acc["services"].get(svc_type, {}):
                    return acc["aid"], acc["services"][svc_type]
        raise HomeKitError("No outlet/switch service found on paired device")

    @staticmethod
    def _check_range(char, value_c, label):
        lo, hi = char.get("minValue"), char.get("maxValue")
        if (lo is not None and value_c < lo) or (hi is not None and value_c > hi):
            raise HomeKitError(f"{label} {c_to_f(value_c)}F outside allowed {c_to_f(lo)}-{c_to_f(hi)}F")

    async def _put(self, controller, writes):
        results = await self._pairing(controller).put_characteristics(writes)
        errors = {f"{a}.{i}": v for (a, i), v in (results or {}).items() if v.get("status", 0) != 0}
        if errors:
            raise HomeKitError(f"Write failed: {errors}")

    @classmethod
    def _run(cls, coro):
        with cls._lock:
            return asyncio.run(coro)

    # ---------- setup ----------
    async def _discover(self, timeout):
        async with self._controller() as controller:
            await asyncio.sleep(timeout)
            found = []
            async for d in controller.async_discover(timeout):
                desc = d.description
                found.append({
                    "name": desc.name,
                    "device_id": desc.id,
                    "model": getattr(desc, "model", None),
                    "category": str(desc.category),
                    "paired": d.paired,
                })
            return found

    def discover(self, timeout=5):
        return self._run(self._discover(timeout))

    async def _pair(self, device_id, pin):
        async with self._controller() as controller:
            if self.alias in controller.aliases:
                raise HomeKitError(f"Alias '{self.alias}' already paired; run 'unpair' first")
            discovery = await controller.async_find(device_id)
            finish_pairing = await discovery.async_start_pairing(self.alias)
            pairing = await finish_pairing(normalize_pin(pin))
            controller.load_pairing(self.alias, pairing.pairing_data)
            controller.save_data(str(self.pairing_file))

    def pair(self, device_id, pin):
        self._run(self._pair(device_id, pin))

    async def _unpair(self):
        async with self._controller() as controller:
            self._pairing(controller)
            await controller.remove_pairing(self.alias)
            controller.save_data(str(self.pairing_file))

    def unpair(self):
        self._run(self._unpair())

    async def _list_paired(self):
        async with self._controller() as controller:
            return sorted(controller.aliases)

    def list_paired(self):
        return self._run(self._list_paired())

    # ---------- reads ----------
    async def _status(self):
        async with self._controller() as controller:
            accessories = await self._accessories(controller)
        if not any(SVC_THERMOSTAT in a["services"] for a in accessories):
            aid, outlet = self._outlet(accessories)
            return {
                "alias": self.alias,
                "name": next(a["name"] for a in accessories if a["aid"] == aid),
                "model": next(a["model"] for a in accessories if a["aid"] == aid),
                "on": bool(_value(outlet, CH_ON)),
                "in_use": None if CH_OUTLET_IN_USE not in outlet else bool(_value(outlet, CH_OUTLET_IN_USE)),
            }
        aid, th = self._thermostat(accessories)
        name = next(a["name"] for a in accessories if a["aid"] == aid)
        return {
            "alias": self.alias,
            "name": name,
            "mode": TARGET_MODES.get(_value(th, CH_TARGET_STATE)),
            "running": CURRENT_STATES.get(_value(th, CH_CURRENT_STATE)),
            "indoor_temp_f": c_to_f(_value(th, CH_CURRENT_TEMP)),
            "target_temp_f": c_to_f(_value(th, CH_TARGET_TEMP)),
            "heat_setpoint_f": c_to_f(_value(th, CH_HEAT_THRESHOLD)),
            "cool_setpoint_f": c_to_f(_value(th, CH_COOL_THRESHOLD)),
            "humidity": _value(th, CH_HUMIDITY),
            "display_units": "F" if _value(th, CH_DISPLAY_UNITS) == 1 else "C",
        }

    def status(self):
        return self._run(self._status())

    async def _sensors(self):
        async with self._controller() as controller:
            accessories = await self._accessories(controller)
        result = []
        for acc in accessories:
            svcs = acc["services"]
            temp = _value(svcs.get(SVC_TEMP_SENSOR, {}), CH_CURRENT_TEMP)
            if temp is None and SVC_THERMOSTAT in svcs:
                temp = _value(svcs[SVC_THERMOSTAT], CH_CURRENT_TEMP)
            occ = _value(svcs.get(SVC_OCCUPANCY_SENSOR, {}), CH_OCCUPANCY)
            hum = _value(svcs.get(SVC_HUMIDITY_SENSOR, {}), CH_HUMIDITY)
            if temp is None and occ is None and hum is None:
                continue
            result.append({
                "name": acc["name"],
                "temp_f": c_to_f(temp),
                "occupied": None if occ is None else bool(occ),
                "humidity": hum,
            })
        return result

    def sensors(self):
        return self._run(self._sensors())

    async def _dump(self):
        async with self._controller() as controller:
            await self._ensure_paired(controller)
            return await self._pairing(controller).list_accessories_and_characteristics()

    def dump(self):
        return self._run(self._dump())

    # ---------- writes ----------
    async def _set_mode(self, mode):
        if mode not in MODE_VALUES:
            raise HomeKitError(f"mode must be one of {list(MODE_VALUES)}")
        async with self._controller() as controller:
            aid, th = self._thermostat(await self._accessories(controller))
            await self._put(controller, [(aid, th[CH_TARGET_STATE]["iid"], MODE_VALUES[mode])])

    def set_mode(self, mode):
        self._run(self._set_mode(mode))

    async def _set_power(self, state):
        async with self._controller() as controller:
            aid, outlet = self._outlet(await self._accessories(controller))
            if state == "toggle":
                on = not bool(_value(outlet, CH_ON))
            else:
                on = state == "on"
            await self._put(controller, [(aid, outlet[CH_ON]["iid"], on)])

    def set_power(self, state):
        """state: on | off | toggle (outlets/switches such as Wemo)."""
        self._run(self._set_power(state))

    async def _set_temperature(self, target_f=None, heat_f=None, cool_f=None):
        async with self._controller() as controller:
            aid, th = self._thermostat(await self._accessories(controller))
            writes = []
            for value_f, code, label in (
                (target_f, CH_TARGET_TEMP, "Target"),
                (heat_f, CH_HEAT_THRESHOLD, "Heat setpoint"),
                (cool_f, CH_COOL_THRESHOLD, "Cool setpoint"),
            ):
                if value_f is None:
                    continue
                if code not in th:
                    raise HomeKitError(f"{label} not supported by this thermostat")
                value_c = f_to_c(value_f)
                self._check_range(th[code], value_c, label)
                writes.append((aid, th[code]["iid"], value_c))
            if not writes:
                raise HomeKitError("Nothing to set")
            await self._put(controller, writes)

    def set_temperature(self, target_f=None, heat_f=None, cool_f=None):
        """target_f applies in heat/cool mode; heat_f/cool_f are the auto-mode range."""
        self._run(self._set_temperature(target_f, heat_f, cool_f))

    # ---------- self test ----------
    async def _selftest(self, test_mode=True, delay=3):
        results = []
        async with self._controller() as controller:
            aid, th = self._thermostat(await self._accessories(controller))
            pairing = self._pairing(controller)

            async def read(code):
                key = (aid, th[code]["iid"])
                data = await pairing.get_characteristics([key])
                return data.get(key, {}).get("value")

            def record(name, ok, expected=None, got=None, note=None):
                results.append({"test": name, "ok": ok, "expected": expected, "got": got, "note": note})

            async def write_verify(name, code, value, show=lambda v: v):
                try:
                    await self._put(controller, [(aid, th[code]["iid"], value)])
                    await asyncio.sleep(delay)
                    got = await read(code)
                    ok = got == value if isinstance(value, int) else got is not None and abs(got - value) < 0.3
                    record(name, ok, show(value), show(got))
                except Exception as exc:
                    record(name, False, show(value), note=str(exc))

            def nudged(code):
                """Original value +1F (or -1F if that exceeds the max), in C."""
                orig_f = c_to_f(th[code]["value"])
                new_c = f_to_c(orig_f + 1)
                if th[code].get("maxValue") is not None and new_c > th[code]["maxValue"]:
                    new_c = f_to_c(orig_f - 1)
                return new_c

            for name, code, show in (
                ("read indoor temp", CH_CURRENT_TEMP, c_to_f),
                ("read humidity", CH_HUMIDITY, None),
                ("read running state", CH_CURRENT_STATE, CURRENT_STATES.get),
                ("read mode", CH_TARGET_STATE, TARGET_MODES.get),
            ):
                if code not in th:
                    record(name, False, note="not exposed by thermostat")
                    continue
                val = await read(code)
                record(name, val is not None, got=show(val) if show else val)

            original = {code: th[code]["value"] for code in
                        (CH_TARGET_STATE, CH_TARGET_TEMP, CH_HEAT_THRESHOLD, CH_COOL_THRESHOLD) if code in th}
            try:
                if test_mode:
                    await write_verify("set mode cool", CH_TARGET_STATE, MODE_VALUES["cool"], TARGET_MODES.get)
                    await write_verify("set mode heat", CH_TARGET_STATE, MODE_VALUES["heat"], TARGET_MODES.get)
                    await write_verify("set mode auto", CH_TARGET_STATE, MODE_VALUES["auto"], TARGET_MODES.get)
                    await write_verify("set mode heat", CH_TARGET_STATE, MODE_VALUES["heat"], TARGET_MODES.get)
                if CH_TARGET_TEMP in th:
                    await write_verify("set target temp", CH_TARGET_TEMP, nudged(CH_TARGET_TEMP), c_to_f)
                for name, code in (("set auto heat setpoint", CH_HEAT_THRESHOLD),
                                   ("set auto cool setpoint", CH_COOL_THRESHOLD)):
                    if code in th:
                        await write_verify(name, code, nudged(code), c_to_f)
            finally:
                # Restore mode first so the target temp lands on the original mode's setpoint
                for code, value in original.items():
                    try:
                        await self._put(controller, [(aid, th[code]["iid"], value)])
                        await asyncio.sleep(1)
                    except Exception as exc:
                        record(f"restore {code}", False, value, note=str(exc))
        return results

    def selftest(self, test_mode=True):
        return self._run(self._selftest(test_mode))


class WemoPlug:
    """Wemo plug over its local UPnP API (pywemo). Connects lazily and reconnects once on failure."""

    def __init__(self, alias, host, name=None, port=None):
        self.alias = alias
        self.host = host
        self.name = name
        self.port = port
        self._dev = None
        self._lock = threading.Lock()

    def _find_via_ssdp(self, pywemo):
        for dev in pywemo.discover_devices():
            if dev.host == self.host or (self.name and dev.name == self.name):
                return dev
        return None

    def _device(self, refresh=False):
        if self._dev is None or refresh:
            import pywemo

            dev = None
            # Pinned port first (fast); Wemo may move to another 4915x port after a reboot, so probe next
            for port in dict.fromkeys(p for p in (self.port, None)):
                url = pywemo.setup_url_for_address(self.host, port)
                dev = pywemo.discovery.device_from_description(url) if url else None
                if dev is not None:
                    break
            if dev is None:
                # SSDP also finds the plug if its IP changed
                dev = self._find_via_ssdp(pywemo)
            if dev is None:
                raise WemoError(f"'{self.alias}' not reachable at {self.host}")
            self._dev, self.host, self.port = dev, dev.host, dev.port
        return self._dev

    def _call(self, fn):
        last = None
        with self._lock:
            for attempt in range(2):
                try:
                    return fn(self._device(refresh=attempt > 0))
                except WemoError:
                    raise
                except Exception as exc:
                    last = exc
        raise WemoError(f"'{self.alias}' ({self.host}) not responding: {last}")

    def _state(self, dev, refresh=True):
        return {
            "alias": self.alias,
            "name": dev.name,
            "model": dev.model_name,
            "host": self.host,
            "port": self.port,
            "on": bool(dev.get_state(force_update=refresh)),
        }

    def status(self):
        return self._call(self._state)

    def set_power(self, state):
        """state: on | off | toggle. Returns the new status."""
        if state not in ("on", "off", "toggle"):
            raise WemoError("state must be on, off or toggle")

        def apply(dev):
            on = not dev.get_state(force_update=True) if state == "toggle" else state == "on"
            if on:
                dev.on()
            else:
                dev.off()
            # pywemo caches the state it just wrote, so no extra read is needed
            return self._state(dev, refresh=False)

        return self._call(apply)

    def connect(self):
        """Pre-connect so the first real request is fast."""
        self._call(lambda dev: None)


_devices = {}
_devices_lock = threading.Lock()


def get_device(alias=DEFAULT_ALIAS):
    """Cached device object for an alias in DEVICES (HomeKitDevice or WemoPlug)."""
    with _devices_lock:
        if alias not in _devices:
            cfg = DEVICES.get(alias)
            if cfg is None:
                raise DeviceError(f"Unknown device '{alias}'; known: {', '.join(DEVICES)}")
            if cfg["transport"] == "wemo":
                _devices[alias] = WemoPlug(alias, cfg["host"], cfg.get("name"), cfg.get("port"))
            elif cfg["transport"] == "homekit":
                _devices[alias] = HomeKitDevice(alias)
            else:
                raise DeviceError(f"Unknown transport '{cfg['transport']}' for '{alias}'")
        return _devices[alias]


def warm_up():
    """Connect to all Wemo plugs in the background (call once at Flask startup)."""
    def run():
        for alias, cfg in DEVICES.items():
            if cfg["transport"] == "wemo":
                with contextlib.suppress(DeviceError):
                    get_device(alias).connect()

    threading.Thread(target=run, name="home-devices-warmup", daemon=True).start()


# ---------- CLI ----------
def _print(obj):
    print(json.dumps(obj, indent=2, default=str))


def _print_dump(data):
    for acc in index_accessories(data):
        print(f"[{acc['aid']}] {acc['name']} ({acc['model']})")
    for acc in data:
        for svc in acc.get("services", []):
            print(f"  {acc['aid']}.{svc['iid']} service {short_type(svc['type'])}")
            for c in svc.get("characteristics", []):
                print(f"    {acc['aid']}.{c['iid']} {short_type(c['type'])} = {c.get('value')!r} "
                      f"[{','.join(c.get('perms', []))}] {c.get('description', '')}")


def build_parser():
    p = argparse.ArgumentParser(description="Local smart-home CLI (ecobee via HomeKit, Wemo via pywemo)")
    p.add_argument("--file", help=f"pairing file (default {DEFAULT_PAIRING_FILE})")
    p.add_argument("--alias", default=DEFAULT_ALIAS)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("discover", help="find HomeKit devices on the LAN")
    s.add_argument("--timeout", type=int, default=5)

    s = sub.add_parser("pair", help="pair using the HomeKit code (defaults from DEVICES)")
    s.add_argument("device_id", nargs="?")
    s.add_argument("pin", nargs="?", help="HomeKit code, e.g. 123-45-678")

    sub.add_parser("devices", help="show configured DEVICES and whether each is paired")

    sub.add_parser("unpair", help="remove pairing for --alias")
    sub.add_parser("list", help="show paired aliases")
    sub.add_parser("status", help="thermostat or plug status for --alias")

    s = sub.add_parser("power", help="plug/switch on, off or toggle")
    s.add_argument("state", choices=("on", "off", "toggle"))
    sub.add_parser("sensors", help="room sensors")
    sub.add_parser("dump", help="list every service and characteristic")

    s = sub.add_parser("mode", help="set HVAC mode")
    s.add_argument("mode", choices=list(MODE_VALUES))

    s = sub.add_parser("set-temp", help="set temperature in F")
    s.add_argument("target", nargs="?", type=float, help="target for heat/cool mode")
    s.add_argument("--heat", type=float, help="auto-mode heat setpoint")
    s.add_argument("--cool", type=float, help="auto-mode cool setpoint")

    s = sub.add_parser("selftest", help="verify reads/writes, then restore original settings")
    s.add_argument("--skip-mode", action="store_true", help="do not switch HVAC modes")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        cfg = DEVICES.get(args.alias)
        if cfg is None:
            raise DeviceError(f"Unknown device '{args.alias}'; known: {', '.join(DEVICES)}")
        if cfg["transport"] == "wemo":
            return _main_wemo(args, get_device(args.alias))
        return _main_homekit(args, HomeKitDevice(args.alias, args.file), cfg)
    except Exception as exc:
        print(f"Error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


def _main_wemo(args, plug):
    if args.cmd == "status":
        _print(plug.status())
    elif args.cmd == "power":
        _print(plug.set_power(args.state))
    elif args.cmd == "devices":
        _print_devices(None)
    else:
        raise WemoError(f"'{args.cmd}' is not available for Wemo plugs (use status or power)")
    return 0


def _print_devices(paired):
    _print([{"alias": a, **{k: v for k, v in d.items() if k != "homekit_code"},
             **({"paired": a in paired} if paired is not None and d["transport"] == "homekit" else {})}
            for a, d in DEVICES.items()])


def _main_homekit(args, hk, cfg):
    if args.cmd == "discover":
        _print(hk.discover(args.timeout))
    elif args.cmd == "pair":
        device_id = args.device_id or cfg.get("device_id")
        pin = args.pin or cfg.get("homekit_code")
        if not device_id or not pin:
            raise HomeKitError(
                f"Need device_id and HomeKit code for '{args.alias}': fill DEVICES or pass them as arguments")
        hk.pair(device_id, pin)
        print(f"Paired as '{args.alias}'. Saved to {hk.pairing_file}")
    elif args.cmd == "devices":
        _print_devices(set(hk.list_paired()))
    elif args.cmd == "unpair":
        hk.unpair()
        print("Unpaired.")
    elif args.cmd == "list":
        _print(hk.list_paired())
    elif args.cmd == "power":
        hk.set_power(args.state)
        _print(hk.status())
    elif args.cmd == "status":
        _print(hk.status())
    elif args.cmd == "sensors":
        _print(hk.sensors())
    elif args.cmd == "dump":
        _print_dump(hk.dump())
    elif args.cmd == "mode":
        hk.set_mode(args.mode)
        _print(hk.status())
    elif args.cmd == "set-temp":
        hk.set_temperature(args.target, args.heat, args.cool)
        _print(hk.status())
    elif args.cmd == "selftest":
        results = hk.selftest(test_mode=not args.skip_mode)
        for r in results:
            detail = ", ".join(f"{k}={r[k]}" for k in ("expected", "got", "note") if r[k] is not None)
            print(f"[{'PASS' if r['ok'] else 'FAIL'}] {r['test']}  {detail}")
        print("\nFinal state:")
        _print(hk.status())
        return 0 if all(r["ok"] for r in results) else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
