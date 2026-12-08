import html
import re
from pathlib import Path


SUPPORTED_EXTENSIONS = {'.pdf', '.epub', '.md', '.txt'}
SEMANTIC_TAGS = {'p', 'h1', 'h2', 'h3', 'blockquote'}


def clean_text(text):
    text = re.sub(r'(\w)-\s*\n\s*(\w)', r'\1\2', text)
    return re.sub(r'\s+', ' ', text).strip()


def paragraph(text, tag='p'):
    text = clean_text(text)
    return f'<{tag}>{html.escape(text)}</{tag}>' if text else ''


def semantic_blocks(source):
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(source, 'html.parser')
    for element in soup(['script', 'style', 'img', 'svg', 'iframe', 'object', 'noscript']):
        element.decompose()
    blocks = []
    for element in soup.find_all(list(SEMANTIC_TAGS) + ['li', 'pre', 'td']):
        if element.find_parent(list(SEMANTIC_TAGS) + ['li', 'pre', 'td']):
            continue
        tag = element.name if element.name in SEMANTIC_TAGS else 'p'
        block = paragraph(element.get_text(' ', strip=True), tag)
        if block:
            blocks.append(block)
    if not blocks:
        block = paragraph(soup.get_text(' ', strip=True))
        if block:
            blocks.append(block)
    return blocks


def extract_blocks(file_path):
    path = Path(file_path)
    extension = path.suffix.lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise ValueError('Unsupported book format.')
    if extension == '.pdf':
        import fitz

        blocks = []
        with fitz.open(path) as document:
            for page in document:
                for block in page.get_text('blocks', sort=True):
                    if len(block) > 6 and block[6] != 0:
                        continue
                    content = paragraph(block[4])
                    if content:
                        blocks.append(content)
        return blocks
    if extension == '.epub':
        from ebooklib import ITEM_DOCUMENT, epub

        book = epub.read_epub(str(path))
        blocks = []
        visited = set()
        for identifier, linear in book.spine:
            item = book.get_item_with_id(identifier)
            if item and item.get_type() == ITEM_DOCUMENT and linear != 'no':
                blocks.extend(semantic_blocks(item.get_content()))
                visited.add(identifier)
        for item in book.get_items_of_type(ITEM_DOCUMENT):
            if item.get_id() not in visited and item.get_id() != 'nav':
                blocks.extend(semantic_blocks(item.get_content()))
        return blocks
    text = path.read_text(encoding='utf-8-sig').replace('\r\n', '\n')
    if extension == '.md':
        import markdown

        return semantic_blocks(markdown.markdown(text, extensions=['extra']))
    return [block for part in re.split(r'\n\s*\n', text) if (block := paragraph(part))]


def paginate(blocks, words_per_page=450):
    if words_per_page < 1:
        raise ValueError('Words per page must be positive.')
    pages, current = [], []
    word_count = 0
    for block in blocks:
        count = len(html.unescape(re.sub(r'<[^>]+>', '', block)).split())
        if current and word_count + count > words_per_page:
            pages.append('\n'.join(current))
            current, word_count = [], 0
        current.append(block)
        word_count += count
    if current:
        pages.append('\n'.join(current))
    return pages or ['<p>No readable text found. Scanned books require OCR.</p>']