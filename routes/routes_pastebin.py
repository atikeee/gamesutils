import html
import json
import os
import re
import string
import tempfile
from pathlib import Path

import requests
from flask import abort, jsonify, make_response, render_template, request


PASTEBIN_DIRECTORY = Path(__file__).resolve().parents[1] / 'data' / 'pastebin'
MAX_PASTE_BYTES = 10 * 1024 * 1024
TRILIUM_URL = 'https://notes.atiq.us/etapi'
NOTE_ID = re.compile(r'^[A-Za-z0-9_]{4,32}$')


def configure_routes_pastebin(app):
    directory = Path(app.config.setdefault('PASTEBIN_DIRECTORY', str(PASTEBIN_DIRECTORY)))
    token_path = directory / 'trilium_token.txt'

    def valid_trilium_token(token):
        return (isinstance(token, str) and 0 < len(token) <= 2048
                and all(33 <= ord(char) <= 126 for char in token))

    def saved_trilium_token():
        try:
            return token_path.read_text(encoding='ascii').strip()
        except FileNotFoundError:
            return app.config.get('TRILIUM_ETAPI_TOKEN') or os.environ.get('TRILIUM_ETAPI_TOKEN', '')

    def trilium_request(method, path, content_type=None, **kwargs):
        token = saved_trilium_token()
        if not valid_trilium_token(token):
            abort(503, description='Configure the Trilium ETAPI token first.')
        headers = {'Authorization': token}
        if content_type:
            headers['Content-Type'] = content_type
        try:
            response = requests.request(method, TRILIUM_URL + path, headers=headers,
                                        timeout=(5, 30), allow_redirects=False, **kwargs)
        except requests.RequestException:
            abort(502, description='Could not reach Trilium.')
        if response.status_code in (401, 403):
            abort(401, description='Trilium rejected the token or denied access.')
        if response.status_code == 404:
            abort(404, description='Trilium note not found.')
        if not 200 <= response.status_code < 300:
            abort(502, description=f'Trilium returned HTTP {response.status_code}.')
        return response

    def trilium_note(note_id):
        if not isinstance(note_id, str) or not NOTE_ID.fullmatch(note_id):
            abort(400, description='Invalid note ID.')
        try:
            note = trilium_request('GET', f'/notes/{note_id}').json()
        except ValueError:
            abort(502, description='Trilium returned invalid note data.')
        if not isinstance(note, dict):
            abort(502, description='Trilium returned invalid note data.')
        return note

    def trilium_body():
        if request.headers.get('X-Pastebin-Request') != '1' or request.mimetype != 'application/json':
            abort(400)
        if request.content_length is not None and request.content_length > MAX_PASTE_BYTES + 8192:
            abort(413)
        raw = request.stream.read(MAX_PASTE_BYTES + 8193)
        if len(raw) > MAX_PASTE_BYTES + 8192:
            abort(413)
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            abort(400, description='Invalid request.')
        if not isinstance(body, dict):
            abort(400)
        return body

    @app.route('/trilium/api/config', methods=['GET', 'POST'])
    def trilium_config():
        if request.headers.get('X-Pastebin-Request') != '1':
            abort(400)
        if request.method == 'POST':
            token = trilium_body().get('token')
            if not valid_trilium_token(token):
                abort(400, description='Enter a valid ETAPI token.')
            directory.mkdir(parents=True, exist_ok=True)
            temporary_path = None
            try:
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temporary:
                    temporary_path = Path(temporary.name)
                    temporary.write(token.encode('ascii'))
                if os.name != 'nt':
                    os.chmod(temporary_path, 0o600)
                os.replace(temporary_path, token_path)
            finally:
                if temporary_path is not None:
                    temporary_path.unlink(missing_ok=True)
        response = jsonify(configured=valid_trilium_token(saved_trilium_token()))
        response.headers['Cache-Control'] = 'no-store'
        return response

    @app.route('/trilium/api/children/<note_id>', methods=['GET'])
    def trilium_children(note_id):
        if request.headers.get('X-Pastebin-Request') != '1':
            abort(400)
        note = trilium_note(note_id)
        children = note.get('childNoteIds', [])
        if not isinstance(children, list) or len(children) > 200:
            abort(502, description='This note has too many children to display.')
        results = []
        for child_id in children:
            child = trilium_note(child_id)
            results.append({'id': child_id, 'title': child.get('title', ''),
                            'type': child.get('type', ''), 'protected': bool(child.get('isProtected'))})
        response = jsonify(note={'id': note_id, 'title': note.get('title', ''),
                                 'type': note.get('type', ''), 'protected': bool(note.get('isProtected'))},
                           children=results)
        response.headers['Cache-Control'] = 'no-store'
        return response

    @app.route('/trilium/api/save', methods=['POST'])
    def trilium_save():
        body = trilium_body()
        note_id = body.get('note_id')
        text = body.get('text')
        mode = body.get('mode')
        title = body.get('title', '')
        if (not isinstance(text, str) or len(text.encode('utf-8')) > MAX_PASTE_BYTES or not text
                or mode not in ('append', 'create') or not isinstance(title, str)):
            abort(400, description='Enter text and choose a valid action.')
        note = trilium_note(note_id)
        if note.get('isProtected'):
            abort(403, description='Protected Trilium notes cannot be modified through ETAPI.')
        content = '<p>' + html.escape(text).replace('\n', '<br>') + '</p>'
        if mode == 'create':
            if not title.strip() or len(title) > 200:
                abort(400, description='Enter a note title of up to 200 characters.')
            result = trilium_request('POST', '/create-note',
                                     json={'parentNoteId': note_id, 'title': title.strip(),
                                           'type': 'text', 'content': content})
            try:
                created = result.json().get('note', {})
            except ValueError:
                abort(502, description='Trilium returned invalid note data.')
            return jsonify(status='created', title=created.get('title', title.strip()))
        if note.get('type') != 'text':
            abort(400, description='Only text notes can be appended to.')
        original = trilium_request('GET', f'/notes/{note_id}/content').content
        if len(original) > MAX_PASTE_BYTES:
            abort(413, description='The existing note is too large to update.')
        trilium_request('PUT', f'/notes/{note_id}/content', data=original + content.encode('utf-8'),
                        content_type='text/plain; charset=utf-8')
        return jsonify(status='appended', title=note.get('title', ''))

    def occupied_slots(choices):
        slots = []
        for letter in choices:
            try:
                if (directory / f'{letter}.txt').stat().st_size > 0:
                    slots.append(letter)
            except FileNotFoundError:
                pass
        return slots

    def paste_slot(slot):
        path = directory / f'{slot}.txt'
        choices = string.digits if slot in string.digits else string.ascii_lowercase
        if request.method == 'GET':
            try:
                content = path.read_text(encoding='utf-8')
            except FileNotFoundError:
                content = ''
            response = make_response(render_template('pastebin.html', slot=slot, content=content,
                                                     max_bytes=MAX_PASTE_BYTES, occupied_slots=occupied_slots(choices)))
            response.headers['Cache-Control'] = 'no-store'
            return response

        if request.headers.get('X-Pastebin-Request') != '1':
            abort(400)

        if request.method == 'DELETE':
            path.unlink(missing_ok=True)
            return jsonify(status='cleared', occupied_slots=occupied_slots(choices))

        if request.content_length is not None and request.content_length > MAX_PASTE_BYTES:
            abort(413)
        data = request.stream.read(MAX_PASTE_BYTES + 1)
        if len(data) > MAX_PASTE_BYTES:
            abort(413)
        try:
            data.decode('utf-8')
        except UnicodeDecodeError:
            abort(400, description='Text must be UTF-8.')

        if not data:
            path.unlink(missing_ok=True)
            return jsonify(status='saved', occupied_slots=occupied_slots(choices))

        directory.mkdir(parents=True, exist_ok=True)
        temporary_path = None
        try:
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temporary:
                temporary_path = Path(temporary.name)
                temporary.write(data)
            os.replace(temporary_path, path)
        finally:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)
        return jsonify(status='saved', occupied_slots=occupied_slots(choices))

    for letter in string.ascii_lowercase + string.digits:
        app.add_url_rule(f'/{letter}', endpoint=f'pastebin_{letter}', view_func=paste_slot,
                         defaults={'slot': letter}, methods=['GET', 'POST', 'DELETE'])