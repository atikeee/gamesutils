from flask import jsonify, redirect, render_template, request, url_for
from dashboard import PROJECT_ROOT, dashboard_tile
import os
import re
import sqlite3
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from html import escape

BOOKMARKS_FILE = os.path.join(PROJECT_ROOT, "data", "bookmark_2_html.txt")
ACRONYM_FILE = os.path.join(PROJECT_ROOT, "data", "acronyms.csv")
LINUX_REMOTE_HOSTS = (
    'tscided0307131.sc.intel.com',
    'torided2126182.to.intel.com',
)
LINUX_SSH_USERNAME = os.environ.get('LINUX_SSH_USERNAME', 'rahmanma')
LINUX_SEARCH_DATABASE = os.path.join(PROJECT_ROOT, 'instance', 'work_linux_search.sqlite3')


def _linux_database_path(app=None):
    if app is not None:
        return app.config.setdefault('WORK_LINUX_DATABASE', LINUX_SEARCH_DATABASE)
    return LINUX_SEARCH_DATABASE


def _initialize_linux_search_database(app=None):
    path = _linux_database_path(app)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with sqlite3.connect(path, timeout=10) as connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS linux_search_values (
                category TEXT NOT NULL,
                value TEXT NOT NULL,
                success_count INTEGER NOT NULL DEFAULT 1,
                last_used TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (category, value)
            )
        """)
        connection.commit()


def _linux_suggestions(app, category, query=''):
    category = (category or '').strip().lower()
    query = (query or '').strip()
    if category not in {'tech', 'top', 'prod', 'design', 'masklayer', 'module'}:
        return []
    escaped_query = query.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
    with sqlite3.connect(_linux_database_path(app), timeout=10) as connection:
        rows = connection.execute("""
            SELECT value
            FROM linux_search_values
            WHERE category = ? AND (? = '' OR value LIKE ? ESCAPE '\\')
            ORDER BY success_count DESC, last_used DESC, value COLLATE NOCASE
            LIMIT 30
        """, (category, query, escaped_query + '%')).fetchall()
    return [row[0] for row in rows]


def _remember_linux_values(app, values):
    with sqlite3.connect(_linux_database_path(app), timeout=10) as connection:
        for category, value in values.items():
            value = str(value or '').strip()
            if not value:
                continue
            connection.execute("""
                INSERT INTO linux_search_values (category, value, success_count, last_used)
                VALUES (?, ?, 1, datetime('now'))
                ON CONFLICT(category, value) DO UPDATE SET
                    success_count = success_count + 1,
                    last_used = datetime('now')
            """, (category, value))
        connection.commit()


def _validate_linux_search_values(payload):
    values = {
        'tech': str(payload.get('tech') or '').strip(),
        'top': str(payload.get('top') or '').strip(),
        'prod': str(payload.get('prod') or '').strip(),
        'design': str(payload.get('design') or '').strip(),
        'masklayer': str(payload.get('masklayer') or '').strip(),
        'module': str(payload.get('module') or '').strip(),
    }
    search_mode = str(payload.get('mode') or 'module').strip().lower()
    if not re.fullmatch(r'\d{4}', values['tech']):
        return None, 'Tech must contain exactly 4 digits.'
    if not values['top']:
        return None, 'Top is required.'
    if not values['prod']:
        return None, 'Prod is required.'
    for category in ('top', 'prod', 'masklayer', 'module'):
        if not re.fullmatch(r'[A-Za-z0-9_.+/-]*', values[category]):
            return None, f'{category.title()} contains unsupported characters.'
    if values['module']:
        search_mode = 'module'
    else:
        search_mode = 'top'
    return values, search_mode


def _build_linux_search_command(values, search_mode):
    tech = values['tech']
    prod = values['prod']
    top = values['top']
    base = f'/hnfs/t{{or,sc}}cfs*/vol/p{{{tech},roject_tood,roject_toop}}*/{prod}*'
    if search_mode == 'top':
        pattern = f'{base}/{top}'
    else:
        pattern = f'{base}/{top}/'
        design = values.get('design', '')
        masklayer = values.get('masklayer', '')
        module = values.get('module', '')
        if design:
            pattern += f'{design}*/{design}*/'
        else:
            pattern += '*/*/'
        if masklayer:
            pattern += f'{masklayer}*/'
        else:
            pattern += '*/'
        if module:
            pattern += f'{module}*'
        else:
            pattern = pattern.rstrip('/')
    return f"bash -lc 'ls -1d -- {pattern} 2>/dev/null | head -n 100'"


def _linux_ssh_arguments(host, command):
    return [
        'ssh',
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=15',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'GSSAPIAuthentication=yes',
        '-o', 'GSSAPIDelegateCredentials=yes',
        '-o', 'PreferredAuthentications=gssapi-with-mic,publickey',
        '-o', 'PasswordAuthentication=no',
        '-o', 'KbdInteractiveAuthentication=no',
        f'{LINUX_SSH_USERNAME}@{host}',
        command,
    ]


def _run_linux_connection_test(host):
    command = "hostname && whoami"
    ssh_arguments = _linux_ssh_arguments(host, command)
    try:
        result = subprocess.run(
            ssh_arguments,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        stdout = (result.stdout or '').strip()
        stderr = (result.stderr or '').strip()
        return {
            'host': host,
            'ok': result.returncode == 0,
            'output': stdout,
            'error': stderr if stderr else (
                f'SSH exited with status {result.returncode}' if result.returncode != 0 else ''
            ),
        }
    except subprocess.TimeoutExpired:
        return {'host': host, 'ok': False, 'output': '', 'error': 'SSH connection timed out.'}
    except (OSError, subprocess.SubprocessError) as exception:
        return {'host': host, 'ok': False, 'output': '', 'error': str(exception)}


def _run_linux_ssh_search(host, command):
    ssh_arguments = _linux_ssh_arguments(host, command)
    try:
        result = subprocess.run(
            ssh_arguments,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        paths = [line.strip() for line in (result.stdout or '').splitlines() if line.strip()]
        return {
            'host': host,
            'ok': result.returncode == 0,
            'paths': paths[:100],
            'error': (result.stderr or '').strip() if result.returncode != 0 else '',
        }
    except subprocess.TimeoutExpired:
        return {'host': host, 'ok': False, 'paths': [], 'error': 'SSH connection timed out.'}
    except (OSError, subprocess.SubprocessError) as exception:
        return {'host': host, 'ok': False, 'paths': [], 'error': str(exception)}

# ── In-memory cache ─────────────────────────────────────────────
# Stores: {'mtime': float, 'structure': dict}
# Re-parsed only when file modification time changes → instant loads
_cache = {}

def _get_structure():
    """Return parsed structure, re-parsing only if file changed."""
    try:
        mtime = os.path.getmtime(BOOKMARKS_FILE)
    except FileNotFoundError:
        return {}

    if _cache.get('mtime') == mtime:
        return _cache['structure']          # cache hit — no disk read

    structure = _parse_bookmark_file(BOOKMARKS_FILE)
    _cache['mtime'] = mtime
    _cache['structure'] = structure
    return structure


def _parse_bookmark_file(path):
    """Parse the indent-based bookmark text file into a nested dict."""
    with open(path, 'r', encoding='utf-8') as f:
        lines = f.readlines()

    structure = {}          # OrderedDict behaviour since Python 3.7+
    current_topic = None
    current_subtopic = None

    for line in lines:
        stripped = line.rstrip('\n')
        if not stripped.strip():
            continue
        if stripped.strip().startswith('#'):
            continue
        indent = len(line) - len(line.lstrip(' '))

        if indent == 0:
            current_topic = stripped.strip()
            structure[current_topic] = {}
            current_subtopic = None
        elif indent == 4:
            current_subtopic = stripped.strip()
            if current_topic is not None:
                structure[current_topic][current_subtopic] = []
        elif indent == 8:
            if current_topic is None or current_subtopic is None:
                continue
            parts = re.split(r'[\t,]', stripped.strip(), maxsplit=1)
            if len(parts) == 2:
                text, url = parts[0].strip(), parts[1].strip()
                structure[current_topic][current_subtopic].append((text, url))

    return structure


def configure_routes_work(app, socketio):

    @app.route('/work')
    @app.route('/work/')
    @dashboard_tile(section='tools', title='Work', description='Triage and reference tools.', icon='clipboard', order=10)
    def work_dashboard():
        return redirect(url_for('triage_email_dashboard'))

    @app.route('/linux', methods=['GET'])
    @app.route('/linux/find-path', methods=['GET'])
    @dashboard_tile(section='tools', title='Linux', description='Search approved remote Linux paths.', icon='code', order=40)
    def linux_find_path_page():
        _initialize_linux_search_database(app)
        suggestions = {
            category: _linux_suggestions(app, category)
            for category in ('tech', 'top', 'prod', 'design', 'masklayer', 'module')
        }
        return render_template('work/linux.html', suggestions=suggestions)

    @app.route('/linux/find-path/test', methods=['POST'])
    def linux_find_path_test():
        results = []
        with ThreadPoolExecutor(max_workers=len(LINUX_REMOTE_HOSTS)) as executor:
            futures = {
                executor.submit(_run_linux_connection_test, host): host
                for host in LINUX_REMOTE_HOSTS
            }
            for future in as_completed(futures):
                try:
                    results.append(future.result())
                except Exception as exception:
                    host = futures[future]
                    results.append({'host': host, 'ok': False, 'output': '', 'error': str(exception)})
        results.sort(key=lambda result: LINUX_REMOTE_HOSTS.index(result['host']) if result['host'] in LINUX_REMOTE_HOSTS else 99)
        return jsonify({'status': 'success', 'results': results})

    @app.route('/linux/find-path/search', methods=['POST'])
    def linux_find_path_search():
        payload = request.get_json(silent=True) or request.form.to_dict()
        values, validated_mode = _validate_linux_search_values(payload)
        if values is None:
            return jsonify({'status': 'error', 'message': validated_mode}), 400

        _initialize_linux_search_database(app)
        command = _build_linux_search_command(values, validated_mode)
        results = []
        with ThreadPoolExecutor(max_workers=len(LINUX_REMOTE_HOSTS)) as executor:
            futures = {
                executor.submit(_run_linux_ssh_search, host, command): host
                for host in LINUX_REMOTE_HOSTS
            }
            for future in as_completed(futures):
                try:
                    results.append(future.result())
                except Exception as exception:
                    host = futures[future]
                    results.append({'host': host, 'ok': False, 'paths': [], 'error': str(exception)})
        results.sort(key=lambda result: LINUX_REMOTE_HOSTS.index(result['host']) if result['host'] in LINUX_REMOTE_HOSTS else 99)

        successful = [result for result in results if result['ok']]
        valid_results = [
            result for result in results
            if result['ok'] and isinstance(result.get('paths'), list) and bool(result['paths'])
        ]
        if valid_results:
            _remember_linux_values(app, values)
            return jsonify({'status': 'success', 'command': command, 'results': results})
        if any(result['ok'] for result in results):
            return jsonify({'status': 'success', 'message': 'The SSH commands succeeded, but no matching paths were returned.', 'command': command, 'results': results})
        return jsonify({'status': 'error', 'message': 'No remote host completed the SSH command successfully.', 'command': command, 'results': results}), 502

    @app.route('/linux/find-path/suggestions', methods=['GET'])
    def linux_find_path_suggestions():
        _initialize_linux_search_database(app)
        category = request.args.get('category', '')
        query = request.args.get('q', '')
        return jsonify({'status': 'success', 'values': _linux_suggestions(app, category, query)})

    # ── VIEW PAGE ────────────────────────────────────────────────
    @app.route("/links")
    @dashboard_tile(section="tools", title="Useful Links", description="Browse the curated collection of links.", icon="link", order=20)
    def links():
        structure = _get_structure()
        return render_template("work/links.html", structure=structure)

    # ── EDITOR: GET (show editor) ────────────────────────────────
    @app.route("/links/edit", methods=["GET"])
    def links_edit():
        try:
            with open(BOOKMARKS_FILE, 'r', encoding='utf-8') as f:
                content = f.read()
        except FileNotFoundError:
            content = ""
        return render_template("work/links_edit.html", content=content)

    # ── EDITOR: POST (save file) ─────────────────────────────────
    @app.route("/links/edit", methods=["POST"])
    def links_edit_save():
        content = request.form.get("content", "")
        content = content.strip('\r\n') + '\n'
        try:
            with open(BOOKMARKS_FILE, 'w', encoding='utf-8') as f:
                f.write(content)
            # Bust cache immediately so /links picks up changes
            _cache.clear()
            return jsonify({"status": "success", "message": "Saved ✓"})
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500

    # ── API: raw txt content (for editor fetch) ──────────────────
    @app.route("/links/raw")
    def links_raw():
        try:
            with open(BOOKMARKS_FILE, 'r', encoding='utf-8') as f:
                content = f.read()
            return jsonify({"status": "success", "content": content})
        except FileNotFoundError:
            return jsonify({"status": "error", "content": ""})

    # ── ACRONYMS: VIEW PAGE ──────────────────────────────────────
    @app.route("/acronyms")
    @dashboard_tile(section="tools", title="Acronyms", description="Browse and search the acronym reference.", icon="book", order=30)
    def acronyms():
        """
        Render the acronyms page. The page will fetch acronym.csv via /acronyms/data.
        """
        return render_template("work/acronyms.html")
        #return "hello"
    # ── ACRONYMS: APPEND NEW ROW (API) ───────────────────────────
    @app.route("/acronyms/add", methods=["POST"])
    def acronyms_add():
        """
        Append a new acronym row to acronym.csv.
        Expects JSON: { "acronym": "...", "meaning": "...", "description": "..." }
        """
        data = request.get_json(silent=True) or {}
        acronym = (data.get("acronym") or "").strip()
        meaning = (data.get("meaning") or "").strip()
        description = (data.get("description") or "").strip()

        if not acronym or not meaning:
            return jsonify({"status": "error", "message": "Acronym and Meaning are required."}), 400

        # Ensure file exists with header
        file_exists = os.path.exists(ACRONYM_FILE)
        try:
            with open(ACRONYM_FILE, "a", encoding="utf-8", newline="") as f:
                if not file_exists:
                    f.write("Acronym,Meaning,Description\n")
                # naive CSV escaping for commas and quotes
                def csv_escape(val: str) -> str:
                    if '"' in val or ',' in val or '\n' in val:
                        return '"' + val.replace('"', '""') + '"'
                    return val
                line = ",".join([
                    csv_escape(acronym),
                    csv_escape(meaning),
                    csv_escape(description),
                ]) + "\n"
                f.write(line)
        except Exception as e:
            return jsonify({"status": "error", "message": str(e)}), 500

        return jsonify({"status": "success", "message": "Acronym added."})
    # ── ACRONYMS: RAW CSV (for client-side fetch) ────────────────
    @app.route("/acronyms/data")
    def acronyms_data():
        """
        Return the raw acronyms.csv text for the client-side table.
        """
        if not os.path.exists(ACRONYM_FILE):
            # ensure header exists so PapaParse has structure
            with open(ACRONYM_FILE, "w", encoding="utf-8", newline="") as f:
                f.write("Acronym,Meaning,Description\n")
        with open(ACRONYM_FILE, "r", encoding="utf-8") as f:
            content = f.read()
        return app.response_class(content, mimetype="text/plain")