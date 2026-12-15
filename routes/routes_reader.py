import hashlib
import hmac
import os
from pathlib import Path
import secrets
import sqlite3
import time
from urllib.parse import unquote, urlsplit

import click
from flask import Blueprint, abort, current_app, g, jsonify, redirect, render_template, request, send_file, session, url_for
from werkzeug.utils import secure_filename

from dashboard import dashboard_tile
from .reader_parser import SUPPORTED_EXTENSIONS, extract_blocks, paginate
from .routes_passphrase import database


reader_bp = Blueprint('reader', __name__)
PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_UPLOAD_DIRECTORY = Path('/Media/books')
LEGACY_UPLOAD_DIRECTORY = PROJECT_ROOT / 'instance' / 'reader_uploads'
PROTECTED_CATEGORIES = {'p', 'private', 'restricted'}


def initialize_database(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with database(path) as connection:
        connection.executescript('''
            CREATE TABLE IF NOT EXISTS books (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                file_path TEXT UNIQUE NOT NULL,
                category TEXT NOT NULL,
                subcategory TEXT,
                marker INTEGER DEFAULT 1,
                tag TEXT,
                is_protected BOOLEAN DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS reader_cache (
                book_id INTEGER PRIMARY KEY,
                signature TEXT NOT NULL,
                page_count INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS reader_pages (
                book_id INTEGER NOT NULL,
                page INTEGER NOT NULL,
                content TEXT NOT NULL,
                PRIMARY KEY (book_id, page)
            );
            CREATE TABLE IF NOT EXISTS reader_unlock_attempts (
                bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, started INTEGER NOT NULL
            );
        ''')
        connection.execute("UPDATE books SET category='book' WHERE lower(trim(category)) IN ('book', 'books')")
        connection.execute("UPDATE books SET category='p', is_protected=1 WHERE lower(trim(category))='p'")


def normalize_category(value):
    value = value.strip()
    if value.lower() in {'book', 'books'}:
        return 'book'
    return 'p' if value.lower() == 'p' else value


def server_book_roots():
    configured = current_app.config.get('READER_SERVER_BOOK_DIRS', [])
    if isinstance(configured, (str, os.PathLike)):
        configured = str(configured).split(os.pathsep)
    roots = set()
    for entry in configured:
        if str(entry).strip():
            roots.add(Path(entry).expanduser().resolve())
    return roots


def get_db():
    if 'reader_db' not in g:
        g.reader_db = sqlite3.connect(current_app.config['READER_DATABASE'], timeout=30)
        g.reader_db.row_factory = sqlite3.Row
    return g.reader_db


def canonical_source(source):
    parsed = urlsplit(source)
    if parsed.scheme and not Path(source).is_absolute():
        if parsed.scheme != 'https' or parsed.username or parsed.password or parsed.port not in (None, 443):
            raise ValueError('Use a local file or an HTTPS GitHub source.')
        if parsed.hostname == 'github.com':
            parts = parsed.path.strip('/').split('/')
            if len(parts) < 5 or parts[2] != 'blob':
                raise ValueError('Use a GitHub file URL, not a repository URL.')
            source = 'https://raw.githubusercontent.com/' + '/'.join(parts[:2] + parts[3:])
        elif parsed.hostname == 'raw.githubusercontent.com':
            source = 'https://raw.githubusercontent.com' + parsed.path
        else:
            raise ValueError('Only GitHub HTTPS sources are supported.')
        filename = unquote(urlsplit(source).path.rsplit('/', 1)[-1])
    else:
        path = Path(source).expanduser()
        if not path.is_absolute():
            path = PROJECT_ROOT / path
        path = path.resolve(strict=True)
        if not path.is_file():
            raise ValueError('Source must be a file.')
        source, filename = str(path), path.name
    if Path(filename).suffix.lower() not in SUPPORTED_EXTENSIONS:
        raise ValueError('Unsupported book format.')
    return source, Path(filename).stem


def register_book(connection, source, category, subcategory='', tag='', protected=False):
    source, title = canonical_source(source)
    category = normalize_category(category)
    if not category:
        raise ValueError('A category is required.')
    connection.execute('''
        INSERT INTO books (title, file_path, category, subcategory, tag, is_protected)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET title=excluded.title, category=excluded.category,
            subcategory=excluded.subcategory, tag=excluded.tag, is_protected=excluded.is_protected
    ''', (title, source, category, subcategory.strip(), tag.strip(),
          int(protected or category.lower() in PROTECTED_CATEGORIES)))


def is_unlocked(book_id=None):
    expires = session.get('reader_p_unlocked_until', 0)
    if not isinstance(expires, (int, float)) or expires <= time.time():
        session.pop('reader_p_unlocked_until', None)
        return False
    from .routes_mm import _x_access_valid

    return _x_access_valid()


def protected(book):
    return bool(book['is_protected'] or book['category'].strip().lower() in PROTECTED_CATEGORIES)


def get_book(book_id):
    book = get_db().execute('SELECT * FROM books WHERE id=?', (book_id,)).fetchone()
    if book is None:
        abort(404)
    return book


def csrf_token():
    if 'reader_csrf' not in session:
        session['reader_csrf'] = secrets.token_urlsafe(32)
    return session['reader_csrf']


@reader_bp.before_request
def protect_writes():
    if request.method == 'POST':
        submitted = request.headers.get('X-CSRF-Token', '')
        expected = session.get('reader_csrf', '')
        if not expected or not hmac.compare_digest(expected.encode(), submitted.encode()):
            return jsonify(error='This page expired. Reload and try again.'), 400


@reader_bp.after_request
def security_headers(response):
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'no-referrer'
    response.headers['X-Frame-Options'] = 'SAMEORIGIN'
    return response


def local_source(book):
    source = book['file_path']
    if not urlsplit(source).scheme or Path(source).is_absolute():
        return Path(source)
    import requests

    source, title = canonical_source(source)
    folder = Path(current_app.config['READER_SOURCE_CACHE'])
    folder.mkdir(parents=True, exist_ok=True)
    extension = Path(urlsplit(source).path).suffix.lower()
    path = folder / (hashlib.sha256(source.encode()).hexdigest() + extension)
    if path.exists() and time.time() - path.stat().st_mtime < 300:
        return path
    temporary = path.with_name(path.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        with requests.get(source, stream=True, timeout=(10, 30), allow_redirects=False) as response:
            response.raise_for_status()
            if response.status_code != 200:
                raise ValueError('Could not fetch book.')
            size = 0
            with temporary.open('wb') as output:
                for chunk in response.iter_content(65536):
                    size += len(chunk)
                    if size > current_app.config['READER_MAX_SOURCE_BYTES']:
                        raise ValueError('Book exceeds the configured size limit.')
                    output.write(chunk)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return path


def ensure_pages(book):
    path = local_source(book)
    stat = path.stat()
    if stat.st_size > current_app.config['READER_MAX_SOURCE_BYTES']:
        raise ValueError('Book exceeds the configured size limit.')
    threshold = int(current_app.config['READER_WORDS_PER_PAGE'])
    signature = f'v1:{book["file_path"]}:{stat.st_mtime_ns}:{stat.st_size}:{threshold}'
    connection = get_db()
    cached = connection.execute('SELECT * FROM reader_cache WHERE book_id=?', (book['id'],)).fetchone()
    if cached and cached['signature'] == signature:
        return cached['page_count']
    pages = paginate(extract_blocks(path), threshold)
    with connection:
        connection.execute('DELETE FROM reader_pages WHERE book_id=?', (book['id'],))
        connection.executemany('INSERT INTO reader_pages VALUES (?, ?, ?)',
                               ((book['id'], number, content) for number, content in enumerate(pages, 1)))
        connection.execute('INSERT OR REPLACE INTO reader_cache VALUES (?, ?, ?)',
                           (book['id'], signature, len(pages)))
    return len(pages)


@reader_bp.get('/library')
@dashboard_tile(section='media', title='Library', description='Browse books and resume reading.', icon='book', order=30)
def library():
    unlocked = is_unlocked()
    conditions, values = [], []
    if not unlocked:
        conditions.append("is_protected=0 AND lower(trim(category)) NOT IN ('p', 'private', 'restricted')")
    visibility = ' WHERE ' + ' AND '.join(conditions) if conditions else ''
    connection = get_db()
    metadata = connection.execute('SELECT category, subcategory, tag FROM books' + visibility).fetchall()
    filters = {key: request.args.get(key, '').strip() for key in ('category', 'subcategory', 'tag')}
    requested_category = normalize_category(filters['category'])
    needs_unlock = not unlocked and (
        requested_category.lower() in PROTECTED_CATEGORIES or request.args.get('unlock') == '1'
    )
    filters['category'] = 'book' if not unlocked and requested_category.lower() in PROTECTED_CATEGORIES else (requested_category or 'book')
    for key in ('category', 'subcategory'):
        if filters[key]:
            conditions.append(f'{key}=?')
            values.append(filters[key])
    if filters['tag']:
        conditions.append("(instr(lower(title), lower(?)) > 0 OR instr(lower(coalesce(tag, '')), lower(?)) > 0)")
        values.extend([filters['tag'], filters['tag']])
    where = ' WHERE ' + ' AND '.join(conditions) if conditions else ''
    total = connection.execute('SELECT count(*) FROM books' + where, values).fetchone()[0]
    page_count = max(1, (total + 11) // 12)
    page = min(max(1, request.args.get('page', 1, type=int)), page_count)
    books = connection.execute('SELECT id, title, category, subcategory, marker, tag FROM books' + where
                               + ' ORDER BY title COLLATE NOCASE, id LIMIT 12 OFFSET ?',
                               values + [(page - 1) * 12]).fetchall()
    categories = ['book'] + (['p'] if unlocked else []) + sorted(
        {row['category'] for row in metadata} - {'book', 'p'}
    )
    subcategories = sorted({row['subcategory'] for row in metadata if row['subcategory']
                            and (not filters['category'] or row['category'] == filters['category'])})
    tags = sorted({tag.strip() for row in metadata for tag in (row['tag'] or '').split(',') if tag.strip()})
    return render_template('reader/library.html', books=books, filters=filters, categories=categories,
                           subcategories=subcategories, tags=tags, unlocked=unlocked, page=page,
                           page_count=page_count, total=total, csrf_token=csrf_token(), error=None,
                           needs_unlock=needs_unlock)


@reader_bp.post('/library/books')
def add_book():
    limit = current_app.config['READER_MAX_SOURCE_BYTES']
    request.max_content_length = limit + 1024 * 1024
    mode = request.form.get('mode', 'server')
    if mode not in {'server', 'upload'}:
        return jsonify(error='Choose server file or upload mode.'), 400
    category = normalize_category(request.form.get('category', ''))
    subcategory = request.form.get('subcategory', '').strip()
    tag = request.form.get('tag', '').strip()
    is_protected = request.form.get('protected') == '1' or category.lower() in PROTECTED_CATEGORIES
    if not category or len(category) > 100 or len(subcategory) > 100 or len(tag) > 500:
        return jsonify(error='Enter a category and keep the book details within their limits.'), 400
    if is_protected and not is_unlocked():
        return jsonify(error='Unlock the protected collection before adding a protected book.'), 403
    if mode == 'server':
        paths = request.form.get('server_path', '')
        entries = [(number, line.strip()) for number, line in enumerate(paths.splitlines(), 1) if line.strip()]
        if not entries:
            return jsonify(error='Enter server file paths, one per line.'), 400
        if len(paths) > 65536 or len(entries) > 100:
            return jsonify(error='Add at most 100 server files at a time.'), 400
        sources = []
        try:
            roots = server_book_roots()
        except (OSError, ValueError):
            return jsonify(error='The server book directory is unavailable. Nothing was added.'), 400
        if not roots:
            return jsonify(error='No server book directories are configured. Nothing was added.'), 400
        for number, entry in entries:
            try:
                path = Path(entry).expanduser()
                if not path.is_absolute():
                    path = roots[0] / path
                path = path.resolve(strict=True)
                if not any(path.is_relative_to(root) for root in roots):
                    return jsonify(error=f'Line {number}: choose a file inside one of the configured server book directories. Nothing was added.'), 400
                source, title = canonical_source(str(path))
                if len(title) > 200:
                    return jsonify(error=f'Line {number}: the book title is too long. Nothing was added.'), 400
                if not 0 < path.stat().st_size <= limit:
                    return jsonify(error=f'Line {number}: the server book is empty or exceeds the size limit. Nothing was added.'), 400
            except (OSError, ValueError):
                return jsonify(error=f'Line {number}: server book not found or unsupported. Nothing was added.'), 400
            if source not in sources:
                sources.append(source)
        connection = get_db()
        for source in sources:
            existing = connection.execute('SELECT * FROM books WHERE file_path=?', (source,)).fetchone()
            if existing and protected(existing) and not is_unlocked():
                return jsonify(error='Unlock the protected collection before updating these books. Nothing was added.'), 403
        book_ids = []
        try:
            with connection:
                for source in sources:
                    register_book(connection, source, category, subcategory, tag, is_protected)
                    book_ids.append(connection.execute('SELECT id FROM books WHERE file_path=?', (source,)).fetchone()['id'])
        except (sqlite3.Error, OSError, ValueError):
            current_app.logger.exception('Reader server books could not be registered')
            return jsonify(error='The books could not be added. Nothing was added. Please try again.'), 500
        return jsonify(id=book_ids[0], ids=book_ids, count=len(book_ids),
                       library_url=url_for('reader.library', category=category)), 201
    upload = request.files.get('file')
    if upload is None or not upload.filename:
        return jsonify(error='Choose a book to upload.'), 400
    filename = upload.filename.replace('\\', '/').rsplit('/', 1)[-1]
    extension = Path(filename).suffix.lower()
    title = Path(filename).stem.strip()
    if extension not in {'.epub', '.txt', '.pdf'} or not title:
        return jsonify(error='Choose an EPUB, TXT, or PDF book.'), 400
    if len(title) > 200:
        return jsonify(error='The book title is too long.'), 400
    category_directory = secure_filename(category)[:80] or 'books'
    subcategory_directory = secure_filename(subcategory)[:80] or 'uncategorized'
    folder = Path(current_app.config['READER_UPLOAD_DIR']) / category_directory / subcategory_directory
    stored_name = f'{secure_filename(title)[:120] or "book"}-{secrets.token_hex(8)}{extension}'
    path = folder / stored_name
    saved = False
    try:
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        size = 0
        with path.open('xb') as output:
            while chunk := upload.stream.read(65536):
                size += len(chunk)
                if size > limit:
                    return jsonify(error='Book exceeds the upload size limit.'), 413
                output.write(chunk)
        if not size:
            return jsonify(error='The selected book is empty.'), 400
        connection = get_db()
        with connection:
            register_book(connection, str(path.resolve()), category, subcategory, tag, is_protected)
            connection.execute('UPDATE books SET title=? WHERE file_path=?', (title, str(path.resolve())))
            book_id = connection.execute('SELECT id FROM books WHERE file_path=?', (str(path.resolve()),)).fetchone()['id']
        saved = True
        return jsonify(id=book_id, library_url=url_for('reader.library', category=category)), 201
    except (OSError, sqlite3.Error, ValueError):
        current_app.logger.exception('Reader upload could not be saved')
        return jsonify(error='The book could not be saved. Please try again.'), 500
    finally:
        if not saved and path.exists():
            path.unlink(missing_ok=True)


@reader_bp.errorhandler(413)
def upload_too_large(error):
    return jsonify(error='Book exceeds the upload size limit.'), 413


@reader_bp.get('/reader/<int:book_id>')
def reader(book_id):
    book = get_book(book_id)
    if protected(book) and not is_unlocked(book_id):
        return redirect(url_for('reader.library', category='p', unlock=1))
    try:
        page_count = ensure_pages(book)
    except Exception:
        current_app.logger.exception('Reader extraction failed for book %s', book_id)
        return render_template('reader/reader.html', book=None, error='This book could not be opened.',
                               original_book=book, csrf_token=csrf_token()), 422
    marker = min(max(1, book['marker'] or 1), page_count)
    page = min(max(1, request.args.get('page', marker, type=int)), page_count)
    content = get_db().execute('SELECT content FROM reader_pages WHERE book_id=? AND page=?',
                               (book_id, page)).fetchone()['content']
    return render_template('reader/reader.html', book=book, content=content, page=page,
                           page_count=page_count, marker=marker, csrf_token=csrf_token(), error=None,
                           protected_unlocked=is_unlocked())


@reader_bp.get('/reader/<int:book_id>/raw')
def raw_book(book_id):
    book = get_book(book_id)
    if protected(book) and not is_unlocked(book_id):
        return redirect(url_for('reader.library', category='p', unlock=1))
    extension = Path(urlsplit(book['file_path']).path).suffix.lower()
    if extension not in {'.pdf', '.txt', '.md'}:
        abort(415, description='This original format cannot be displayed in the browser. No download was started.')
    try:
        path = local_source(book).resolve(strict=True)
        size = path.stat().st_size
    except FileNotFoundError:
        abort(404, description='The original book is no longer available.')
    except Exception:
        current_app.logger.exception('Reader original source failed for book %s', book_id)
        abort(502, description='The original book could not be opened.')
    extension = path.suffix.lower()
    if extension not in SUPPORTED_EXTENSIONS:
        abort(415)
    if size > current_app.config['READER_MAX_SOURCE_BYTES']:
        abort(413)
    mimetype = {'.pdf': 'application/pdf',
                '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8'}[extension]
    return send_file(path, mimetype=mimetype, as_attachment=False,
                     download_name=book['title'] + extension, conditional=True)


@reader_bp.post('/api/books/<int:book_id>/marker')
def save_marker(book_id):
    book = get_book(book_id)
    if protected(book) and not is_unlocked(book_id):
        return jsonify(error='Unlock the protected category first.'), 403
    payload = request.get_json(silent=True)
    marker = payload.get('marker') if isinstance(payload, dict) else None
    if type(marker) is not int or marker < 1:
        return jsonify(error='Marker must be a positive page number.'), 400
    try:
        page_count = ensure_pages(book)
    except Exception:
        current_app.logger.exception('Reader marker failed for book %s', book_id)
        return jsonify(error='This book could not be opened.'), 422
    if marker > page_count:
        return jsonify(error='Page is outside this book.'), 400
    connection = get_db()
    with connection:
        connection.execute('UPDATE books SET marker=? WHERE id=?', (marker, book_id))
    return jsonify(marker=marker)


@reader_bp.post('/api/books/<int:book_id>/metadata')
def update_book_metadata(book_id):
    book = get_book(book_id)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(error='Invalid book details.'), 400
    tag = payload.get('tag')
    requested_protection = payload.get('is_protected')
    if not isinstance(tag, str) or len(tag) > 500 or type(requested_protection) is not bool:
        return jsonify(error='Tags must be at most 500 characters and protection must be selected.'), 400
    category_protected = book['category'].strip().lower() == 'p'
    new_protection = category_protected or requested_protection
    if (protected(book) or new_protection) and not is_unlocked(book_id):
        return jsonify(error='Unlock protected books before changing their details or protection.'), 403
    connection = get_db()
    with connection:
        connection.execute('UPDATE books SET tag=?, is_protected=? WHERE id=?',
                           (tag.strip(), int(new_protection), book_id))
    return jsonify(tag=tag.strip(), is_protected=bool(new_protection))


@reader_bp.post('/api/unlock-category')
def unlock_category():
    from .routes_mm import _unlock_x

    payload = request.get_json(silent=True)
    password = payload.get('password') if isinstance(payload, dict) else None
    connection = get_db()
    now = int(time.time())
    bucket = hashlib.sha256((request.remote_addr or 'unknown').encode()).hexdigest()
    with connection:
        connection.execute('BEGIN IMMEDIATE')
        connection.execute('DELETE FROM reader_unlock_attempts WHERE started<?', (now - 900,))
        attempt = connection.execute('SELECT count FROM reader_unlock_attempts WHERE bucket=?', (bucket,)).fetchone()
        if attempt and attempt['count'] >= 10:
            return jsonify(error='Too many attempts. Try again in 15 minutes.'), 429, {'Retry-After': '900'}
        if not isinstance(password, str) or len(password) > 256:
            error = 'Incorrect PIN.'
        else:
            token, error = _unlock_x(password)
        if error:
            connection.execute('INSERT INTO reader_unlock_attempts VALUES (?, 1, ?) '
                               'ON CONFLICT(bucket) DO UPDATE SET count=count+1', (bucket, now))
            return jsonify(error=error), 401
        connection.execute('DELETE FROM reader_unlock_attempts WHERE bucket=?', (bucket,))
    expires = now + 4 * 60 * 60
    session['reader_p_unlocked_until'] = expires
    return jsonify(unlocked=True, expires_at=expires)


@reader_bp.post('/api/lock-category')
def lock_category():
    session.pop('reader_p_unlocked_until', None)
    return jsonify(locked=True)


@reader_bp.cli.command('sync')
@click.argument('source')
@click.option('--category', default='book', show_default=True)
@click.option('--subcategory', default='')
@click.option('--tag', default='')
@click.option('--protected', 'is_protected', is_flag=True)
def sync_books(source, category, subcategory, tag, is_protected):
    """Register a local file, recursive directory, or GitHub file URL."""
    path = Path(source).expanduser()
    if not path.is_absolute():
        path = PROJECT_ROOT / path
    sources = sorted(str(entry) for entry in path.rglob('*')
                     if entry.is_file() and entry.suffix.lower() in SUPPORTED_EXTENSIONS) if path.is_dir() else [source]
    try:
        with get_db() as connection:
            for entry in sources:
                register_book(connection, entry, category, subcategory, tag, is_protected)
    except (ValueError, OSError) as error:
        raise click.ClickException(str(error)) from error
    click.echo(f'Registered {len(sources)} books. Existing markers preserved.')


def configure_reader(app):
    app.config.setdefault('READER_DATABASE', os.environ.get('READER_DATABASE', str(PROJECT_ROOT / 'data' / 'reader.db')))
    app.config.setdefault('READER_SOURCE_CACHE', str(PROJECT_ROOT / 'instance' / 'reader_sources'))
    app.config.setdefault('READER_UPLOAD_DIR', os.environ.get('READER_UPLOAD_DIR', str(DEFAULT_UPLOAD_DIRECTORY)))
    if 'READER_SERVER_BOOK_DIRS' not in app.config:
        configured_roots = os.environ.get('READER_SERVER_BOOK_DIRS')
        legacy_root = app.config.get('READER_SERVER_BOOK_DIR') or os.environ.get('READER_SERVER_BOOK_DIR')
        if configured_roots:
            roots = configured_roots.split(os.pathsep)
        else:
            roots = [app.config['READER_UPLOAD_DIR'], str(LEGACY_UPLOAD_DIRECTORY)]
            if legacy_root:
                roots.append(legacy_root)
        app.config['READER_SERVER_BOOK_DIRS'] = roots
    app.config.setdefault('READER_WORDS_PER_PAGE', int(os.environ.get('READER_WORDS_PER_PAGE', '450')))
    app.config.setdefault('READER_MAX_SOURCE_BYTES', 64 * 1024 * 1024)
    initialize_database(app.config['READER_DATABASE'])
    app.register_blueprint(reader_bp)

    @app.teardown_appcontext
    def close_reader_db(error=None):
        connection = g.pop('reader_db', None)
        if connection is not None:
            connection.close()