import argparse
from urllib.parse import urljoin, urlparse
import os
import re
import sys
import time
from bs4 import BeautifulSoup, Comment
import requests

# Ensure stdout handles Bangla (UTF-8) characters properly on Windows
if hasattr(sys.stdout, "reconfigure"):
  sys.stdout.reconfigure(encoding="utf-8")

# ==========================================
# THRESHOLD CONFIGURATION
# ==========================================
DEFAULT_MIN_CHARS = 50
DEFAULT_MIN_WORDS = 5
MAX_LINK_DENSITY = 0.50

# Tags to prune completely during text extraction
TAGS_TO_REMOVE = [
    "header",
    "footer",
    "nav",
    "aside",
    "script",
    "style",
    "noscript",
    "iframe",
    "form",
    "button",
    "input",
    "select",
    "textarea",
    "svg",
    "canvas",
    "dialog",
]

# Patterns for non-content noise (widgets, ads, comment sections)
NOISE_PATTERN = re.compile(
    r"(comment-respond|comments-area|disqus|fb-comment|sidebar|widget|"
    r"site-footer|site-header|main-navigation|top-nav|pagination|"
    r"pager|share-buttons|social-share|related-posts|ad-slot|banner|popup|cookie)",
    re.IGNORECASE,
)

# Attributes that signify real content — NEVER delete these
CONTENT_WHITELIST = re.compile(
    r"(entry-content|post-content|article-content|chapter-content|story-content)",
    re.IGNORECASE,
)


def clean_dom(soup: BeautifulSoup) -> BeautifulSoup:
  """Safely removes comments, scripts, widgets, and noise without nuking layout wrappers."""
  # 1. Remove HTML comments
  for comment in soup.find_all(string=lambda text: isinstance(text, Comment)):
    comment.extract()

  # 2. Remove non-content tags
  for tag in soup.find_all(TAGS_TO_REMOVE):
    tag.decompose()

  # 3. Targeted noise removal (safe against body/html/content tags)
  for el in list(soup.find_all(True)):
    if el.decomposed or el.name in ["html", "body", "main", "article"]:
      continue

    attrs = []
    if el.get("id"):
      attrs.append(str(el.get("id")))
    if el.get("class"):
      attrs.extend(el.get("class"))

    combined_attr = " ".join(attrs)

    # Protect whitelisted article wrappers
    if CONTENT_WHITELIST.search(combined_attr):
      continue

    if NOISE_PATTERN.search(combined_attr):
      el.decompose()

  # 4. Remove empty spacer divs
  changed = True
  while changed:
    changed = False
    for div in soup.find_all("div"):
      if not div.get_text(strip=True):
        div.decompose()
        changed = True

  return soup


def get_link_density(element) -> float:
  total_text = element.get_text(strip=True)
  if not total_text:
    return 1.0
  link_text = "".join(a.get_text(strip=True) for a in element.find_all("a"))
  return len(link_text) / len(total_text)


def process_container_text(container) -> str:
  """Extracts plain text from container, converting <p> and <br> elements to distinct double newlines."""
  # 1. Map every <p> tag to double newlines
  for p in container.find_all("p"):
    p.append("\n\n")

  # 2. Map every <br> tag to double newlines
  for br in container.find_all("br"):
    br.replace_with("\n\n")

  # 3. Extract text using double newlines to keep raw block structures apart
  raw_text = container.get_text(separator="\n\n", strip=True)

  # 4. Format clean-up:
  # - Collapse tab/space clusters into a single space
  # - Strip trailing whitespaces on individual lines
  lines = []
  for line in raw_text.splitlines():
    cleaned_line = re.sub(r"[ \t]+", " ", line).strip()
    if cleaned_line:
      lines.append(cleaned_line)

  # 5. Rejoin all lines strictly with exactly two newlines for readability
  clean_text = "\n\n".join(lines)

  return clean_text.strip()


def extract_content(
    url: str, min_chars: int, min_words: int, verbose: bool = False
) -> str:
  headers = {
      "User-Agent": (
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
          "AppleWebKit/537.36 (KHTML, like Gecko) "
          "Chrome/124.0.0.0 Safari/537.36"
      ),
      "Accept": (
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      ),
      "Accept-Language": "bn,en-US;q=0.9,en;q=0.8",
  }

  try:
    response = requests.get(url, headers=headers, timeout=15)
    response.raise_for_status()
  except requests.exceptions.RequestException as e:
    print(f"[ERROR] Failed to fetch URL '{url}': {e}", file=sys.stderr)
    return ""

  # Fix UTF-8 for Bangla
  if response.encoding is None or response.encoding.lower() == "iso-8859-1":
    response.encoding = response.apparent_encoding or "utf-8"

  soup = BeautifulSoup(response.text, "lxml")

  # Clean DOM safely
  clean_dom(soup)

  # Check if site has an explicit entry-content container
  primary_content = soup.find(class_=CONTENT_WHITELIST)

  # Scope search to primary_content if available, otherwise search the whole body
  search_root = primary_content if primary_content else (soup.body or soup)

  # Find all divs within scope
  all_divs = search_root.find_all("div")

  # Find lowest-level (innermost) divs
  leaf_divs = [div for div in all_divs if div.find("div") is None]

  # Fallback: if search_root itself has no child divs, treat it as the leaf
  if not leaf_divs and search_root:
    leaf_divs = [search_root]

  if verbose:
    print(f"[DEBUG] Processing URL: {url}", file=sys.stderr)
    print(
        f"[DEBUG] Found primary container: {bool(primary_content)}",
        file=sys.stderr,
    )
    print(
        f"[DEBUG] Total divs in scope: {len(all_divs)} | Innermost (leaf) divs:"
        f" {len(leaf_divs)}",
        file=sys.stderr,
    )

  extracted_blocks = []
  seen_texts = set()

  for div in leaf_divs:
    if get_link_density(div) > MAX_LINK_DENSITY:
      continue

    clean_text = process_container_text(div)

    if not clean_text or clean_text in seen_texts:
      continue

    word_count = len(clean_text.split())

    if len(clean_text) >= min_chars and word_count >= min_words:
      extracted_blocks.append(clean_text)
      seen_texts.add(clean_text)

  if not extracted_blocks:
    return ""

  return "\n\n" + ("\n" + "=" * 40 + "\n").join(extracted_blocks)


def extract_links_from_page(url: str, output_file: str) -> None:
  """Independent routine to extract all unique internal content/chapter links from an index page."""
  headers = {
      "User-Agent": (
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
          "AppleWebKit/537.36 (KHTML, like Gecko) "
          "Chrome/124.0.0.0 Safari/537.36"
      )
  }

  print(f"[INFO] Fetching index page to parse links: {url}", file=sys.stderr)
  try:
    response = requests.get(url, headers=headers, timeout=15)
    response.raise_for_status()
  except Exception as e:
    print(f"[ERROR] Failed to fetch index page: {e}", file=sys.stderr)
    sys.exit(1)

  soup = BeautifulSoup(response.text, "lxml")
  parsed_origin = urlparse(url)
  base_domain = parsed_origin.netloc

  found_links = []
  seen_links = set()

  # Find all anchor tags
  for anchor in soup.find_all("a", href=True):
    href = anchor["href"].split("#")[0].strip()  # Strip anchor hashes
    if not href:
      continue

    # Resolve relative paths (e.g. /lessons/chapter-1 -> https://domain.com/lessons/chapter-1)
    full_url = urljoin(url, href)
    parsed_full = urlparse(full_url)

    # Filtering Criteria:
    # 1. Must belong to the same base domain
    # 2. Must not be a root homepage or administrative link
    # 3. Must not point directly to asset/media files
    if parsed_full.netloc == base_domain:
      if parsed_full.path in ["", "/", "/index.php"]:
        continue
      if re.search(
          r"\.(jpg|jpeg|png|gif|pdf|zip|epub|mp3|css|js)$",
          parsed_full.path,
          re.IGNORECASE,
      ):
        continue
      if re.search(
          r"/(wp-admin|wp-login|cart|checkout|my-account|feed)",
          parsed_full.path,
          re.IGNORECASE,
      ):
        continue

      if full_url not in seen_links:
        seen_links.add(full_url)
        found_links.append(full_url)

  if not found_links:
    print(
        "[WARNING] No valid internal links were found on the page.",
        file=sys.stderr,
    )
    return

  # Write links to the designated text file
  try:
    with open(output_file, "w", encoding="utf-8") as f:
      for link in found_links:
        f.write(f"{link}\n")
    print(
        f"[SUCCESS] Extracted {len(found_links)} unique links and saved to: {output_file}",
        file=sys.stderr,
    )
    print(
        "[TIP] You can now feed this file directly back into this script to parse all chapters!",
        file=sys.stderr,
    )
  except Exception as e:
    print(f"[ERROR] Failed to write links to file: {e}", file=sys.stderr)


def load_urls(input_source: str) -> list:
  """Checks if the input source is a local text file or a single URL."""
  if os.path.exists(input_source):
    urls = []
    try:
      with open(input_source, "r", encoding="utf-8") as f:
        for line in f:
          line = line.strip()
          # Skip empty lines and comment lines
          if line and not line.startswith("#"):
            urls.append(line)
      return urls
    except Exception as e:
      print(f"[ERROR] Could not read URL file: {e}", file=sys.stderr)
      sys.exit(1)
  else:
    return [input_source]


if __name__ == "__main__":
  parser = argparse.ArgumentParser(
      description="Extract beautifully spaced Bangla/English text from a single URL, list of URLs, or crawl links from index pages."
  )
  parser.add_argument(
      "input",
      help="Webpage URL OR path to a local text file containing a list of URLs (one per line).",
  )
  parser.add_argument(
      "-o",
      "--output",
      type=str,
      help="Path to output text file. Extracted text (or link lists) will be saved/appended here.",
  )
  parser.add_argument(
      "--parse-links",
      action="store_true",
      help="Independent mode: Extract all unique internal content/chapter links from the target webpage index, saving them to --output.",
  )
  parser.add_argument(
      "--min-chars",
      type=int,
      default=DEFAULT_MIN_CHARS,
      help="Minimum characters required per text block",
  )
  parser.add_argument(
      "--min-words",
      type=int,
      default=DEFAULT_MIN_WORDS,
      help="Minimum word count required per text block",
  )
  parser.add_argument(
      "-v", "--verbose", action="store_true", help="Verbose debug output"
  )

  args = parser.parse_args()

  # ==========================================
  # MODE 1: PARSE LINKS MODE (Crawl Index)
  # ==========================================
  if args.parse_links:
    if not args.output:
      print(
          "[ERROR] --parse-links mode requires specifying an output file via -o / --output.",
          file=sys.stderr,
      )
      sys.exit(1)
    extract_links_from_page(args.input, args.output)
    sys.exit(0)

  # ==========================================
  # MODE 2: TEXT EXTRACTION MODE
  # ==========================================
  urls = load_urls(args.input)

  if not urls:
    print("[ERROR] No valid URLs found to process.", file=sys.stderr)
    sys.exit(1)

  print(f"[INFO] Found {len(urls)} URL(s) to process...", file=sys.stderr)

  combined_output = []

  for idx, url in enumerate(urls, 1):
    print(
        f"[INFO] ({idx}/{len(urls)}) Fetching content from: {url}",
        file=sys.stderr,
    )
    result = extract_content(
        url,
        min_chars=args.min_chars,
        min_words=args.min_words,
        verbose=args.verbose,
    )

    if result.strip():
      combined_output.append(result)
    else:
      print(
          f"[WARNING] No qualifying text extracted from: {url}",
          file=sys.stderr,
      )

    # Polite rate limiting: brief sleep between multiple requests
    if len(urls) > 1 and idx < len(urls):
      time.sleep(1)

  # Save cumulative parsed results
  if combined_output:
    delimiter = "\n\n" + "#" * 60 + "\n\n"
    final_text = delimiter.join(combined_output)

    if args.output:
      file_exists = os.path.exists(args.output)
      try:
        with open(args.output, "a", encoding="utf-8") as f:
          if file_exists:
            f.write("\n\n" + "X" * 60 + "\n\n")
          f.write(final_text)
        print(
            f"[SUCCESS] Appended readable content from {len(combined_output)} site(s) to: {args.output}",
            file=sys.stderr,
        )
      except Exception as e:
        print(f"[ERROR] Could not write to file: {e}", file=sys.stderr)
    else:
      print(final_text)
  else:
    print(
        "[INFO] No content met the threshold criteria from any of the provided URLs.",
        file=sys.stderr,
    )
