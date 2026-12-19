import json
import os
import re
import subprocess
import threading
from flask import Blueprint, current_app, jsonify, render_template, request

remote_bp = Blueprint('remote_control', __name__)

CONFIG_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'data', 'remote_control.json')
_switch_cache = {}
_switch_lock = threading.Lock()

KEY_MAP = {
    'power': '26',
    'wake': '224',
    'sleep': '223',
    'home': '3',
    'back': '4',
    'menu': '82',
    'up': '19',
    'down': '20',
    'left': '21',
    'right': '22',
    'select': '23',
    'vol_up': '24',
    'vol_down': '25',
    'mute': '164',
    'play_pause': '85',
    'rewind': '89',
    'fast_forward': '90',
    # --- HDMI & Source Inputs ---
    'hdmi1': '243',
    'hdmi2': '244',
    'hdmi3': '245',
    'hdmi4': '246',
    'input_menu': '178',  # Opens TV Input source selection menu
}



def load_config():
    with open(CONFIG_PATH, 'r', encoding='utf-8') as config_file:
        return json.load(config_file)


def load_tv_config():
    tv = load_config()['tv']
    return {
        'ip': tv['ip'],
        'port': str(tv.get('adb_port', 5555)),
        'adb_bin': tv.get('adb_executable', 'adb'),
        'timeout': int(tv.get('timeout_seconds', 15))
    }


def run_adb(cmd_args, timeout=None):
    """Executes an adb command with output capture."""
    cfg = load_tv_config()
    adb_bin = cfg['adb_bin']
    t = timeout or cfg['timeout']

    try:
        result = subprocess.run(
            [adb_bin] + cmd_args,
            capture_output=True,
            text=True,
            timeout=t
        )
        output = (result.stdout or '') + (result.stderr or '')
        return result.returncode == 0, output.strip()
    except subprocess.TimeoutExpired:
        return False, "ADB command timed out"
    except FileNotFoundError:
        return False, f"'{adb_bin}' executable not found"
    except Exception as e:
        return False, str(e)


def reconnect_tv():
    """Clears stale ADB sockets and reconnects to the TV."""
    cfg = load_tv_config()
    target = f"{cfg['ip']}:{cfg['port']}"
    # Disconnect first to clear any stale or offline socket
    run_adb(['disconnect', target], timeout=5)
    success, output = run_adb(['connect', target], timeout=10)
    return success and ('connected to' in output or 'already connected to' in output), output


@remote_bp.route('/rc', methods=['GET'])
def remote_page():
    config = load_config()
    return render_template('rc.html', tv_name=config['tv'].get('name', 'TV'),
                           sonos_name=config['sonos'].get('name', 'Sonos'))


@remote_bp.route('/rc/api/tv/status', methods=['GET'])
def tv_status():
    cfg = load_tv_config()
    target = f"{cfg['ip']}:{cfg['port']}"
    success, output = run_adb(['-s', target, 'shell', 'dumpsys', 'power'], timeout=5)
    if not success:
        connected, _ = reconnect_tv()
        if connected:
            success, output = run_adb(['-s', target, 'shell', 'dumpsys', 'power'], timeout=5)
    if success:
        match = re.search(r'\bmWakefulness=(Awake|Asleep|Dozing)\b', output, re.IGNORECASE)
        if match:
            return jsonify({'success': True, 'state': 'on' if match.group(1).lower() == 'awake' else 'off'})
    return jsonify({'success': False, 'state': 'unavailable'}), 503


@remote_bp.route('/rc/api/connect', methods=['POST'])
def api_connect():
    ok, out = reconnect_tv()
    return jsonify({'success': ok, 'output': out})


@remote_bp.route('/rc/api/command', methods=['POST'])
def send_command():
    data = request.get_json(silent=True) or {}
    key = data.get('command')

    if not key or key not in KEY_MAP:
        return jsonify({'success': False, 'error': f'Invalid key: {key}'}), 400

    cfg = load_tv_config()
    target = f"{cfg['ip']}:{cfg['port']}"
    keycode = KEY_MAP[key]

    # Attempt 1: Send keyevent directly
    success, output = run_adb(['-s', target, 'shell', 'input', 'keyevent', keycode], timeout=5)

    # Attempt 2: If device was not found or offline, reconnect and retry
    if not success and any(err in output.lower() for err in ['not found', 'offline', 'error', 'no devices']):
        connected, connect_out = reconnect_tv()
        if not connected:
            return jsonify({
                'success': False,
                'error': 'TV unavailable'
            }), 500
        
        # Retry keyevent after fresh connection
        success, output = run_adb(['-s', target, 'shell', 'input', 'keyevent', keycode], timeout=5)

    if success:
        return jsonify({'success': True, 'command': key, 'code': keycode})
    return jsonify({'success': False, 'error': 'TV command failed'}), 500


@remote_bp.route('/rc/api/sonos', methods=['POST'])
def sonos_command():
    command = (request.get_json(silent=True) or {}).get('command')
    if command not in ('vol_up', 'vol_down', 'mute'):
        return jsonify({'success': False, 'error': 'Invalid Sonos command'}), 400

    try:
        import soco
        from scripts.home_sonos import SonosController

        controller = SonosController(load_config()['sonos']['ip'])
        if command == 'vol_up':
            volume = controller.volume_up()
        elif command == 'vol_down':
            volume = controller.volume_down()
        else:
            speaker = controller.coordinator
            speaker.mute = not speaker.mute
            return jsonify({'success': True, 'muted': speaker.mute})
        return jsonify({'success': True, 'volume': volume})
    except Exception:
        current_app.logger.exception('Remote Sonos request failed')
        return jsonify({'success': False, 'error': 'Sonos unavailable'}), 500


def switch_devices():
    return {(device['provider'], device['alias']): device
            for device in load_config().get('switches', [])}


def get_switch(provider, alias, config):
    cache_key = (provider, alias, json.dumps(config, sort_keys=True))
    with _switch_lock:
        if cache_key not in _switch_cache:
            if provider == 'kasa':
                from scripts.home_kasa import KasaDevice

                device = KasaDevice(alias, config['host'], config.get('child'))
            elif provider == 'wemo':
                from scripts.home_wemo_ecobee import WemoPlug

                device = WemoPlug(alias, config['host'], config.get('device_name'), config.get('port'))
            else:
                raise ValueError('Unknown provider')
            _switch_cache[cache_key] = device
        return _switch_cache[cache_key]


@remote_bp.route('/rc/api/switches', methods=['GET'])
def list_switches():
    devices = [
        {'provider': provider, 'alias': alias, 'name': config.get('name', alias)}
        for (provider, alias), config in switch_devices().items()
    ]
    return jsonify({'success': True, 'devices': devices})


@remote_bp.route('/rc/api/switches/<provider>/<alias>', methods=['GET', 'POST'])
def switch_control(provider, alias):
    state = None
    if request.method == 'POST':
        state = (request.get_json(silent=True) or {}).get('state')
        if state not in ('on', 'off'):
            return jsonify({'success': False, 'error': 'Invalid switch state'}), 400

    try:
        config = switch_devices().get((provider, alias))
        if config is None:
            return jsonify({'success': False, 'error': 'Unknown switch'}), 404

        device = get_switch(provider, alias, config)
        result = device.set_power(state) if state else device.status()
        return jsonify({'success': True, 'device': {'on': result['on']}})
    except Exception:
        current_app.logger.exception('Remote switch request failed: %s/%s', provider, alias)
        return jsonify({'success': False, 'error': 'Device unavailable'}), 503
