from dashboard import PROJECT_ROOT, dashboard_tile
from flask import abort, jsonify, redirect, render_template, request, send_from_directory, session, url_for
from collections import Counter
from routes.catan_dice import reset_dice_history, roll_number_dice
from functools import wraps
import hashlib
import hmac
import json
import os
import secrets
import string
import random
import time
from threading import RLock, get_ident

CATAN_DATA_DIR = os.path.join(PROJECT_ROOT, "data", "catan")
JSON_BOARD_STATE_FILE = os.path.join(CATAN_DATA_DIR, "catan_board_state.json")
JSON_PLAY_STATE_FILE = os.path.join(CATAN_DATA_DIR, "catan_play_state.json")
PLAYER_REGISTRY_FILE = os.path.join(CATAN_DATA_DIR, "catan_player_registry.json")
PLAYER_COLOR_OPTIONS = [
    {"name": "Red", "value": "#D64545", "bg": "#000000"},
    {"name": "Black", "value": "#000000", "bg": "#FFFFFF"},
    {"name": "White", "value": "#FFFFFF", "bg": "#000000"},
    {"name": "Green", "value": "#218C63", "bg": "#000000"},
    {"name": "Yellow", "value": "#F1C40F", "bg": "#000000"},
    {"name": "Purple", "value": "#8B5FBF", "bg": "#FFFFFF"},
    {"name": "Blue", "value": "#2563EB", "bg": "#FFFFFF"},
]

BOARD_COLUMNS = {
    4: {q: (max(-2, -2 - q), min(2, 2 - q)) for q in range(-2, 3)},
    6: {-3: (0, 2), -2: (-1, 2), -1: (-2, 2), 0: (-3, 2), 1: (-3, 1), 2: (-3, 0), 3: (-3, -1)},
}
TILE_COUNTS = {
    4: {'wood': 4, 'sheep': 4, 'hay': 4, 'brick': 3, 'rock': 3, 'desert': 1},
    6: {'wood': 6, 'sheep': 6, 'hay': 6, 'brick': 5, 'rock': 5, 'desert': 2},
}
NUMBER_TOKENS = {
    4: [2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12],
    6: [2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 8, 8, 8, 9, 9, 9, 10, 10, 10, 11, 11, 11, 12, 12],
}


#DEFAULT_PLAYER_COLORS = [option["value"] for option in PLAYER_COLOR_OPTIONS[:4]]
DEFAULT_PLAYER_COLORS = [option["value"] for option in PLAYER_COLOR_OPTIONS]
#f"player{seat}": DEFAULT_PLAYER_COLORS[(seat - 1) % len(DEFAULT_PLAYER_COLORS)]

STARTING_HAND = []
DEBUG_FORCE_ROLL_SEVEN = False  # TEMP DEBUG: set True for robber testing.
USE_BALANCED_DICE_POOL = True
CATAN_REGISTRY_LOCK = RLock()
BOARD_COLUMNS = {
    4: {q: (max(-2, -2 - q), min(2, 2 - q)) for q in range(-2, 3)},
    6: {-3: (0, 2), -2: (-1, 2), -1: (-2, 2), 0: (-3, 2), 1: (-3, 1), 2: (-3, 0), 3: (-3, -1)},
}
TILE_COUNTS = {
    4: {'wood': 4, 'sheep': 4, 'hay': 4, 'brick': 3, 'rock': 3, 'desert': 1},
    6: {'wood': 6, 'sheep': 6, 'hay': 6, 'brick': 5, 'rock': 5, 'desert': 2},
}
NUMBER_TOKENS = {
    4: [2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12],
    6: [2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 8, 8, 8, 9, 9, 9, 10, 10, 10, 11, 11, 11, 12, 12],
}

def generate_catan_board(player_count):
    positions = [(q, r) for q, (first, last) in BOARD_COLUMNS[player_count].items()
                 for r in range(first, last + 1)]
    types = [t for t, n in TILE_COUNTS[player_count].items() for _ in range(n)]
    numbers = NUMBER_TOKENS[player_count][:]
    random.shuffle(types)
    random.shuffle(numbers)
    tiles = []
    for (q, r), tile_type in zip(positions, types):
        tiles.append({'q': q, 'r': r, 'type': tile_type,
                      'number': None if tile_type == 'desert' else numbers.pop()})
    return {'boardTiles': tiles, 'robberTile': None}
    
def catan_registry_locked(handler):
    @wraps(handler)
    def locked_handler(*args, **kwargs):
        with CATAN_REGISTRY_LOCK:
            return handler(*args, **kwargs)
    return locked_handler


def write_file_atomic(path, text):
    """Write via temp file + rename so concurrent readers never see a half-written file."""
    temporary_path = f"{path}.{get_ident()}.tmp"
    with open(temporary_path, 'w', encoding='utf-8') as f:
        f.write(text)
    # Windows/OneDrive can briefly lock the target while it is being read or synced
    for attempt in range(6):
        try:
            os.replace(temporary_path, path)
            return
        except PermissionError:
            if attempt == 5:
                os.remove(temporary_path)
                raise
            time.sleep(0.05 * (attempt + 1))
DEV_CARD_COUNTS = {'knight': 14, 'victory_point': 5, 'road_building': 2, 'year_of_plenty': 2, 'monopoly': 2}
#DEV_CARD_COUNTS = {'knight': 1, 'victory_point': 1, 'road_building': 1, 'year_of_plenty': 2, 'monopoly': 2}
DEV_CARD_COUNTS_6P = {'knight': 20, 'victory_point': 5, 'road_building': 3, 'year_of_plenty': 3, 'monopoly': 3}
def get_dev_card_counts(max_players):
    return DEV_CARD_COUNTS_6P if max_players == 6 else DEV_CARD_COUNTS

def ensure_catan_dev_deck(state):
    if isinstance(state.get('_devDeck'), list):
        return False
    used = Counter()
    max_players = state.get('max_players', 4)
    counts = get_dev_card_counts(max_players)                      # NEW
    for seat in range(1, max_players+1):
        player = state.get(f'player{seat}', {})
        used.update(card for card in player.get('devCards', []) if card in DEV_CARD_COUNTS)
        used['victory_point'] += int(player.get('victory_point', 0))
    for entry in state.get('_activityLog', []):
        if entry.get('action') == 'played' and entry.get('cardType') in DEV_CARD_COUNTS and entry['cardType'] != 'victory_point':
            used[entry['cardType']] += 1
    deck = [card for card, count in counts.items() for _ in range(max(0, count - used[card]))]   # CHANGED
    purchases = sum(entry.get('action') == 'bought' or entry.get('message') == 'bought a Development Card'
                    for entry in state.get('_activityLog', []))
    while len(deck) > sum(counts.values()) - max(sum(used.values()), purchases):                 # CHANGED
        deck.pop()
    random.shuffle(deck)
    state['_devDeck'] = deck
    state['_devDeckInitialized'] = True
    return True

def load_catan_player_registry():
    if not os.path.exists(PLAYER_REGISTRY_FILE):
        return {"players": []}
    with open(PLAYER_REGISTRY_FILE, 'r', encoding='utf-8') as registry_file:
        registry = json.load(registry_file)
    if not isinstance(registry, dict) or not isinstance(registry.get('players'), list):
        raise ValueError('Invalid Catan player registry.')
    for player in registry['players']:
        if player.get('color') == '#168E9A':
            player['color'] = '#2563EB'
    return registry


def save_catan_player_registry(registry):
    write_file_atomic(PLAYER_REGISTRY_FILE, json.dumps(registry))


def get_catan_turn_order(players):
    ordered_players = sorted(players, key=lambda player: (player['code'][-5:].casefold(), player['seat']))
    return [f"player{player['seat']}" for player in ordered_players]


def sync_catan_turn_order(state, players):
    previous_order = state.get('_turnOrder')
    if not isinstance(previous_order, list):
        previous_order = []
    seat_order = [f"player{player['seat']}" for player in sorted(players, key=lambda player: player['seat'])]
    turn_order = (previous_order if state.get('_started') and len(previous_order) == len(seat_order)
                  and set(previous_order) == set(seat_order) else
                  get_catan_turn_order(players) if state.get('_started') else seat_order)
    current_player = state.get('_currentTurnPlayerId')

    if not turn_order:
        current_player = None
    elif current_player not in turn_order or (
        previous_order != turn_order
        and (not previous_order or current_player == previous_order[0])
    ):
        current_player = turn_order[0]

    state['_turnOrder'] = turn_order
    state['_currentTurnPlayerId'] = current_player
    if '_phase' not in state:
        state['_phase'] = 'MAIN_PHASE' if any(state.get(player_id, {}).get('structures') for player_id in turn_order) else 'START_PHASE'
        state['_setupIndex'] = 0
    if state['_phase'] == 'START_PHASE' and turn_order:
        draft = turn_order + turn_order[::-1]
        state['_currentTurnPlayerId'] = draft[min(state.get('_setupIndex', 0), len(draft) - 1)]


def catan_authenticated_seat(registry, requested):
    return next((player for player in registry['players']
                 if f"player{player['seat']}" == requested
                 and player['code'] in session.get('catan_player_access', [])), None)


def advance_catan_setup(state):
    order = state.get('_turnOrder', [])
    if not order or state.get('_phase') != 'START_PHASE':
        return
    draft = order + order[::-1]
    index = state.get('_setupIndex', 0)
    player_id = draft[index]
    placed = draft[:index].count(player_id)
    player = state[player_id]
    if len(player.get('structures', [])) <= placed or len(player.get('roads', [])) <= placed:
        return
    index += 1
    state['_setupIndex'] = index
    if index == len(draft):
        state['_phase'] = 'MAIN_PHASE'
        state['_currentTurnPlayerId'] = order[0]
    else:
        state['_currentTurnPlayerId'] = draft[index]


def update_catan_scores(state):
    max_players = state.get('max_players', 4)
    seat_ids = [f'player{seat}' for seat in range(1, max_players+1) if f'player{seat}' in state]
    holder = next((player_id for player_id in seat_ids if state[player_id].get('largestarmy')), None)
    highest = max((state[player_id].get('knightplayed', 0) for player_id in seat_ids), default=0)
    if highest < 3:
        holder = None
    elif holder is None or state[holder].get('knightplayed', 0) < highest:
        leaders = [player_id for player_id in seat_ids if state[player_id].get('knightplayed', 0) == highest]
        holder = leaders[0] if len(leaders) == 1 else None
    for player_id in seat_ids:
        player = state[player_id]
        player['largestarmy'] = int(player_id == holder)
        points = {}
        for structure in player.get('structures', []):
            junction = structure.get('junction', {}).get('id')
            points[junction] = max(points.get(junction, 0), 2 if structure.get('type') == 'city' else 1)
        player['score'] = sum(points.values()) + int(player.get('victory_point', 0)) + 2 * (int(bool(player.get('longestroad'))) + player['largestarmy'])


def get_catan_player_colors():
    try:
        players = load_catan_player_registry()["players"]
    except (OSError, ValueError, json.JSONDecodeError):
        players = []
    try:
        play_state = json.loads(load_play_state_from_json() or '{}')
        max_players = play_state.get('max_players', 4)
    except Exception:
        max_players = 4
    colors = {
        f"player{seat}": DEFAULT_PLAYER_COLORS[(seat - 1) % len(DEFAULT_PLAYER_COLORS)]
        for seat in range(1, max_players + 1)
    }
    valid_colors = {option["value"] for option in PLAYER_COLOR_OPTIONS}
    for player in players:
        color = player.get("color")
        if color in valid_colors:
            colors[f"player{player['seat']}"] = color
    return colors


def hash_player_passphrase(passphrase, salt=None):
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha256', passphrase.encode('utf-8'), salt, 260000)
    return salt.hex(), digest.hex()


def verify_player_passphrase(passphrase, salt_hex, digest_hex):
    try:
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
    except (TypeError, ValueError):
        return False
    actual = hashlib.pbkdf2_hmac('sha256', passphrase.encode('utf-8'), salt, 260000)
    return hmac.compare_digest(actual, expected)

# --- Catan Board JSON File Functions ---
def save_catan_board_state_to_json(board_state_json):
    """Saves the current Catan board state to a JSON file."""
    try:
        write_file_atomic(JSON_BOARD_STATE_FILE, board_state_json)
        return True
    except Exception as e:
        print(f"Error saving Catan board state to JSON file: {e}")
        return False

def load_latest_catan_board_state_from_json():
    """Loads the latest Catan board state from a JSON file."""
    if not os.path.exists(JSON_BOARD_STATE_FILE):
        return None
    try:
        with open(JSON_BOARD_STATE_FILE, 'r', encoding='utf-8') as f:
            content = f.read()
            if content:
                return content
            return None
    except Exception as e:
        print(f"Error loading Catan board state from JSON file: {e}")
        return None


def catan_desert_position():
    try:
        board = json.loads(load_latest_catan_board_state_from_json() or '{}')
        desert = next(tile for tile in board.get('boardTiles', []) if tile.get('type') == 'desert')
        return {'q': desert['q'], 'r': desert['r']}
    except (StopIteration, ValueError, TypeError):
        return {'q': 0, 'r': 0}


def save_play_state_to_json(player_state_json):
    """Saves a player's current state to a JSON file."""

    try:
        write_file_atomic(JSON_PLAY_STATE_FILE, player_state_json)
        return True
    except Exception as e:
        print(f"Error saving play state to JSON file: {e}")
        return False

def load_play_state_from_json():
    """Loads a player's state from a JSON file."""
    if not os.path.exists(JSON_PLAY_STATE_FILE):
        return None
    try:
        with open(JSON_PLAY_STATE_FILE, 'r', encoding='utf-8') as f:
            content = f.read()
            if content:
                return content
            return None
    except Exception as e:
        print(f"Error loading play state from JSON file: {e}")
        return None


def configure_routes_catan(app,socketio):
    def catan_asset_url(filename):
        with open(os.path.join(app.static_folder, filename), 'rb') as asset:
            version = hashlib.sha256(asset.read()).hexdigest()[:12]
        return url_for('static', filename=filename, v=version)

    @app.context_processor
    def catan_asset_context():
        return {'catan_asset_url': catan_asset_url,
            'catan_score_backgrounds': {option['value']: option['bg'] for option in PLAYER_COLOR_OPTIONS}}

    @app.after_request
    def catan_page_cache(response):
        if request.endpoint in ('catan_game', 'catan_player', 'catan_player_lobby'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    def board_editing_allowed():
        try:
            return not load_catan_player_registry()['players']
        except (OSError, ValueError, json.JSONDecodeError):
            return False

    # --- Catan Board Routes ---
    @app.route('/catan/audio/<filename>')
    def catan_audio(filename):
        if filename not in ('rolldice.mp3', 'dice7.mp3', 'yourturn.mp3', 'victorypoint.mp3'):
            abort(404)
        return send_from_directory(CATAN_DATA_DIR, filename)

    @app.route('/catan/save_board', methods=['POST'])
    def save_board():
        """API endpoint to save the Catan board state."""
        if not board_editing_allowed():
            return jsonify({"status": "error", "message": "Reset the game before editing the board."}), 409
        try:
            board_state = request.json
            if board_state:
                if save_catan_board_state_to_json(json.dumps(board_state)): # Save as JSON string
                    state = json.loads(load_play_state_from_json() or '{}')
                    state['robber'] = catan_desert_position()
                    save_play_state_to_json(json.dumps(state))
                    socketio.emit('catan_update')
                    return jsonify({"status": "success", "message": "Board state saved successfully!"}), 200
                return jsonify({"status": "error", "message": "Failed to save board state to file."}), 500
            return jsonify({"status": "error", "message": "No board state provided."}), 400
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500

    @app.route('/catan/load_board', methods=['GET'])
    def load_board():
        """API endpoint to load the latest Catan board state."""
        try:
            board_state_json = load_latest_catan_board_state_from_json()
            if board_state_json:
                return jsonify({"status": "success", "board_state": json.loads(board_state_json), "editable": board_editing_allowed()}), 200
            return jsonify({"status": "info", "message": "No saved board state found.", "editable": board_editing_allowed()}), 200
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500

    @app.route("/catan/1/game")
    @dashboard_tile(section="board", title="Catan Game", description="Open the shared Catan game view.", icon="island", order=20)
    def catan_game():
        return render_template("catan/catan_game.html", player_colors=get_catan_player_colors())

    @app.route('/catan/move_robber', methods=['POST'])
    @catan_registry_locked
    def move_catan_robber():
        state = json.loads(load_play_state_from_json() or '{}')
        if not state.get('_started'):
            return jsonify({'status': 'error', 'message': 'Start the game before moving the robber.'}), 409
        position = request.get_json(silent=True) or {}
        player_id = position.get('player_id')
        if player_id:
            registry = load_catan_player_registry()
            if not catan_authenticated_seat(registry, player_id):
                return jsonify({'status': 'error', 'message': 'Player access required.'}), 403
            if state.get('_currentTurnPlayerId') != player_id:
                return jsonify({'status': 'error', 'message': 'It is not your turn.'}), 409
            if not state.get('_robberPending'):
                return jsonify({'status': 'error', 'message': 'Robber is not currently pending a move.'}), 409
        try:
            board = json.loads(load_latest_catan_board_state_from_json() or '{}')
        except (TypeError, ValueError):
            board = {}
        if not any(tile.get('q') == position.get('q') and tile.get('r') == position.get('r')
                   and type(position.get('q')) is int and type(position.get('r')) is int
                   for tile in board.get('boardTiles', [])):
            return jsonify({'status': 'error', 'message': 'Select a tile on the board.'}), 400
        if state.get('robber', {}).get('q') == position['q'] and state.get('robber', {}).get('r') == position['r']:
            return jsonify({'status': 'error', 'message': 'Select a different tile.'}), 409
        state['robber'] = {'q': position['q'], 'r': position['r']}
        state['_robberPending'] = False
        if player_id and isinstance(position.get('_undoStack'), list):
            state['_undoStack'] = position['_undoStack'][-3:]
        if not save_play_state_to_json(json.dumps(state)):
            return jsonify({'status': 'error', 'message': 'Could not move the robber.'}), 500
        socketio.emit('catan_update')
        return jsonify({'status': 'success', 'robber': state['robber'], 'robber_pending': state['_robberPending']})

    @app.route('/catan/start_game', methods=['POST'])
    @catan_registry_locked
    def start_catan_game():
        registry = load_catan_player_registry()
        state = json.loads(load_play_state_from_json() or '{}')
        if not registry['players']:
            return jsonify({'status': 'error', 'message': 'Register at least one player before starting.'}), 409
        if state.get('_started'):
            return jsonify({'status': 'success'})
        available = [option['value'] for option in PLAYER_COLOR_OPTIONS
                     if option['value'] not in {player.get('color') for player in registry['players']}]
        random.shuffle(available)
        for player in registry['players']:
            if not player.get('color'):
                player['color'] = available.pop()
        state['_turnOrder'] = get_catan_turn_order(registry['players'])
        state['_currentTurnPlayerId'] = state['_turnOrder'][0]
        state['_setupIndex'] = 0
        state['_phase'] = 'START_PHASE'
        state['_started'] = True
        state['_setupUndoStack'] = []
        if not save_play_state_to_json(json.dumps(state)):
            return jsonify({'status': 'error', 'message': 'Could not start the game.'}), 500
        save_catan_player_registry(registry)
        socketio.emit('catan_update')
        return jsonify({'status': 'success'})

    @app.route('/catan/1/player', methods=['GET', 'POST'], strict_slashes=False)
    @dashboard_tile(section="board", title="Catan Player", description="Register a player or open an existing player seat.", icon="players", order=30)
    @catan_registry_locked
    def catan_player_lobby():
        error = None
        try:
            registry = load_catan_player_registry()
        except (OSError, ValueError, json.JSONDecodeError) as exception:
            return f"Could not load player slots: {exception}", 500

        # Load max_players from current saved state first
        state = json.loads(load_play_state_from_json() or '{}')
        max_players = state.get('max_players', 4)

        if request.method == 'POST':
            name = (request.form.get('name') or '').strip()
            passphrase = request.form.get('passphrase') or ''
            if not name or len(name) > 40 or not passphrase:
                error = 'Enter a player name and passphrase. Names may be up to 40 characters.'
            else:
                existing_player = next(
                    (player for player in registry['players'] if player['name'].strip().casefold() == name.casefold()),
                    None,
                )
                if existing_player:
                    if verify_player_passphrase(passphrase, existing_player['passphrase_salt'], existing_player['passphrase_hash']):
                        authorized_codes = set(session.get('catan_player_access', []))
                        authorized_codes.add(existing_player['code'])
                        session['catan_player_access'] = list(authorized_codes)
                        return redirect(url_for('catan_player', player_code=existing_player['code']))
                    error = 'That name is already registered. Enter its passphrase to open the player link.'
                elif state.get('_started'):
                    error = 'The game has started. New players cannot join.'
                elif len(registry['players']) >= max_players:
                    error = f'All {max_players} player seats are filled. Use your registered name and passphrase to open your link.'
                else:
                    occupied_seats = {player['seat'] for player in registry['players']}
                    seat = next(number for number in range(1, max_players + 1) if number not in occupied_seats)
                    alphabet = string.ascii_uppercase + string.digits
                    existing_codes = {player['code'] for player in registry['players']}
                    code = ''.join(secrets.choice(alphabet) for _ in range(5))
                    while code in existing_codes:
                        code = ''.join(secrets.choice(alphabet) for _ in range(5))
                    salt, passphrase_hash = hash_player_passphrase(passphrase)
                    player = {
                        'seat': seat,
                        'name': name,
                        'code': code,
                        'passphrase_salt': salt,
                        'passphrase_hash': passphrase_hash,
                    }
                    registry['players'].append(player)
                    try:
                        saved_state = load_play_state_from_json()
                        if saved_state:
                            state = json.loads(saved_state)
                        else:
                            state = {
                                f'player{player_seat}': {
                                    'playerName': f'Player {player_seat}',
                                    'hand': STARTING_HAND.copy(),
                                    'devCards': [],
                                    'roads': [],
                                    'structures': [],
                                    'history': [],
                                    'longestroad': 0,
                                    'longestroadmanual': 0,
                                    'largestarmy': 0,
                                    'largestarmymanual': 0,
                                    'knightplayed': 0,
                                    'victory_point': 0,
                                    'score': 0,
                                }
                                for player_seat in range(1, max_players + 1)
                            }
                            state['max_players'] = max_players
                            state['robber'] = catan_desert_position()
                            state['_undoStack'] = []
                        for registered_player in registry['players']:
                            player_state = state.setdefault(f"player{registered_player['seat']}", {})
                            player_state['playerName'] = registered_player['name']
                            player_state.setdefault('hand', STARTING_HAND.copy())
                        sync_catan_turn_order(state, registry['players'])
                        save_play_state_to_json(json.dumps(state))
                        save_catan_player_registry(registry)
                        socketio.emit('board_edit_state', {'editable': False})
                        socketio.emit('catan_update')
                        authorized_codes = set(session.get('catan_player_access', []))
                        authorized_codes.add(code)
                        session['catan_player_access'] = list(authorized_codes)
                        return redirect(url_for('catan_player', player_code=code))
                    except (OSError, ValueError, json.JSONDecodeError) as exception:
                        registry['players'].remove(player)
                        error = f"Could not create the player seat: {exception}"

        players_by_seat = {player['seat']: player for player in registry['players']}
        seats = [
            {'seat': seat, 'name': players_by_seat.get(seat, {}).get('name'), 'color': players_by_seat.get(seat, {}).get('color')}
            for seat in range(1, max_players + 1)
        ]
        
        return render_template(
            'catan/catan_player_lobby.html',
            seats=seats,
            error=error,
            game_started=state.get('_started', False),
        )
    @app.route('/catan/1/player/<player_code>', methods=['GET', 'POST'])
    @catan_registry_locked
    def catan_player(player_code):
        if len(player_code) != 5 or any(character not in string.ascii_uppercase + string.digits for character in player_code):
            abort(404)
        try:
            registry = load_catan_player_registry()
        except (OSError, ValueError, json.JSONDecodeError):
            abort(404)
        player = next((item for item in registry['players'] if item['code'] == player_code), None)
        if player is None:
            abort(404)

        authorized_codes = set(session.get('catan_player_access', []))
        error = None
        if request.method == 'POST':
            if player_code not in authorized_codes:
                passphrase = request.form.get('passphrase') or ''
                if verify_player_passphrase(passphrase, player['passphrase_salt'], player['passphrase_hash']):
                    authorized_codes.add(player_code)
                    session['catan_player_access'] = list(authorized_codes)
                    return redirect(url_for('catan_player', player_code=player_code))
                error = 'Incorrect passphrase.'
            elif player.get('color'):
                error = 'Your color has already been chosen and cannot be changed.'
            elif json.loads(load_play_state_from_json() or '{}').get('_started'):
                error = 'Colors are locked after the game starts.'
            else:
                selected_color = request.form.get('color')
                valid_colors = {option['value'] for option in PLAYER_COLOR_OPTIONS}
                if selected_color not in valid_colors:
                    error = 'Choose one of the available colors.'
                elif any(
                    item.get('color') == selected_color
                    for item in registry['players']
                    if item['code'] != player_code
                ):
                    error = 'That color was just claimed. Choose another available color.'
                else:
                    player['color'] = selected_color
                    try:
                        save_catan_player_registry(registry)
                        socketio.emit('catan_update')
                        return redirect(url_for('catan_player', player_code=player_code))
                    except OSError as exception:
                        player.pop('color', None)
                        error = f'Could not save your color: {exception}'

        if player_code not in authorized_codes:
            status = 401 if error else 200
            return render_template('catan/catan_player_access.html', player_name=player['name'], error=error), status

        return render_template(
            'catan/catan_player.html',
            player_id=player['seat'],
            player_name=player['name'],
            player_color=player.get('color'),
            color_options=[
                {
                    **option,
                    'available': not any(
                        item.get('color') == option['value']
                        for item in registry['players']
                        if item['code'] != player_code
                    ),
                }
                for option in PLAYER_COLOR_OPTIONS
            ],
            player_colors=get_catan_player_colors(),
            debug_force_roll_seven=DEBUG_FORCE_ROLL_SEVEN,
            use_balanced_dice_pool=USE_BALANCED_DICE_POOL,
            error=error,
            game_started=json.loads(load_play_state_from_json() or '{}').get('_started', False),
        )

    @app.route('/catan/card_action', methods=['POST'])
    @catan_registry_locked
    def catan_card_action():
        data = request.get_json(silent=True) or {}
        registry = load_catan_player_registry()
        state = json.loads(load_play_state_from_json() or '{}')
        sync_catan_turn_order(state, registry['players'])
        player_id = data.get('player_id')
        cards = data.get('cards')
        target_id = data.get('target_id')
        pickup = data.get('action') == 'pickup'
        if not catan_authenticated_seat(registry, player_id):
            return jsonify({'status': 'error', 'message': 'Player access required.'}), 403
        if not isinstance(cards, list) or not cards or any(card not in ('wood', 'brick', 'sheep', 'hay', 'rock') for card in cards):
            return jsonify({'status': 'error', 'message': 'Select resource cards first.'}), 400
        if target_id is not None and (target_id == player_id or target_id not in state['_turnOrder']):
            return jsonify({'status': 'error', 'message': 'Choose another active player.'}), 400
        hand = state[player_id]['hand']
        if not pickup and Counter(cards) - Counter(hand):
            return jsonify({'status': 'error', 'message': 'Selected cards are no longer in your hand. Reload and try again.'}), 409
        if pickup:
            if target_id is not None:
                return jsonify({'status': 'error', 'message': 'Cannot pick up cards for another player.'}), 400
            hand.extend(cards)
        else:
            for card in cards:
                hand.remove(card)
        if not pickup and target_id is not None:
            state[target_id]['hand'].extend(cards)
        seven_discard = not pickup and target_id is None and player_id in state.get('_pendingDiscards', {})
        if not pickup and target_id is None and player_id in state.get('_pendingDiscards', {}):
            state['_pendingDiscards'].pop(player_id)
        activity = state.setdefault('_activityLog', [])
        activity.append({
            'pid': player_id,
            'action': 'picked' if pickup else 'gave' if target_id else 'dropped',
            'cards': dict(Counter(cards)),
            'target': target_id,
            'seven': seven_discard,
        })
        state['_activityLog'] = activity[-100:]
        if not save_play_state_to_json(json.dumps(state)):
            return jsonify({'status': 'error', 'message': 'Could not save cards.'}), 500
        socketio.emit('catan_update')
        if target_id is not None:
            socketio.emit('catan_card_transfer', {
                'sender': player_id,
                'senderName': state[player_id].get('playerName') or player_id,
                'recipient': target_id,
                'recipientName': state[target_id].get('playerName') or target_id,
                'cards': dict(Counter(cards)),
            })
        return jsonify({'status': 'success', 'hand_count': len(hand)})

    @app.route('/catan/buy_dev_card', methods=['POST'])
    def buy_catan_dev_card():
        registry = load_catan_player_registry()
        state = json.loads(load_play_state_from_json() or '{}')
        sync_catan_turn_order(state, registry['players'])
        player_id = (request.get_json(silent=True) or {}).get('player_id')
        if not catan_authenticated_seat(registry, player_id) or not state.get('_started') or state.get('_currentTurnPlayerId') != player_id or state.get('_phase') != 'MAIN_PHASE':
            return jsonify({'status': 'error', 'message': 'Buy Development Cards on your turn.'}), 403
        ensure_catan_dev_deck(state)
        if not state['_devDeck']:
            return jsonify({'status': 'error', 'message': 'No Development Cards remain.'}), 409
        player = state[player_id]
        missing = [resource for resource in ('rock', 'sheep', 'hay') if Counter(player['hand'])[resource] < 1]
        if missing:
            return jsonify({'status': 'error', 'code': 'missing_resources', 'message': f"Missing {', '.join(missing)} for Development Card."}), 409
        card = state['_devDeck'].pop()
        for resource in ('rock', 'sheep', 'hay'):
            player['hand'].remove(resource)
        if card == 'victory_point':
            player['victory_point'] = int(player.get('victory_point', 0)) + 1
        else:
            player.setdefault('devCards', []).append(card)
        state['_undoStack'] = []
        update_catan_scores(state)
        activity = state.setdefault('_activityLog', [])
        activity.append({'pid': player_id, 'message': 'bought a Development Card', 'action': 'bought'})
        if card == 'victory_point':
            activity.append({'pid': player_id, 'message': 'played a Development Card', 'action': 'played', 'cardType': 'victory_point'})
        state['_activityLog'] = activity[-100:]
        if not save_play_state_to_json(json.dumps(state)):
            return jsonify({'status': 'error', 'message': 'Could not save the Development Card purchase.'}), 500
        socketio.emit('undo_history_reset')
        socketio.emit('catan_update')
        if card == 'victory_point':
            socketio.emit('dev_card_played_broadcast', {'cardType': card, 'playerName': player.get('playerName', player_id)})
        return jsonify({'status': 'success', 'cardType': card, 'remaining': len(state['_devDeck'])})

    @app.route('/catan/save_play_state', methods=['POST'])
    @catan_registry_locked
    def save_play_state():
        """API endpoint to save a specific player's state."""
        try:
            play_state = request.json
            if play_state:
                previous = json.loads(load_play_state_from_json() or '{}')
                registry = load_catan_player_registry()
                sync_catan_turn_order(previous, registry['players'])
                actor = previous.get('_currentTurnPlayerId')
                seat_ids = [f"player{player['seat']}" for player in registry['players']]
                authorized_ids = [player_id for player_id in seat_ids if catan_authenticated_seat(registry, player_id)]
                changed = [player_id for player_id in seat_ids if play_state.get(player_id) != previous.get(player_id)]
                if not authorized_ids:
                    return jsonify({'status': 'error', 'message': 'Unauthorized game action.'}), 403
                if not previous.get('_started') and (
                    play_state.get('robber') != previous.get('robber')
                    or any(play_state.get(player_id, {}).get(field) != previous.get(player_id, {}).get(field)
                           for player_id in seat_ids for field in ('roads', 'structures', 'devCards', 'knightplayed', 'victory_point'))
                ):
                    return jsonify({'status': 'error', 'message': 'Start the game before placing pieces or playing cards.'}), 409
                for player_id in changed:
                    if player_id not in authorized_ids and player_id != actor:
                        before = previous[player_id]
                        after = play_state[player_id]
                        if any(after.get(field) != before.get(field) for field in ('roads', 'structures', 'devCards', 'knightplayed', 'victory_point', 'longestroad', 'largestarmy')):
                            return jsonify({'status': 'error', 'message': 'Cannot change another player’s pieces or cards.'}), 403
                if actor not in authorized_ids:
                    if previous.get('_phase') == 'START_PHASE' or play_state.get('robber') != previous.get('robber') or play_state.get(actor) != previous.get(actor):
                        return jsonify({'status': 'error', 'message': 'Not your turn.'}), 403
                    for player_id in authorized_ids:
                        before = previous[player_id]
                        after = play_state[player_id]
                        if any(after.get(field) != before.get(field) for field in ('roads', 'structures', 'devCards', 'knightplayed', 'victory_point', 'longestroad', 'largestarmy')):
                            return jsonify({'status': 'error', 'message': 'Not your turn to build or play cards.'}), 403
                if previous.get('_phase') == 'START_PHASE':
                    player = play_state.get(actor, {})
                    before = previous.get(actor, {})
                    new_houses = len(player.get('structures', [])) - len(before.get('structures', []))
                    new_roads = len(player.get('roads', [])) - len(before.get('roads', []))
                    if new_houses < 0 or new_roads < 0 or new_houses + new_roads > 1:
                        return jsonify({'status': 'error', 'message': 'Place one free settlement and road during setup.'}), 409
                    for field in ('structures', 'roads'):
                        if player.get(field, [])[:len(before.get(field, []))] != before.get(field, []):
                            return jsonify({'status': 'error', 'message': 'Existing setup pieces cannot be changed.'}), 409
                elif previous.get('_phase') == 'MAIN_PHASE':
                    player = play_state.get(actor, {})
                    previous_player = previous.get(actor, {})
                    old_structures = previous_player.get('structures', [])
                    old_house_junctions = {
                        structure.get('junction', {}).get('id')
                        for structure in old_structures if structure.get('type') == 'house'
                    }
                    road_endpoints = set()
                    for road in previous_player.get('roads', []):
                        edge = road.get('edge', {})
                        try:
                            road_endpoints.update((
                                f"{round(float(edge['x1']))},{round(float(edge['y1']))}",
                                f"{round(float(edge['x2']))},{round(float(edge['y2']))}",
                            ))
                        except (KeyError, TypeError, ValueError):
                            continue
                    for structure in player.get('structures', []):
                        if structure.get('type') != 'house':
                            continue
                        junction_id = structure.get('junction', {}).get('id')
                        if junction_id in old_house_junctions:
                            continue
                        #if junction_id not in road_endpoints:
                            return jsonify({'status': 'error', 'message': 'A settlement must connect to one of your roads.'}), 409
                pending = dict(previous.get('_pendingDiscards', {}))
                for field in ('_started', '_phase', '_setupIndex', '_turnOrder', '_currentTurnPlayerId', '_rolled', '_lastRoll', '_devDeck', '_numberDicePool'):
                    if field in previous:
                        play_state[field] = previous[field]
                play_state['_activityLog'] = previous.get('_activityLog', [])
                play_state['_setupUndoStack'] = previous.get('_setupUndoStack', []).copy()
                if previous.get('_phase') == 'START_PHASE':
                    play_state['_undoStack'] = []
                    if new_houses or new_roads:
                        field = 'structures' if new_houses else 'roads'
                        play_state['_setupUndoStack'].append({
                            'player': actor, 'field': field, 'piece': play_state[actor][field][-1],
                            'index': previous.get('_setupIndex', 0),
                        })
                play_state['_devDeckInitialized'] = previous.get('_devDeckInitialized', False) or play_state.get('_devDeckInitialized', False)
                play_state['_pendingDiscards'] = pending
                if actor in authorized_ids:
                    play_state['_robberPending'] = bool(play_state.get('_robberPending'))
                    advance_catan_setup(play_state)
                else:
                    play_state['_robberPending'] = previous.get('_robberPending', False)
 

                update_catan_scores(play_state)
                if save_play_state_to_json(json.dumps(play_state)):
                    socketio.emit('catan_update')
                    return jsonify({"status": "success", "message": f"Player  state saved successfully!"}), 200
                return jsonify({"status": "error", "message": f"Failed to save player  state to file."}), 500
            return jsonify({"status": "error", "message": "No player state provided."}), 400
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500

    @app.route('/catan/setup_undo', methods=['POST'])
    @catan_registry_locked
    def undo_catan_setup():
        state = json.loads(load_play_state_from_json() or '{}')
        stack = state.get('_setupUndoStack', [])
        requested = request.get_json(silent=True) or {}
        if (not state.get('_started') or not stack or stack[-1] != requested.get('action')
                or (state.get('_phase') != 'START_PHASE'
                    and (state.get('_phase') != 'MAIN_PHASE' or state.get('_lastRoll') or state.get('_rolled')))):
            return jsonify({'status': 'error', 'message': 'Setup undo is no longer available. Refresh the game.'}), 409
        action = stack[-1]
        pieces = state.get(action['player'], {}).get(action['field'], [])
        if not pieces or pieces[-1] != action['piece']:
            return jsonify({'status': 'error', 'message': 'The latest setup piece has changed.'}), 409
        pieces.pop()
        stack.pop()
        state['_phase'] = 'START_PHASE'
        state['_setupIndex'] = action['index']
        state['_currentTurnPlayerId'] = action['player']
        state['_undoStack'] = []
        update_catan_scores(state)
        if not save_play_state_to_json(json.dumps(state)):
            return jsonify({'status': 'error', 'message': 'Could not undo setup placement.'}), 500
        socketio.emit('catan_update')
        return jsonify({'status': 'success'})

    @app.route('/catan/load_play_state', methods=['GET'])
    def load_play_state():
        """API endpoint to load a specific player's state."""
        try:
            play_state_json = load_play_state_from_json()
            if play_state_json:
                play_state = json.loads(play_state_json)
                registry = load_catan_player_registry()
                previous_turn_order = play_state.get('_turnOrder')
                previous_player = play_state.get('_currentTurnPlayerId')
                sync_catan_turn_order(play_state, registry['players'])
                deck_restored = ensure_catan_dev_deck(play_state)
                if deck_restored or previous_turn_order != play_state['_turnOrder'] or previous_player != play_state['_currentTurnPlayerId']:
                    save_play_state_to_json(json.dumps(play_state))
                return jsonify({"status": "success", "play_state": play_state, "player_colors": get_catan_player_colors(),
                                "claimed_colors": [player['color'] for player in registry['players'] if player.get('color')]}), 200
            return jsonify({"status": "info", "message": f"No saved state found for player ."}), 200
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500
    
    @app.route('/catan/reset_game')
    @catan_registry_locked
    def reset_game():
        player_count = int(request.args.get('players', 4))
        if player_count not in (4, 6):
            player_count = 4

        reset_state = {
            f"player{player_number}": {
                "playerName": f"Player {player_number}",
                "hand": STARTING_HAND.copy(),
                "devCards": [],
                "roads": [],
                "structures": [],
                "history": [],
                "longestroad": 0,
                "longestroadmanual": 0,
                "largestarmy": 0,
                "largestarmymanual": 0,
                "knightplayed": 0,
                "victory_point": 0,
                "score": 0,
            }
            for player_number in range(1, player_count + 1)
        }
        reset_state["max_players"] = player_count

        # 1. Load the existing board using the correct function name
        raw_board = load_latest_catan_board_state_from_json()
        existing_board = {}
        if raw_board:
            try:
                existing_board = json.loads(raw_board) if isinstance(raw_board, str) else raw_board
            except Exception:
                existing_board = {}

        current_tiles = existing_board.get("boardTiles", []) if isinstance(existing_board, dict) else []
        expected_tiles = 30 if player_count == 6 else 19

        # 2. ONLY generate a new board if none exists OR if player count changed (19 hexes <-> 30 hexes)
        if not current_tiles or len(current_tiles) != expected_tiles:
            if not save_catan_board_state_to_json(json.dumps(generate_catan_board(player_count))):
                return jsonify({"status": "error", "message": "Failed to generate board."}), 500

        reset_state["robber"] = catan_desert_position()
        reset_state["_undoStack"] = []
        reset_state["_turnOrder"] = []
        reset_state["_currentTurnPlayerId"] = None
        reset_state["_started"] = False
        reset_state["_phase"] = "START_PHASE"
        reset_state["_setupIndex"] = 0

        if not save_play_state_to_json(json.dumps(reset_state)):
            return jsonify({"status": "error", "message": "Failed to reset game state."}), 500

        try:
            reset_dice_history()
        except OSError as e:
            return jsonify({"status": "error", "message": f"Game reset, but dice history could not be initialized: {e}"}), 500

        try:
            save_catan_player_registry({"players": [], "max_players": player_count})
            session.pop('catan_player_access', None)
        except OSError as e:
            return jsonify({"status": "error", "message": f"Game reset, but player seats could not be cleared: {e}"}), 500

        socketio.emit('undo_history_reset')
        socketio.emit('board_edit_state', {'editable': True})
        socketio.emit('catan_update')
        return jsonify({
            "status": "success",
            "message": f"Game reset for {player_count} players. Existing board tiles and numbers were preserved.",
        }), 200


    @app.route('/catan/longest_road', methods=['POST'])
    def assign_longest_road():
        state = json.loads(load_play_state_from_json() or '{}')
        if not state.get('_started'):
            return jsonify({'status': 'error', 'message': 'Start the game before assigning Longest Road.'}), 409
        player_id = (request.json or {}).get('player_id')
        if player_id not in state.get('_turnOrder', []) or state[player_id].get('playerName', '').strip().lower().startswith('player'):
            return jsonify({'status': 'error', 'message': 'Choose an active player.'}), 400
        
        max_players = state.get('max_players', 4)
        for seat_id in [f'player{i}' for i in range(1, max_players + 1)]:
            state[seat_id]['longestroad'] = int(seat_id == player_id)
            state[seat_id]['longestroadmanual'] = int(seat_id == player_id)
        update_catan_scores(state)
        save_play_state_to_json(json.dumps(state))
        socketio.emit('catan_update')
        return jsonify({'status': 'success'})

    def append_activity(player_id, message, **details):
        state = json.loads(load_play_state_from_json() or '{}')
        max_players = state.get('max_players', 4)
        
        if player_id not in state.get('_turnOrder', []):
            return
        entries = state.setdefault('_activityLog', [])
        entries.append({'pid': player_id, 'message': message, **details})
        state['_activityLog'] = entries[-100:]
        save_play_state_to_json(json.dumps(state))
        socketio.emit('catan_update')

    @socketio.on('dev_card_played')
    def handle_dev_card_played(data):
        """
        Receives a 'dev_card_played' event from a client and broadcasts it
        to all other clients, including the game board page.
        """
        card_type = data.get('cardType')
        player_name = data.get('playerName')
        if card_type in ('knight', 'victory_point', 'road_building', 'year_of_plenty', 'monopoly'):
            details = {'action': 'played', 'cardType': card_type}
            cards = data.get('cards')
            if card_type == 'year_of_plenty' and isinstance(cards, dict):
                valid = {r: int(n) for r, n in cards.items()
                         if r in ('wood', 'brick', 'sheep', 'hay', 'rock') and isinstance(n, int) and 0 < n <= 2}
                if valid:
                    details['cards'] = valid
            append_activity(data.get('pid'), 'played a Development Card', **details)
        print(f"SERVER DEBUG: Received 'dev_card_played' event: {card_type} played by {player_name}")
        # Broadcast the played card information to all clients
        socketio.emit('dev_card_played_broadcast', {'cardType': card_type, 'playerName': player_name})
        print("SERVER DEBUG: 'dev_card_played_broadcast' emitted from server.")
    
    @socketio.on('score_update')
    def handle_score_update():
        """
        Receives a 'dev_card_played' event from a client and broadcasts it
        to all other clients, including the game board page.
        """

        # Broadcast the played card information to all clients
        print(f"SERVER DEBUG: Received 'score_update_broadcast' ")
        socketio.emit('score_update_broadcast')
        
    
    @socketio.on('card_pick_log')
    def handle_card_pick_log(data):
        pid = data.get('pid')
        log = data.get('log')
        if log not in ('Dev Card', 'resource-pick'):
            return
        print(f"SERVER DEBUG: Received 'card_pick_broadcast' event: {log} picked by {pid}")
        # Broadcast the played card information to all clients
        if log == 'Dev Card':
            append_activity(pid, 'bought a Development Card', action='bought')
        socketio.emit('card_pick_log_broadcast', {
            'pid': pid,
            'log': log,
            'resources': data.get('resources'),
            'count': data.get('count')
        })

    @socketio.on('game_action_log')
    def handle_game_action_log(data):
        pid = data.get('pid')
        message = data.get('message')
        if pid and message:
            socketio.emit('catan_update')
    #@socketio.on('catan_gen_update')
    #def handle_catan_gen_update(info):
    #    pid = info.get('pid')
    #    dat = info.get('dat')
    #    socketio.emit(catan_gen_update_broadcast,{'pid':pid,'dat':dat})
        
    @socketio.on('roll_dice')
    @catan_registry_locked
    def handle_roll_dice(data=None):
        try:
            registry = load_catan_player_registry()
        except (OSError, ValueError, json.JSONDecodeError):
            registry = {"players": []}

        saved_state = load_play_state_from_json()
        try:
            state = json.loads(saved_state) if saved_state else {}
        except (TypeError, ValueError):
            state = {}

        sync_catan_turn_order(state, registry['players'])
        turn_order = state['_turnOrder']
        current_player_id = state['_currentTurnPlayerId']

        authenticated_player = catan_authenticated_seat(registry, current_player_id)
        requested_player_id = (data or {}).get('player_id')
        if not authenticated_player or requested_player_id != current_player_id:
            socketio.emit('roll_rejected', {
                'message': 'It is not your turn to roll.',
                'current_player': current_player_id,
            }, to=request.sid)
            return

        if not state.get('_started') or state.get('_phase') == 'START_PHASE' or state.get('_rolled'):
            socketio.emit('roll_rejected', {'message': 'Dice are not available now.'}, to=request.sid)
            return
        state['_undoStack'] = []
        state['_rolled'] = True
        dice = [3, 4] if DEBUG_FORCE_ROLL_SEVEN else roll_number_dice(state, alg= 4 )
        state['_lastRoll'] = {'dice': dice, 'player': current_player_id}
        if sum(dice) == 7:
            state['_pendingDiscards'] = {player_id: len(state[player_id].get('hand', [])) // 2
                                           for player_id in turn_order if len(state[player_id].get('hand', [])) > 7}
            state['_robberPending'] = True
            activity = state.setdefault('_activityLog', [])
            activity.append({'pid': current_player_id, 'action': 'seven', 'counts': dict(state['_pendingDiscards'])})
            state['_activityLog'] = activity[-100:]
        save_play_state_to_json(json.dumps(state))
        socketio.emit('undo_history_reset')
        socketio.emit('roll_dice_broadcast', {
            'dice': dice,
            'current_player': current_player_id,
        })
        socketio.emit('catan_update')

    @socketio.on('end_catan_turn')
    def end_catan_turn(data):
        state = json.loads(load_play_state_from_json() or '{}')
        registry = load_catan_player_registry()
        sync_catan_turn_order(state, registry['players'])
        actor = state.get('_currentTurnPlayerId')
        if not catan_authenticated_seat(registry, (data or {}).get('player_id')) or actor != (data or {}).get('player_id'):
            return
        if not state.get('_started') or state.get('_phase') != 'MAIN_PHASE' or not state.get('_rolled'):
            socketio.emit('roll_rejected', {'message': 'Roll before ending your turn.'}, to=request.sid)
            return
        if state.get('_pendingDiscards'):
            socketio.emit('roll_rejected', {'message': 'Wait for all required players to drop cards before ending your turn.'}, to=request.sid)
            return
        order = state['_turnOrder']
        state['_currentTurnPlayerId'] = order[(order.index(actor) + 1) % len(order)]
        state['_rolled'] = False
        state['_robberPending'] = False
        state['_pendingDiscards'] = {}
        state['_freeRoads'] = 0
        state['_freeRoadsPlayerId'] = None
        state['_undoStack'] = []
        save_play_state_to_json(json.dumps(state))
        socketio.emit('catan_update')
