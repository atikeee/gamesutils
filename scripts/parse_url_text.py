import argparse
from contextlib import ExitStack
from dataclasses import dataclass
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit, urlunsplit

from bs4 import BeautifulSoup, Tag
import requests
from soupsieve import SelectorSyntaxError, compile as compile_selector, escape


PROJECT_ROOT = Path(__file__).resolve().parents[1]
MIN_WORDS = 100
ALGORITHMS = {}
IGNORED_TAGS = {'script', 'style', 'noscript', 'svg', 'template', 'head'}
BLOCK_TAGS = {'p', 'div', 'section', 'article', 'main', 'li', 'blockquote', 'pre',
              'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'br'}


@dataclass
class ElementInfo:
    element: Tag
    text: str
    words: int
    selector: str


def register_algorithm(name):
    def register(function):
        if name in ALGORITHMS:
            raise ValueError(f'Algorithm already registered: {name}')
        ALGORITHMS[name] = function
        return function
    return register


def selector_for(element):
    segments = []
    current = element
    while isinstance(current, Tag) and current.name != '[document]':
        if current.get('id'):
            identifier = '#' + escape(current['id'])
            root = current
            while root.parent is not None:
                root = root.parent
            if len(root.select(identifier)) == 1:
                segments.append(identifier)
                break
        segment = current.name
        for class_name in current.get('class', []):
            segment += '.' + escape(class_name)
        siblings = current.parent.find_all(current.name, recursive=False) if current.parent else []
        if len(siblings) > 1:
            position = next(index for index, sibling in enumerate(siblings, 1) if sibling is current)
            segment += f':nth-of-type({position})'
        segments.append(segment)
        current = current.parent
    return ' > '.join(reversed(segments))


def inspect_elements(soup, min_words=MIN_WORDS):
    elements = []
    for element in soup.find_all(True):
        text = re.sub(r'\s+', ' ', element.get_text(' ', strip=True)).strip()
        words = len(text.split())
        if words >= min_words:
            elements.append(ElementInfo(element, text, words, selector_for(element)))
    return elements


@register_algorithm('parse_a_specific_element')
def parse_a_specific_element(soup, selector=None):
    if not selector:
        raise ValueError('This algorithm requires --selector (or --element).')
    try:
        return soup.select(selector)
    except SelectorSyntaxError as error:
        raise ValueError(f'Invalid CSS selector: {error}') from error


def paragraph_text(element):
    fragment = BeautifulSoup(str(element), 'html.parser')
    for block in fragment.find_all(list(BLOCK_TAGS)):
        block.insert_before('\n\n')
        block.insert_after('\n\n')
    lines = [re.sub(r'\s+', ' ', line).strip() for line in fragment.get_text().splitlines()]
    return '\n\n'.join(line for line in lines if line)


def numbered_url(source, page):
    if '{page}' in source:
        return source.replace('{page}', str(page))
    parsed = urlsplit(source)
    component = parsed.query if re.search(r'\d+', parsed.query) else parsed.path
    match = re.search(r'\d+(?!.*\d)', component)
    if not match:
        raise ValueError('URL must contain a number or a {page} placeholder.')
    number = str(page)
    if match.group().startswith('0'):
        number = number.zfill(len(match.group()))
    component = component[:match.start()] + number + component[match.end():]
    if re.search(r'\d+', parsed.query):
        parsed = parsed._replace(query=component)
    else:
        parsed = parsed._replace(path=component)
    return urlunsplit(parsed)


def fetch_html(client, url, timeout, max_bytes):
    with client.get(url, timeout=(10, timeout), stream=True) as response:
        response.raise_for_status()
        content_type = response.headers.get('Content-Type', '').lower()
        if content_type and not any(kind in content_type for kind in ('text/html', 'application/xhtml+xml', 'text/plain')):
            raise ValueError('URL did not return an HTML or text page.')
        chunks, size = [], 0
        for chunk in response.iter_content(65536):
            size += len(chunk)
            if size > max_bytes:
                raise ValueError('Page exceeds the configured response size limit.')
            chunks.append(chunk)
        return b''.join(chunks)


def fetch_rendered_html(page, url, timeout, max_bytes, selector=None):
    from playwright.sync_api import Error as BrowserError

    try:
        response = page.goto(url, wait_until='networkidle', timeout=timeout * 1000)
        if response is None or response.status >= 400:
            raise ValueError('The browser could not load the requested page successfully.')
        if selector:
            page.wait_for_selector(selector, state='attached', timeout=timeout * 1000)
        content = page.content().encode('utf-8')
    except BrowserError as error:
        raise ValueError(f'Browser rendering failed: {error}') from error
    if len(content) > max_bytes:
        raise ValueError('Rendered page exceeds the configured response size limit.')
    return content


def parse_arguments():
    parser = argparse.ArgumentParser(description='Extract a web page or numbered pages into a reader-ready UTF-8 text file.')
    parser.add_argument('url', help='URL to fetch; with --end, use a numbered URL or a template containing {page}.')
    parser.add_argument('--output', type=Path, default=PROJECT_ROOT / 'data' / 'books' / 'web_book.txt')
    parser.add_argument('--algorithm', choices=sorted(ALGORITHMS), default='parse_a_specific_element')
    parser.add_argument('--selector', '--element', dest='selector', help='DOM chain as a CSS selector, e.g. "div.story > p" or "#chapter div.text p".')
    parser.add_argument('--start', type=int, default=1)
    parser.add_argument('--end', type=int, help='Fetch numbered pages through this page (up to 20); omit to fetch only the supplied URL.')
    parser.add_argument('--stop-text', default='Oops!')
    parser.add_argument('--min-words', type=int, default=MIN_WORDS, help='Word threshold for element inspection.')
    parser.add_argument('--preview-chars', type=int, default=200)
    parser.add_argument('--inspect', action=argparse.BooleanOptionalAction, default=False)
    parser.add_argument('--inspect-only', action='store_true', help='Inspect only the supplied URL, without iterating or writing a file.')
    parser.add_argument('--render-js', action='store_true', help='Use Playwright Chromium to parse the DOM after JavaScript runs.')
    parser.add_argument('--timeout', type=float, default=30)
    parser.add_argument('--max-bytes', type=int, default=8 * 1024 * 1024)
    arguments = parser.parse_args()
    parsed = urlsplit(arguments.url)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password:
        parser.error('Use an HTTP or HTTPS URL without embedded credentials.')
    if not 1 <= arguments.start <= 20:
        parser.error('Use 1 <= --start <= 20.')
    if arguments.end is not None and not arguments.start <= arguments.end <= 20:
        parser.error('Use 1 <= --start <= --end <= 20.')
    if min(arguments.min_words, arguments.preview_chars, arguments.max_bytes, arguments.timeout) <= 0:
        parser.error('Thresholds, preview length, size limit, and timeout must be positive.')
    if not arguments.stop_text:
        parser.error('--stop-text cannot be empty.')
    if arguments.algorithm == 'parse_a_specific_element' and not arguments.selector and not arguments.inspect_only:
        parser.error('--algorithm parse_a_specific_element requires --selector (or --element).')
    if arguments.selector:
        try:
            compile_selector(arguments.selector)
        except SelectorSyntaxError as error:
            parser.error(f'Invalid CSS selector: {error}')
    if arguments.output.suffix.lower() != '.txt':
        parser.error('--output must be a text file.')
    if arguments.end is not None and not arguments.inspect_only:
        try:
            numbered_url(arguments.url, arguments.start)
        except ValueError as error:
            parser.error(str(error))
    return arguments


def main():
    arguments = parse_arguments()
    extracted_pages = []
    failed = False
    with ExitStack() as stack:
        client = stack.enter_context(requests.Session())
        client.headers['User-Agent'] = 'ReaderTextParser/1.0'
        browser_page = None
        if arguments.render_js:
            try:
                from playwright.sync_api import Error as BrowserError, sync_playwright
            except ImportError:
                print('JavaScript rendering requires: python -m pip install playwright; '
                      'then python -m playwright install chromium', file=sys.stderr)
                return 1
            try:
                playwright = stack.enter_context(sync_playwright())
                browser = playwright.chromium.launch()
                stack.callback(browser.close)
                browser_page = browser.new_page()
            except BrowserError as error:
                print(f'Could not start Chromium: {error}\nRun python -m playwright install chromium.', file=sys.stderr)
                return 1
        single_url = arguments.inspect_only or arguments.end is None
        pages = (arguments.start,) if single_url else range(arguments.start, arguments.end + 1)
        for page in pages:
            url = arguments.url if single_url else numbered_url(arguments.url, page)
            print(f'\n=== Page {page}: {url} ===', flush=True)
            try:
                if browser_page is not None:
                    source = fetch_rendered_html(browser_page, url, arguments.timeout,
                                                 arguments.max_bytes, arguments.selector)
                else:
                    source = fetch_html(client, url, arguments.timeout, arguments.max_bytes)
                soup = BeautifulSoup(source, 'html.parser')
                for element in list(soup.find_all(list(IGNORED_TAGS))):
                    if element.parent is not None:
                        element.decompose()
                page_text = soup.get_text(' ', strip=True)
                if arguments.stop_text.casefold() in page_text.casefold():
                    print(f'Stopped: page contains {arguments.stop_text!r}.')
                    break
                if arguments.inspect or arguments.inspect_only:
                    for info in inspect_elements(soup, arguments.min_words):
                        attributes = {key: info.element[key] for key in ('id', 'class', 'role') if info.element.has_attr(key)}
                        print(f'[{info.words} words] {info.selector}')
                        print('  Attributes: ' + json.dumps(attributes, ensure_ascii=False))
                        print('  Preview: ' + info.text[:arguments.preview_chars])
                if arguments.inspect_only:
                    continue
                elements = ALGORITHMS[arguments.algorithm](soup, arguments.selector)
                print(f'\nFound {len(elements)} matching elements.', flush=True)
                if not elements:
                    raise ValueError(f'No elements matched selector: {arguments.selector}')
                texts = []
                for index, element in enumerate(elements, 1):
                    text = paragraph_text(element)
                    print(f'\nMatch {index}: {selector_for(element)}\n\n{text}', flush=True)
                    if text:
                        texts.append(text)
                if not texts:
                    raise ValueError('The matched elements contain no readable text.')
                extracted_pages.append('\n\n'.join(texts))
            except (requests.RequestException, ValueError) as error:
                print(f'Stopped at page {page}: {error}', file=sys.stderr)
                failed = True
                break
    if extracted_pages:
        arguments.output.parent.mkdir(parents=True, exist_ok=True)
        arguments.output.write_text('\n\n'.join(extracted_pages) + '\n', encoding='utf-8')
        print(f'\nSaved {len(extracted_pages)} pages to {arguments.output}')
    elif not arguments.inspect_only:
        print('No text was saved; any existing output file was left unchanged.', file=sys.stderr)
        failed = True
    return int(failed)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except OSError as error:
        print(f'Could not write output: {error}', file=sys.stderr)
        raise SystemExit(1)