import os
import string
import tempfile
from pathlib import Path

from flask import abort, jsonify, make_response, render_template, request


PASTEBIN_DIRECTORY = Path(__file__).resolve().parents[1] / 'data' / 'pastebin'
MAX_PASTE_BYTES = 10 * 1024 * 1024


def configure_routes_pastebin(app):
    directory = Path(app.config.setdefault('PASTEBIN_DIRECTORY', str(PASTEBIN_DIRECTORY)))

    def paste_slot(slot):
        path = directory / f'{slot}.txt'
        if request.method == 'GET':
            try:
                content = path.read_text(encoding='utf-8')
            except FileNotFoundError:
                content = ''
            response = make_response(render_template('pastebin.html', slot=slot, content=content,
                                                     max_bytes=MAX_PASTE_BYTES))
            response.headers['Cache-Control'] = 'no-store'
            return response

        if request.headers.get('X-Pastebin-Request') != '1':
            abort(400)

        if request.method == 'DELETE':
            path.unlink(missing_ok=True)
            return jsonify(status='cleared')

        if request.content_length is not None and request.content_length > MAX_PASTE_BYTES:
            abort(413)
        data = request.stream.read(MAX_PASTE_BYTES + 1)
        if len(data) > MAX_PASTE_BYTES:
            abort(413)
        try:
            data.decode('utf-8')
        except UnicodeDecodeError:
            abort(400, description='Text must be UTF-8.')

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
        return jsonify(status='saved')

    for letter in string.ascii_lowercase:
        app.add_url_rule(f'/{letter}', endpoint=f'pastebin_{letter}', view_func=paste_slot,
                         defaults={'slot': letter}, methods=['GET', 'POST', 'DELETE'])