
# =====================================================================
# CONFIGURATION & API KEYS
# Replace with your actual keys or set them as environment variables
# =====================================================================
API_KEYS = {
    "newsapi": '7f03043240304ec59178a49a981c1976',
    "newsdata": 'pub_2628df820656417e9c813e79feee53dc',
    "currents": 'FrzBCHCalw2esKGLtLsCPzrNSCppJe_Lom2qEn3YZeWamwSw',
}
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import requests
import trafilatura

OUTPUT_FILE = "latest_news_enriched.json"

# Target word count for details ("a few hundred words")
TARGET_MIN_WORDS = 80
TARGET_MAX_WORDS = 300

# Categories we care about (strictly excluding sports/entertainment)
TARGET_CATEGORIES = ["business", "politics", "economy"]
EXCLUDED_CATEGORIES = {"sports", "sport", "entertainment", "celebrity", "gaming", "lifestyle"}

# Common country code to full name mapping
COUNTRY_MAP = {
    "us": "United States", "usa": "United States", "gb": "United Kingdom",
    "uk": "United Kingdom", "ca": "Canada", "au": "Australia", "de": "Germany",
    "fr": "France", "in": "India", "sg": "Singapore", "jp": "Japan", "cn": "China"
}


# =====================================================================
# URL SCRAPER & LOCATION (DATELINE) EXTRACTOR
# =====================================================================
DATELINE_REGEX = re.compile(
    r"^\s*(?:\([A-Za-z\s]+\)\s*[-—]\s*)?"
    r"([A-Z][A-Za-z\s\.]{2,25}?)(?:,\s*([A-Za-z\s\.]{2,20}))?"
    r"\s*(?:\([A-Za-z\s]+\))?\s*[-—–]\s+"
)

def extract_dateline_location(text: str, fallback_country: str = "") -> str:
    """
    Attempts to extract 'City, Country/State' from the news dateline
    (e.g., 'WASHINGTON (Reuters) - ' or 'LONDON, UK — ').
    """
    if not text:
        return fallback_country or "Global"

    # Check the first 150 characters for a standard journalism dateline
    head = text[:150].lstrip()
    match = DATELINE_REGEX.match(head)
    if match:
        city = match.group(1).strip().title()
        region = match.group(2).strip() if match.group(2) else fallback_country
        if region:
            return f"{city}, {region}"
        return city

    return fallback_country or "Global"


def size_to_word_count(text: str, max_words: int = TARGET_MAX_WORDS) -> str:
    """Cleans and trims extracted article text to ~250-300 words on a sentence boundary."""
    text = re.sub(r"\s+", " ", text).strip()
    words = text.split(" ")

    if len(words) <= max_words:
        return text

    # Slice up to max_words, then snap to the last complete sentence period
    chunk = " ".join(words[:max_words])
    last_period = max(chunk.rfind(". "), chunk.rfind(".\""), chunk.rfind("! "), chunk.rfind("? "))
    if last_period > len(chunk) * 0.6:
        return chunk[:last_period + 1]
    return chunk.rstrip(".,;:-") + "..."


def enrich_article_from_url(article: dict) -> dict:
    """
    Downloads the full web page from the article URL, extracts a few hundred words
    of main body text, and detects the City/Country location.
    """
    url = article.get("url")
    fallback_text = article.get("api_snippet", "")
    fallback_country = article.get("country_hint", "Global")

    extracted_text = ""
    if url:
        try:
            downloaded = trafilatura.fetch_url(url)
            if downloaded:
                extracted_text = trafilatura.extract(
                    downloaded,
                    include_comments=False,
                    include_tables=False,
                    no_fallback=False
                ) or ""
        except Exception:
            extracted_text = ""

    # Use full scraped text if it has enough substance, otherwise fallback to API text
    full_text = extracted_text if len(extracted_text) > len(fallback_text) else fallback_text

    # Detect City & Country from dateline before trimming
    location = extract_dateline_location(full_text, fallback_country=fallback_country)
    details = size_to_word_count(full_text, TARGET_MAX_WORDS)

    return {
        "category": article["category"],
        "location": location,
        "title": article["title"],
        "details": details,
        "word_count": len(details.split()) if details else 0,
        "source": article["source"],
        "url": url,
        "published_at": article["published_at"]
    }


# =====================================================================
# 1. NewsAPI.org (Using /v2/everything + pageSize=100 for Max Volume)
# =====================================================================
def fetch_from_newsapi(api_key: str) -> list:
    if not api_key or api_key.startswith("YOUR_"):
        print("[SKIP] NewsAPI key not configured.")
        return []

    results = []
    # Querying specific topics via /v2/everything yields up to 100 articles per call!
    queries = [
        {"category": "business", "q": "business AND (market OR corporate OR trade) NOT sports"},
        {"category": "politics", "q": "politics AND (government OR election OR policy OR senate) NOT sports"},
        {"category": "economy",  "q": "economy AND (inflation OR GDP OR federal reserve OR interest rates) NOT sports"},
    ]

    url = "https://newsapi.org/v2/everything"
    for item_q in queries:
        params = {
            "q": item_q["q"],
            "language": "en",
            "sortBy": "publishedAt",
            "pageSize": 50,  # Can increase up to 100 per request!
            "apiKey": api_key
        }
        try:
            resp = requests.get(url, params=params, timeout=12)
            resp.raise_for_status()
            for item in resp.json().get("articles", []):
                title = (item.get("title") or "").strip()
                if not title or title == "[Removed]":
                    continue

                results.append({
                    "category": item_q["category"],
                    "country_hint": "United States / Global",
                    "title": re.sub(r"\s+-\s+[^-]+$", "", title),
                    "api_snippet": item.get("description") or item.get("content") or "",
                    "source": item.get("source", {}).get("name", "NewsAPI"),
                    "url": item.get("url", ""),
                    "published_at": item.get("publishedAt", "")
                })
        except Exception as e:
            print(f"[ERROR] NewsAPI ({item_q['category']}): {e}")

    return results


# =====================================================================
# 2. NewsData.io (Strict Category Filter + Region Metadata + Pagination)
# =====================================================================
def fetch_from_newsdata(api_key: str, max_pages: int = 2) -> list:
    if not api_key or api_key.startswith("YOUR_"):
        print("[SKIP] NewsData.io key not configured.")
        return []

    results = []
    url = "https://newsdata.io/api/1/latest"
    next_page = None

    # NewsData supports passing multiple categories and keyword filters at once
    for _ in range(max_pages):
        params = {
            "apikey": api_key,
            "language": "en",
            "category": "business,politics",  # Native categories
            "q": "economy OR market OR policy OR business OR government",
        }
        if next_page:
            params["page"] = next_page

        try:
            resp = requests.get(url, params=params, timeout=12)
            resp.raise_for_status()
            data = resp.json()

            for item in data.get("results", []):
                cats = [c.lower() for c in (item.get("category") or [])]
                if any(c in EXCLUDED_CATEGORIES for c in cats):
                    continue

                # Determine specific category (business, politics, or economy)
                title_lower = (item.get("title") or "").lower()
                if "econom" in title_lower or "inflation" in title_lower or "gdp" in title_lower:
                    cat = "economy"
                elif "politics" in cats:
                    cat = "politics"
                else:
                    cat = "business"

                # NewsData provides 'ai_region' (City/State/Country) or 'country' list
                countries = [c.title() for c in (item.get("country") or [])]
                regions = [r.title() for r in (item.get("ai_region") or []) if isinstance(r, str)]
                country_hint = ", ".join(regions) if regions else (", ".join(countries) or "Global")

                results.append({
                    "category": cat,
                    "country_hint": country_hint,
                    "title": (item.get("title") or "").strip(),
                    "api_snippet": item.get("description") or "",
                    "source": item.get("source_name") or item.get("source_id", "NewsData"),
                    "url": item.get("link", ""),
                    "published_at": item.get("pubDate", "")
                })

            next_page = data.get("nextPage")
            if not next_page:
                break
        except Exception as e:
            print(f"[ERROR] NewsData.io: {e}")
            break

    return results


# =====================================================================
# 3. Currents API (Category Loop + Page Size 200)
# =====================================================================
def fetch_from_currents(api_key: str) -> list:
    if not api_key or api_key.startswith("YOUR_"):
        print("[SKIP] Currents API key not configured.")
        return []

    results = []
    url = "https://api.currentsapi.services/v1/latest-news"

    for category in ["business", "politics", "economy"]:
        params = {
            "apiKey": api_key,
            "language": "en",
            "category": category,
            "page_size": 100
        }
        try:
            resp = requests.get(url, params=params, timeout=12)
            resp.raise_for_status()
            for item in resp.json().get("news", []):
                cats = [c.lower() for c in (item.get("category") or [])]
                if any(c in EXCLUDED_CATEGORIES for c in cats):
                    continue

                results.append({
                    "category": category,
                    "country_hint": "Global",
                    "title": (item.get("title") or "").strip(),
                    "api_snippet": item.get("description") or "",
                    "source": item.get("author") or "CurrentsAPI",
                    "url": item.get("url", ""),
                    "published_at": item.get("published", "")
                })
        except Exception as e:
            print(f"[ERROR] Currents API ({category}): {e}")

    return results


# =====================================================================
# MAIN PIPELINE (Parallel URL Scraping + Deduplication)
# =====================================================================
def main():
    print("1. Fetching raw headlines from APIs...")
    raw_items = []
    raw_items.extend(fetch_from_newsapi(API_KEYS["newsapi"]))
    raw_items.extend(fetch_from_newsdata(API_KEYS["newsdata"], max_pages=3))
    raw_items.extend(fetch_from_currents(API_KEYS["currents"]))

    # Deduplicate before scraping URLs to save time and bandwidth
    unique_items = []
    seen_titles = set()
    for item in raw_items:
        norm_title = re.sub(r"\W+", "", item["title"].lower())
        if norm_title and norm_title not in seen_titles:
            seen_titles.add(norm_title)
            unique_items.append(item)

    print(f"2. Found {len(unique_items)} unique articles. Scraping URLs for full text & location...")

    enriched_articles = []
    # Use ThreadPoolExecutor to scrape 10 URLs in parallel (very fast)
    with ThreadPoolExecutor(max_workers=10) as executor:
        futures = [executor.submit(enrich_article_from_url, item) for item in unique_items]
        for future in as_completed(futures):
            result = future.result()
            # Only keep articles that yielded a solid multi-sentence summary
            if result["word_count"] >= TARGET_MIN_WORDS:
                enriched_articles.append(result)

    payload = {
        "last_updated": datetime.now(timezone.utc).isoformat(),
        "total_count": len(enriched_articles),
        "categories_included": TARGET_CATEGORIES,
        "articles": enriched_articles
    }

    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)

    print(f"Done! Saved {len(enriched_articles)} full-length articles to '{OUTPUT_FILE}'.")


if __name__ == "__main__":
    main()
