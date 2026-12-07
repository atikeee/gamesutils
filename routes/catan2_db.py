import json
import os
import random
import sqlite3
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from threading import RLock

# Resolve paths relative to project root (parent of routes/)
PROJECT_ROOT = Path(__file__).resolve().parent.parent
CATAN2_DATA_DIR = PROJECT_ROOT / "data" / "catan2"
DB_FILE_PATH = CATAN2_DATA_DIR / "catan2.db"

# Legacy JSON paths (used for automatic one-time import if present)
LEGACY_BOARD_FILE = CATAN2_DATA_DIR / "catan_board_state.json"
LEGACY_PLAY_STATE_FILE = CATAN2_DATA_DIR / "catan_play_state.json"
LEGACY_ACTIVITY_LOG_FILE = CATAN2_DATA_DIR / "catan_activity_log.json"
LEGACY_REGISTRY_FILE = CATAN2_DATA_DIR / "catan_player_registry.json"

DB_INIT_LOCK = RLock()
_DB_INITIALIZED = False

DEFAULT_BOARD_TILES = [
    {"q": 0, "r": -2, "type": "rock", "number": 10},
    {"q": 1, "r": -2, "type": "sheep", "number": 2},
    {"q": 2, "r": -2, "type": "wood", "number": 9},
    {"q": -1, "r": -1, "type": "brick", "number": 12},
    {"q": 0, "r": -1, "type": "hay", "number": 6},
    {"q": 1, "r": -1, "type": "rock", "number": 4},
    {"q": 2, "r": -1, "type": "wood", "number": 10},
    {"q": -2, "r": 0, "type": "wood", "number": 9},
    {"q": -1, "r": 0, "type": "sheep", "number": 11},
    {"q": 0, "r": 0, "type": "desert", "number": None},
    {"q": 1, "r": 0, "type": "brick", "number": 3},
    {"q": 2, "r": 0, "type": "hay", "number": 8},
    {"q": -2, "r": 1, "type": "rock", "number": 8},
    {"q": -1, "r": 1, "type": "hay", "number": 3},
    {"q": 0, "r": 1, "type": "wood", "number": 4},
    {"q": 1, "r": 1, "type": "sheep", "number": 5},
    {"q": -2, "r": 2, "type": "brick", "number": 5},
    {"q": -1, "r": 2, "type": "sheep", "number": 6},
    {"q": 0, "r": 2, "type": "hay", "number": 11},
]


def default_cities_and_knights_state():
    return {
        "improvements": {"trade": 0, "politics": 0, "science": 0},
        "knights": {"basic": 0, "strong": 0, "mighty": 0},
        "progressCards": [],
        "pendingProgressReplacement": False,
        "pendingDiscardedProgressCard": None,
        "cityWalls": 0,
        "metropolis": None,
        "craneActive": False,
        "medicineActive": False,
        "engineerActive": False,
        "smithPromotionsRemaining": 0,
    }


def default_player_dict(seat_num):
    return {
        "playerName": f"Player {seat_num}",
        "hand": [],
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
        "citiesAndKnights": default_cities_and_knights_state(),
    }


def default_globals_dict(new_decks=None):
    return {
        "turnNumber": 1,
        "robber": {"q": 100, "r": 100},
        "merchant": {"q": 100, "r": 100, "owner": None},
        "barbarianShipPosition": 0,
        "metropolisOwners": {"trade": None, "politics": None, "science": None},
        "lastDiceRoll": None,
        "progressCardDecks": new_decks if isinstance(new_decks, dict) else {"trade": [], "politics": [], "science": []},
        "vpAwardLog": [],
        "_turnOrder": [],
        "_currentTurnPlayerId": None,
        "_turnRolled": False,
        "_gameStarted": False,
        "_turnPhase": None,
        "_setupQueue": [],
        "_setupIndex": 0,
        "_setupUndoOpen": False,
        "_robberMoveAvailable": False,
        "_robberMovePlayerId": None,
        "_robberMoveMode": None,
        "_pendingDiscards": {},
        "_freeRoads": 0,
        "_freeRoadsPlayerId": None,
        "_freeWalls": 0,
        "_freeWallsPlayerId": None,
        "_craneActivePlayerId": None,
        "_medicineActivePlayerId": None,
        "_smithActivePlayerId": None,
        "_smithPromotionsRemaining": 0,
        "_alchemistDice": None,
        "_inventorSelection": None,
        "_deserterWaiting": None,
        "_knightsWon": None,
    }


@contextmanager
def get_db_connection(immediate=False):
    """Context manager yielding a thread-safe WAL SQLite connection."""
    ensure_db_initialized()
    CATAN2_DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_FILE_PATH), timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA busy_timeout=10000;")
        if immediate:
            conn.execute("BEGIN IMMEDIATE;")
        else:
            conn.execute("BEGIN;")
        yield conn
        conn.execute("COMMIT;")
    except Exception:
        try:
            conn.execute("ROLLBACK;")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def ensure_db_initialized():
    """Creates tables on first run and imports existing JSON files if present."""
    global _DB_INITIALIZED
    if _DB_INITIALIZED and DB_FILE_PATH.exists():
        return

    with DB_INIT_LOCK:
        if _DB_INITIALIZED and DB_FILE_PATH.exists():
            return

        CATAN2_DATA_DIR.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(DB_FILE_PATH), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")

            # 1. Board State Table (Hex tiles & numbers. Kept across resets!)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS board_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    board_json TEXT NOT NULL
                );
            """)

            # 2. Player Registry Table (Seats, names, codes, salts, hashes, colors)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS player_registry (
                    seat INTEGER PRIMARY KEY CHECK (seat BETWEEN 1 AND 4),
                    name TEXT NOT NULL,
                    code TEXT NOT NULL,
                    passphrase_salt TEXT NOT NULL,
                    passphrase_hash TEXT NOT NULL,
                    color TEXT
                );
            """)

            # 3. Individual Player Table (Row-level isolation per player)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS players (
                    player_id TEXT PRIMARY KEY,
                    seat INTEGER NOT NULL,
                    player_name TEXT NOT NULL,
                    hand_json TEXT NOT NULL,
                    roads_json TEXT NOT NULL,
                    structures_json TEXT NOT NULL,
                    history_json TEXT NOT NULL,
                    cities_knights_json TEXT NOT NULL,
                    longestroad INTEGER NOT NULL DEFAULT 0,
                    longestroadmanual INTEGER NOT NULL DEFAULT 0,
                    largestarmy INTEGER NOT NULL DEFAULT 0,
                    largestarmymanual INTEGER NOT NULL DEFAULT 0,
                    knightplayed INTEGER NOT NULL DEFAULT 0,
                    victory_point INTEGER NOT NULL DEFAULT 0,
                    score INTEGER NOT NULL DEFAULT 0
                );
            """)

            # 4. Global Game State Table (Turn state, robber, barbarian pos, decks, etc.)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS game_globals (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    globals_json TEXT NOT NULL
                );
            """)

            # 5. Append-Only Activity Log Table
            conn.execute("""
                CREATE TABLE IF NOT EXISTS activity_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entry_json TEXT NOT NULL
                );
            """)

            # 6. Per-Player Isolated Action History for Undo (Max 10 per player per turn)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS action_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    turn_number INTEGER NOT NULL,
                    player_id TEXT NOT NULL,
                    action_type TEXT NOT NULL,
                    description TEXT,
                    undo_data_json TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
            """)
            conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_action_history_turn_player 
                ON action_history (turn_number, player_id, id DESC);
            """)

            conn.commit()
            _DB_INITIALIZED = True

            # Seed initial data
            _seed_or_migrate_initial_data(conn)
            conn.commit()
        finally:
            conn.close()


def _seed_or_migrate_initial_data(conn):
    """Populates default rows or migrates existing JSON files on first creation."""
    # 1. Seed Board State
    row = conn.execute("SELECT board_json FROM board_state WHERE id = 1").fetchone()
    if not row:
        initial_board = {"boardTiles": DEFAULT_BOARD_TILES}
        if LEGACY_BOARD_FILE.exists():
            try:
                loaded = json.loads(LEGACY_BOARD_FILE.read_text(encoding="utf-8"))
                if isinstance(loaded, dict) and loaded.get("boardTiles"):
                    initial_board = loaded
            except Exception:
                pass
        conn.execute(
            "INSERT INTO board_state (id, board_json) VALUES (1, ?)",
            (json.dumps(initial_board),),
        )

    # 2. Seed Player Registry
    reg_count = conn.execute("SELECT COUNT(*) AS cnt FROM player_registry").fetchone()["cnt"]
    if reg_count == 0 and LEGACY_REGISTRY_FILE.exists():
        try:
            reg_data = json.loads(LEGACY_REGISTRY_FILE.read_text(encoding="utf-8"))
            for p in reg_data.get("players", []):
                if isinstance(p, dict) and p.get("seat") in (1, 2, 3, 4):
                    conn.execute("""
                        INSERT OR REPLACE INTO player_registry
                        (seat, name, code, passphrase_salt, passphrase_hash, color)
                        VALUES (?, ?, ?, ?, ?, ?)
                    """, (
                        int(p["seat"]),
                        str(p.get("name") or f"Player {p['seat']}")[:5],
                        str(p.get("code") or ""),
                        str(p.get("passphrase_salt") or ""),
                        str(p.get("passphrase_hash") or ""),
                        p.get("color"),
                    ))
        except Exception:
            pass

    # 3. Seed Players & Game Globals
    players_count = conn.execute("SELECT COUNT(*) AS cnt FROM players").fetchone()["cnt"]
    globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()

    if players_count == 0 or not globals_row:
        legacy_state = {}
        if LEGACY_PLAY_STATE_FILE.exists():
            try:
                legacy_state = json.loads(LEGACY_PLAY_STATE_FILE.read_text(encoding="utf-8"))
            except Exception:
                legacy_state = {}

        for seat in range(1, 5):
            pid = f"player{seat}"
            p_state = legacy_state.get(pid) if isinstance(legacy_state.get(pid), dict) else default_player_dict(seat)
            _upsert_player_row_conn(conn, pid, seat, p_state)

        globals_data = default_globals_dict()
        for k, v in legacy_state.items():
            if not k.startswith("player") and k != "activityLog" and k != "_undoStack":
                globals_data[k] = v

        conn.execute(
            "INSERT OR REPLACE INTO game_globals (id, globals_json) VALUES (1, ?)",
            (json.dumps(globals_data),),
        )

    # 4. Seed Activity Log
    log_count = conn.execute("SELECT COUNT(*) AS cnt FROM activity_log").fetchone()["cnt"]
    if log_count == 0 and LEGACY_ACTIVITY_LOG_FILE.exists():
        try:
            entries = json.loads(LEGACY_ACTIVITY_LOG_FILE.read_text(encoding="utf-8"))
            if isinstance(entries, list):
                for entry in entries[-40:]:
                    if isinstance(entry, dict):
                        conn.execute(
                            "INSERT INTO activity_log (entry_json) VALUES (?)",
                            (json.dumps(entry),),
                        )
        except Exception:
            pass


def _upsert_player_row_conn(conn, player_id, seat, player_state):
    """Internal helper to write a single player dictionary into the `players` table."""
    ck = player_state.get("citiesAndKnights")
    if not isinstance(ck, dict):
        ck = default_cities_and_knights_state()

    conn.execute("""
        INSERT OR REPLACE INTO players (
            player_id, seat, player_name,
            hand_json, roads_json, structures_json, history_json, cities_knights_json,
            longestroad, longestroadmanual, largestarmy, largestarmymanual,
            knightplayed, victory_point, score
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        player_id,
        int(seat),
        str(player_state.get("playerName") or f"Player {seat}")[:5],
        json.dumps(player_state.get("hand") or []),
        json.dumps(player_state.get("roads") or []),
        json.dumps(player_state.get("structures") or []),
        json.dumps(player_state.get("history") or []),
        json.dumps(ck),
        int(player_state.get("longestroad") or 0),
        int(player_state.get("longestroadmanual") or 0),
        int(player_state.get("largestarmy") or 0),
        int(player_state.get("largestarmymanual") or 0),
        int(player_state.get("knightplayed") or 0),
        int(player_state.get("victory_point") or 0),
        int(player_state.get("score") or 0),
    ))


def _row_to_player_dict(row):
    return {
        "playerName": row["player_name"],
        "hand": json.loads(row["hand_json"] or "[]"),
        "roads": json.loads(row["roads_json"] or "[]"),
        "structures": json.loads(row["structures_json"] or "[]"),
        "history": json.loads(row["history_json"] or "[]"),
        "citiesAndKnights": json.loads(row["cities_knights_json"] or "{}"),
        "longestroad": row["longestroad"],
        "longestroadmanual": row["longestroadmanual"],
        "largestarmy": row["largestarmy"],
        "largestarmymanual": row["largestarmymanual"],
        "knightplayed": row["knightplayed"],
        "victory_point": row["victory_point"],
        "score": row["score"],
    }


def _assemble_play_state_conn(conn, requesting_player_id=None):
    """Builds the full `play_state` dictionary from the SQLite tables."""
    globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
    state = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()

    player_rows = conn.execute("SELECT * FROM players ORDER BY seat ASC").fetchall()
    for r in player_rows:
        state[r["player_id"]] = _row_to_player_dict(r)

    for seat in range(1, 5):
        pid = f"player{seat}"
        if pid not in state:
            state[pid] = default_player_dict(seat)

    # Sync registered player names from player_registry
    reg_rows = conn.execute("SELECT seat, name FROM player_registry").fetchall()
    for reg in reg_rows:
        pid = f"player{reg['seat']}"
        if pid in state and reg["name"]:
            state[pid]["playerName"] = reg["name"][:5]

    # Provide per-player undo availability count
    turn_num = state.get("turnNumber", 1)
    if requesting_player_id:
        undo_cnt = conn.execute(
            "SELECT COUNT(*) as cnt FROM action_history WHERE turn_number = ? AND player_id = ?",
            (turn_num, requesting_player_id),
        ).fetchone()["cnt"]
        state["_playerUndoCount"] = undo_cnt
    else:
        state["_playerUndoCount"] = 0

    # Attach latest 40 activity log entries
    log_rows = conn.execute(
        "SELECT entry_json FROM activity_log ORDER BY id DESC LIMIT 40"
    ).fetchall()
    state["activityLog"] = [json.loads(r["entry_json"]) for r in reversed(log_rows)]

    return state


# ==============================================================================
# 1. DROP-IN COMPATIBLE FUNCTIONS FOR routes_catan2.py
# ==============================================================================

def load_latest_catan_board_state_from_json():
    """Returns board state JSON string from SQLite (board_state table)."""
    with get_db_connection(immediate=False) as conn:
        row = conn.execute("SELECT board_json FROM board_state WHERE id = 1").fetchone()
        if row and row["board_json"]:
            return row["board_json"]
        default_board = json.dumps({"boardTiles": DEFAULT_BOARD_TILES})
        conn.execute("INSERT OR REPLACE INTO board_state (id, board_json) VALUES (1, ?)", (default_board,))
        return default_board


def save_catan_board_state_to_json(board_state_json):
    """Saves board state JSON string to SQLite."""
    try:
        parsed = json.loads(board_state_json) if isinstance(board_state_json, str) else board_state_json
        if not isinstance(parsed, dict) or not parsed.get("boardTiles"):
            return False
        with get_db_connection(immediate=True) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO board_state (id, board_json) VALUES (1, ?)",
                (json.dumps(parsed),),
            )
        return True
    except Exception as e:
        print(f"Error saving Catan 2 board state to SQLite: {e}", flush=True)
        return False


def load_catan_player_registry():
    """Returns {'players': [...]} from SQLite."""
    with get_db_connection(immediate=False) as conn:
        rows = conn.execute("SELECT * FROM player_registry ORDER BY seat ASC").fetchall()
        players = [
            {
                "seat": r["seat"],
                "name": r["name"],
                "code": r["code"],
                "passphrase_salt": r["passphrase_salt"],
                "passphrase_hash": r["passphrase_hash"],
                "color": r["color"],
            }
            for r in rows
        ]
        return {"players": players}


def save_catan_player_registry(registry):
    """Saves {'players': [...]} into `player_registry` table."""
    players = (registry or {}).get("players", [])
    with get_db_connection(immediate=True) as conn:
        conn.execute("DELETE FROM player_registry;")
        for p in players:
            seat = int(p["seat"])
            name = str(p.get("name") or f"Player {seat}").strip()[:5]
            conn.execute("""
                INSERT INTO player_registry (seat, name, code, passphrase_salt, passphrase_hash, color)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (
                seat,
                name,
                str(p.get("code") or ""),
                str(p.get("passphrase_salt") or ""),
                str(p.get("passphrase_hash") or ""),
                p.get("color"),
            ))
            conn.execute(
                "UPDATE players SET player_name = ? WHERE player_id = ?",
                (name, f"player{seat}"),
            )
    return True


def load_play_state_dict(requesting_player_id=None):
    """Returns full play_state dictionary from SQLite."""
    with get_db_connection(immediate=False) as conn:
        return _assemble_play_state_conn(conn, requesting_player_id=requesting_player_id)


def load_play_state_from_json(requesting_player_id=None):
    """Returns assembled play_state as JSON string."""
    try:
        return json.dumps(load_play_state_dict(requesting_player_id=requesting_player_id))
    except Exception as e:
        print(f"Error loading play state from SQLite: {e}", flush=True)
        return None


def save_play_state_dict(state, authorized_player_ids=None, allow_other_hand_change=False):
    """Saves play_state into SQLite, protecting other players' hands from stale client snapshots."""
    if not isinstance(state, dict):
        return False
    try:
        with get_db_connection(immediate=True) as conn:
            reg_rows = conn.execute("SELECT seat, name FROM player_registry").fetchall()
            reg_names = {f"player{r['seat']}": r["name"][:5] for r in reg_rows if r["name"]}

            for seat in range(1, 5):
                pid = f"player{seat}"
                if pid not in state or not isinstance(state[pid], dict):
                    continue

                incoming_p = dict(state[pid])
                if pid in reg_names:
                    incoming_p["playerName"] = reg_names[pid]
                elif incoming_p.get("playerName"):
                    incoming_p["playerName"] = str(incoming_p["playerName"]).strip()[:5]

                # Protect other players' hands from stale overwrites
                if (
                    authorized_player_ids is not None
                    and pid not in authorized_player_ids
                    and not allow_other_hand_change
                ):
                    existing = conn.execute(
                        "SELECT hand_json, cities_knights_json FROM players WHERE player_id = ?",
                        (pid,),
                    ).fetchone()
                    if existing:
                        incoming_p["hand"] = json.loads(existing["hand_json"] or "[]")
                        saved_ck = json.loads(existing["cities_knights_json"] or "{}")
                        client_ck = incoming_p.get("citiesAndKnights") or {}
                        if len(client_ck.get("progressCards", [])) >= len(saved_ck.get("progressCards", [])):
                            client_ck["progressCards"] = saved_ck.get("progressCards", [])
                            incoming_p["citiesAndKnights"] = client_ck

                _upsert_player_row_conn(conn, pid, seat, incoming_p)

            # Save non-player globals
            globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
            globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()
            for k, v in state.items():
                if not k.startswith("player") and k != "activityLog" and k != "_undoStack":
                    globals_data[k] = v

            conn.execute(
                "INSERT OR REPLACE INTO game_globals (id, globals_json) VALUES (1, ?)",
                (json.dumps(globals_data),),
            )
        return True
    except Exception as e:
        print(f"Error saving play state to SQLite: {e}", flush=True)
        return False


def save_play_state_to_json(player_state_json):
    """Accepts JSON string and persists to SQLite."""
    try:
        state = json.loads(player_state_json) if isinstance(player_state_json, str) else player_state_json
        return save_play_state_dict(state)
    except Exception as e:
        print(f"Error in save_play_state_to_json (SQLite): {e}", flush=True)
        return False


# ==============================================================================
# 2. ACTIVITY LOG FUNCTIONS
# ==============================================================================

def load_catan2_activity_log(state=None):
    with get_db_connection(immediate=False) as conn:
        rows = conn.execute(
            "SELECT entry_json FROM activity_log ORDER BY id DESC LIMIT 40"
        ).fetchall()
        return [json.loads(r["entry_json"]) for r in reversed(rows)]


def save_catan2_activity_log(entries):
    with get_db_connection(immediate=True) as conn:
        conn.execute("DELETE FROM activity_log;")
        for entry in (entries or [])[-40:]:
            conn.execute(
                "INSERT INTO activity_log (entry_json) VALUES (?)",
                (json.dumps(entry),),
            )
    return True


def append_catan2_activity_entry(entry):
    with get_db_connection(immediate=True) as conn:
        conn.execute(
            "INSERT INTO activity_log (entry_json) VALUES (?)",
            (json.dumps(entry),),
        )
        conn.execute("""
            DELETE FROM activity_log
            WHERE id NOT IN (SELECT id FROM activity_log ORDER BY id DESC LIMIT 100)
        """)
        rows = conn.execute(
            "SELECT entry_json FROM activity_log ORDER BY id DESC LIMIT 40"
        ).fetchall()
        return [json.loads(r["entry_json"]) for r in reversed(rows)]

def _record_player_action_conn(conn, player_id, action_type, description, undo_data, turn_num=None):
    """Internal helper that writes to `action_history` using an already-open SQLite connection."""
    if turn_num is None:
        globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
        globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()
        turn_num = globals_data.get("turnNumber", 1)

    conn.execute("""
        INSERT INTO action_history (turn_number, player_id, action_type, description, undo_data_json)
        VALUES (?, ?, ?, ?, ?)
    """, (
        turn_num,
        player_id,
        action_type,
        description,
        json.dumps(undo_data),
    ))

    # Enforce max 10 undo actions per player per turn
    conn.execute("""
        DELETE FROM action_history
        WHERE id NOT IN (
            SELECT id FROM action_history 
            WHERE turn_number = ? AND player_id = ? 
            ORDER BY id DESC LIMIT 10
        ) AND turn_number = ? AND player_id = ?
    """, (turn_num, player_id, turn_num, player_id))


def record_player_action_db(player_id, action_type, description, undo_data, conn=None):
    """
    Records an action performed by `player_id` during the current turn.
    If `conn` is provided, reuses the active transaction without opening a second connection!
    """
    if conn is not None:
        _record_player_action_conn(conn, player_id, action_type, description, undo_data)
        return
    with get_db_connection(immediate=True) as new_conn:
        _record_player_action_conn(new_conn, player_id, action_type, description, undo_data)



def can_player_undo_db(player_id):
    """Returns True if `player_id` has undoable actions in the current turn."""
    with get_db_connection(immediate=False) as conn:
        globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
        globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()
        turn_num = globals_data.get("turnNumber", 1)

        count = conn.execute("""
            SELECT COUNT(*) as cnt FROM action_history 
            WHERE turn_number = ? AND player_id = ?
        """, (turn_num, player_id)).fetchone()["cnt"]
        return count > 0


def undo_player_action_db(player_id):
    """
    Reverts the last action performed ONLY by `player_id` in the current turn.
    Does NOT affect other players unless the action was an interactive steal/transfer.
    Returns (success: bool, message: str, updated_play_state: dict).
    """
    with get_db_connection(immediate=True) as conn:
        globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
        globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()
        turn_num = globals_data.get("turnNumber", 1)

        # 1. Fetch latest action for this specific player in current turn
        action_row = conn.execute("""
            SELECT * FROM action_history 
            WHERE turn_number = ? AND player_id = ? 
            ORDER BY id DESC LIMIT 1
        """, (turn_num, player_id)).fetchone()

        if not action_row:
            return False, "No actions to undo in your current turn.", _assemble_play_state_conn(conn)

        action_id = action_row["id"]
        action_type = action_row["action_type"]
        undo_data = json.loads(action_row["undo_data_json"])

        p_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (player_id,)).fetchone()
        player_dict = _row_to_player_dict(p_row) if p_row else default_player_dict(player_id[-1])

        # 2. Revert specifically based on action type
        if action_type == "pick":
            # Revert card pick: remove the exact picked cards from hand
            picked_cards = undo_data.get("cards", [])
            for c in picked_cards:
                if c in player_dict["hand"]:
                    player_dict["hand"].remove(c)
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Undid pick of {len(picked_cards)} card(s)."

        elif action_type == "drop":
            # Revert card drop: restore dropped cards to hand
            dropped_cards = undo_data.get("cards", [])
            player_dict["hand"].extend(dropped_cards)
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Restored {len(dropped_cards)} dropped card(s) to hand."

        elif action_type == "give":
            # Revert transfer: return cards from target back to sender
            target_id = undo_data.get("target_id")
            transferred_cards = undo_data.get("cards", [])
            t_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (target_id,)).fetchone()
            if t_row:
                target_dict = _row_to_player_dict(t_row)
                for c in transferred_cards:
                    if c in target_dict["hand"]:
                        target_dict["hand"].remove(c)
                _upsert_player_row_conn(conn, target_id, t_row["seat"], target_dict)

            player_dict["hand"].extend(transferred_cards)
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Undid transfer of {len(transferred_cards)} card(s)."

        elif action_type == "steal":
            # Revert steal: return stolen card from actor back to victim
            target_id = undo_data.get("target_id")
            stolen_card = undo_data.get("stolen_card")
            if stolen_card and stolen_card in player_dict["hand"]:
                player_dict["hand"].remove(stolen_card)
                t_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (target_id,)).fetchone()
                if t_row:
                    target_dict = _row_to_player_dict(t_row)
                    target_dict["hand"].append(stolen_card)
                    _upsert_player_row_conn(conn, target_id, t_row["seat"], target_dict)
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Undid steal: returned {stolen_card} to opponent."

        elif action_type == "build_piece":
            # Revert build: restore previous structures/roads and refunded costs
            if "structures" in undo_data:
                player_dict["structures"] = undo_data["structures"]
            if "roads" in undo_data:
                player_dict["roads"] = undo_data["roads"]
            if "hand" in undo_data:
                player_dict["hand"] = undo_data["hand"]
            if "score" in undo_data:
                player_dict["score"] = undo_data["score"]
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Undid {undo_data.get('piece', 'placement')}."

        elif action_type == "play_card":
            # Revert progress card: return card to player hand and reset card flags
            card_name = undo_data.get("card")
            if card_name:
                ck = player_dict.get("citiesAndKnights") or default_cities_and_knights_state()
                ck["progressCards"].append(card_name)
                player_dict["citiesAndKnights"] = ck
            if "hand" in undo_data:
                player_dict["hand"] = undo_data["hand"]
            if "improvements" in undo_data:
                player_dict.setdefault("citiesAndKnights", default_cities_and_knights_state())["improvements"] = undo_data["improvements"]
            _upsert_player_row_conn(conn, player_id, p_row["seat"], player_dict)
            msg = f"Undid play of {card_name}."

        else:
            # Generic player state rollback
            if "player_state" in undo_data:
                _upsert_player_row_conn(conn, player_id, p_row["seat"], undo_data["player_state"])
            msg = f"Undid {action_type}."

        # 3. Remove this action from history so it cannot be undone twice
        conn.execute("DELETE FROM action_history WHERE id = ?", (action_id,))

        updated_state = _assemble_play_state_conn(conn, requesting_player_id=player_id)
        return True, msg, updated_state


def advance_turn_db(next_player_id, current_player_id):
    """
    Called when a turn successfully ends:
    - Increments `turnNumber` by 1.
    - Sets `_currentTurnPlayerId` to `next_player_id`.
    - Resets turn-specific flags.
    (Leaves `board_state` untouched).
    """
    with get_db_connection(immediate=True) as conn:
        globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
        globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()

        globals_data["turnNumber"] = globals_data.get("turnNumber", 1) + 1
        globals_data["_currentTurnPlayerId"] = next_player_id
        globals_data["_turnRolled"] = False
        globals_data["_robberMoveAvailable"] = False
        globals_data["_robberMovePlayerId"] = None
        globals_data["_robberMoveMode"] = None
        globals_data["_freeRoads"] = 0
        globals_data["_freeRoadsPlayerId"] = None
        globals_data["_freeWalls"] = 0
        globals_data["_freeWallsPlayerId"] = None
        globals_data["_craneActivePlayerId"] = None
        globals_data["_medicineActivePlayerId"] = None
        globals_data["_smithActivePlayerId"] = None
        globals_data["_smithPromotionsRemaining"] = 0
        globals_data["_pendingDiscards"] = {}
        globals_data.pop("_alchemistDice", None)
        globals_data.pop("_inventorSelection", None)

        conn.execute(
            "INSERT OR REPLACE INTO game_globals (id, globals_json) VALUES (1, ?)",
            (json.dumps(globals_data),),
        )
        return _assemble_play_state_conn(conn)


def reset_game_db(new_decks=None):
    """
    Clears player seats, player hands/structures, activity logs, and undo history,
    while keeping `board_state` 100% untouched!
    """
    with get_db_connection(immediate=True) as conn:
        conn.execute("DELETE FROM player_registry;")
        conn.execute("DELETE FROM activity_log;")
        conn.execute("DELETE FROM players;")
        conn.execute("DELETE FROM action_history;")  # Clears all undo histories

        for seat in range(1, 5):
            pid = f"player{seat}"
            _upsert_player_row_conn(conn, pid, seat, default_player_dict(seat))

        fresh_globals = default_globals_dict(new_decks=new_decks)
        conn.execute(
            "INSERT OR REPLACE INTO game_globals (id, globals_json) VALUES (1, ?)",
            (json.dumps(fresh_globals),),
        )
        return _assemble_play_state_conn(conn)


def execute_hand_transaction_db(action, player_id, cards=None, target_id=None, record_undo=True):

    """
    Atomically executes a card transaction ('pick', 'drop', 'give', 'steal') at the row level
    and automatically records an undo action in `action_history` for this player and turn!
    """
    cards = cards or []
    if player_id not in {f"player{i}" for i in range(1, 5)}:
        return False, "Invalid player ID.", {}

    with get_db_connection(immediate=True) as conn:
        globals_row = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
        globals_data = json.loads(globals_row["globals_json"]) if globals_row else default_globals_dict()

        if globals_data.get("_turnPhase") == "setup" and action not in ("drop", "give"):
            return False, "Finish setup before performing card transactions.", {}

        p_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (player_id,)).fetchone()
        if not p_row:
            return False, "Player not found.", {}

        player_hand = json.loads(p_row["hand_json"] or "[]")
        player_name = p_row["player_name"]
        result_info = {"player_id": player_id, "player_name": player_name, "action": action}

        if action == "pick":
            if not isinstance(cards, list) or not cards or any(
                not isinstance(card, str) or card not in
                ("wood", "brick", "rock", "sheep", "hay", "paper", "cloth", "coin")
                for card in cards
            ):
                return False, "Select valid resource or commodity cards.", {}
            valid_cards = cards
            player_hand.extend(valid_cards)
            conn.execute(
                "UPDATE players SET hand_json = ? WHERE player_id = ?",
                (json.dumps(player_hand), player_id),
            )
            stored = conn.execute("SELECT hand_json FROM players WHERE player_id = ?", (player_id,)).fetchone()
            if not stored or json.loads(stored["hand_json"]) != player_hand:
                raise RuntimeError("Card pick verification failed; changes rolled back.")
            if record_undo:
                record_player_action_db(player_id, "pick", f"took {len(valid_cards)} cards", {"cards": valid_cards}, conn=conn)
                

            result_info["cards"] = dict(Counter(valid_cards))
            result_info["count"] = len(valid_cards)
            result_info["verified"] = True

        elif action in ("drop", "give"):
            if not isinstance(cards, list) or not cards or any(
                not isinstance(card, str) or card not in
                ("wood", "brick", "rock", "sheep", "hay", "paper", "cloth", "coin")
                for card in cards
            ):
                return False, "Select valid resource or commodity cards.", {}
            if Counter(cards) - Counter(player_hand):
                return False, "Selected cards are no longer in your hand. Refresh and select again.", {}
            if action == "give":
                if target_id not in {f"player{i}" for i in range(1, 5)} or target_id == player_id:
                    return False, "Invalid recipient player.", {}
                t_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (target_id,)).fetchone()
                if not t_row:
                    return False, "Recipient player not found.", {}
                target_hand = json.loads(t_row["hand_json"] or "[]")
                target_name = t_row["player_name"]
            else:
                target_hand = None
                target_name = None

            moved = list(cards)
            for card in moved:
                player_hand.remove(card)
                if target_hand is not None:
                    target_hand.append(card)

            conn.execute(
                "UPDATE players SET hand_json = ? WHERE player_id = ?",
                (json.dumps(player_hand), player_id),
            )
            if action == "give" and target_hand is not None:
                conn.execute(
                    "UPDATE players SET hand_json = ? WHERE player_id = ?",
                    (json.dumps(target_hand), target_id),
                )
                if record_undo:
                    record_player_action_db(player_id, "give", f"gave {len(moved)} cards to {target_name}", {
                    "cards": moved,
                    "target_id": target_id,
                }, conn=conn)
            elif action == "drop":
                pending = globals_data.get("_pendingDiscards") or {}
                pending.pop(player_id, None)
                globals_data["_pendingDiscards"] = pending
                if record_undo:
                    record_player_action_db(player_id, "drop", f"dropped {len(moved)} cards", {"cards": moved} , conn=conn)


            result_info["cards"] = dict(Counter(moved))
            result_info["count"] = len(moved)
            result_info["target_id"] = target_id
            result_info["target_name"] = target_name
            expected_hands = {player_id: player_hand}
            if action == "give":
                expected_hands[target_id] = target_hand
            for affected_id, expected_hand in expected_hands.items():
                stored = conn.execute(
                    "SELECT hand_json FROM players WHERE player_id = ?", (affected_id,)
                ).fetchone()
                if not stored or json.loads(stored["hand_json"]) != expected_hand:
                    raise RuntimeError("Card transaction verification failed; changes rolled back.")
            result_info["verified"] = True

        elif action == "steal":
            if target_id not in {f"player{i}" for i in range(1, 5)} or target_id == player_id:
                return False, "Invalid target player.", {}
            t_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (target_id,)).fetchone()
            if not t_row:
                return False, "Target player not found.", {}
            target_hand = json.loads(t_row["hand_json"] or "[]")
            if not target_hand:
                return False, "That player has no cards to steal.", {}

            stolen_card = random.choice(target_hand)
            target_hand.remove(stolen_card)
            player_hand.append(stolen_card)

            conn.execute(
                "UPDATE players SET hand_json = ? WHERE player_id = ?",
                (json.dumps(player_hand), player_id),
            )
            conn.execute(
                "UPDATE players SET hand_json = ? WHERE player_id = ?",
                (json.dumps(target_hand), target_id),
            )
            for affected_id, expected_hand in ((player_id, player_hand), (target_id, target_hand)):
                stored = conn.execute(
                    "SELECT hand_json FROM players WHERE player_id = ?", (affected_id,)
                ).fetchone()
                if not stored or json.loads(stored["hand_json"]) != expected_hand:
                    raise RuntimeError("Card transaction verification failed; changes rolled back.")
            if record_undo:
                record_player_action_db(player_id, "steal", f"stole from {t_row['player_name']}", {
                    "stolen_card": stolen_card,
                    "target_id": target_id,
                }, conn=conn)

            result_info["stolen_card"] = stolen_card
            result_info["target_id"] = target_id
            result_info["target_name"] = t_row["player_name"]
            result_info["verified"] = True

        elif action == "spy":
            if target_id not in {f"player{i}" for i in range(1, 5)} or target_id == player_id:
                return False, "Invalid Spy opponent.", {}
            if not isinstance(cards, list) or len(cards) != 1 or not isinstance(cards[0], str):
                return False, "Choose one opponent progress card.", {}
            stolen_card = cards[0]
            if stolen_card in ("constitution", "printer", "victory_point"):
                return False, "Spy cannot take Victory Point cards.", {}
            target_row = conn.execute("SELECT * FROM players WHERE player_id = ?", (target_id,)).fetchone()
            if not target_row:
                return False, "Spy opponent not found.", {}
            player_ck = json.loads(p_row["cities_knights_json"] or "{}")
            target_ck = json.loads(target_row["cities_knights_json"] or "{}")
            player_cards = player_ck.get("progressCards") or []
            target_cards = target_ck.get("progressCards") or []
            if "spy" not in player_cards:
                return False, "Spy is no longer in your hand.", {}
            if stolen_card not in target_cards:
                return False, "The selected progress card is no longer in the opponent's hand.", {}
            player_cards.remove("spy")
            player_cards.append(stolen_card)
            target_cards.remove(stolen_card)
            player_ck["progressCards"] = player_cards
            target_ck["progressCards"] = target_cards
            for affected_id, expected_ck in ((player_id, player_ck), (target_id, target_ck)):
                conn.execute(
                    "UPDATE players SET cities_knights_json = ? WHERE player_id = ?",
                    (json.dumps(expected_ck), affected_id),
                )
                stored = conn.execute(
                    "SELECT cities_knights_json FROM players WHERE player_id = ?", (affected_id,)
                ).fetchone()
                if not stored or json.loads(stored["cities_knights_json"]) != expected_ck:
                    raise RuntimeError("Spy transaction verification failed; changes rolled back.")
            decks = globals_data.setdefault("progressCardDecks", {})
            decks.setdefault("politics", []).insert(0, "spy")
            conn.execute(
                "DELETE FROM action_history WHERE player_id IN (?, ?)", (player_id, target_id)
            )
            globals_data["_undoStack"] = []
            result_info.update({
                "stolen_card": stolen_card,
                "target_id": target_id,
                "target_name": target_row["player_name"],
                "verified": True,
            })

        elif action == "drop_progress_card":
            card_to_drop = cards[0] if cards and isinstance(cards[0], str) else None
            card_index = int(target_id) if str(target_id).isdigit() else -1
            ck = json.loads(p_row["cities_knights_json"] or "{}")
            prog_cards = ck.get("progressCards") if isinstance(ck.get("progressCards"), list) else []

            dropped = None
            if 0 <= card_index < len(prog_cards) and (not card_to_drop or prog_cards[card_index] == card_to_drop):
                dropped = prog_cards.pop(card_index)
            elif card_to_drop and card_to_drop in prog_cards:
                prog_cards.remove(card_to_drop)
                dropped = card_to_drop

            if not dropped:
                return False, "Progress card is no longer in your hand.", {}

            ck["progressCards"] = prog_cards
            conn.execute(
                "UPDATE players SET cities_knights_json = ? WHERE player_id = ?",
                (json.dumps(ck), player_id),
            )
            # Return non-VP card to bottom of its deck
            if dropped not in ("constitution", "printer", "victory_point"):
                decks = globals_data.get("progressCardDecks") or {}
                for cat, deck_cards in decks.items():
                    if isinstance(deck_cards, list) and dropped in (
                        {"merchant", "harbor", "merchant_fleet", "master_merchant", "trade_monopoly", "resource_monopoly"} if cat == "trade"
                        else {"bishop", "diplomat", "warlord", "wedding", "intrigue", "saboteur", "spy", "deserter"} if cat == "politics"
                        else {"alchemist", "crane", "mining", "irrigation", "inventor", "engineer", "medicine", "smith", "road_building"}
                    ):
                        deck_cards.insert(0, dropped)
                        break

            if record_undo:
                record_player_action_db(player_id, "drop_progress_card", f"dropped {dropped}", {
                    "card": dropped,
                    "player_state": _row_to_player_dict(p_row),
                }, conn=conn)
            result_info["dropped_card"] = dropped

        else:
            return False, f"Unsupported transaction action: {action}", {}

        conn.execute(
            "INSERT OR REPLACE INTO game_globals (id, globals_json) VALUES (1, ?)",
            (json.dumps(globals_data),),
        )
        if action == "spy":
            stored_globals = conn.execute("SELECT globals_json FROM game_globals WHERE id = 1").fetchone()
            if not stored_globals or json.loads(stored_globals["globals_json"]) != globals_data:
                raise RuntimeError("Spy deck verification failed; changes rolled back.")
        return True, "Success", result_info
