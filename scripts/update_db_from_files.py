#!/usr/bin/env python3
import argparse
import csv
from datetime import datetime
import os
from pathlib import Path
import shutil
import sqlite3
import sys

# =====================================================================
# CONFIGURATION
# =====================================================================
VIDEO_EXTENSIONS = {
    ".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv", ".wmv", ".m4v"
}
AUDIO_EXTENSIONS = {".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"}

DEFAULT_VDO_DB = "data/mm/vdo.db"
DEFAULT_MP3_DB = "data/mm/mp3.db"

TABLE_NAME = "videos"
REQUIRED_COLUMNS = {"video_id", "url", "title", "playlist", "category"}
# =====================================================================


def validate_database_schema(db_path):
    """Checks DB schema without holding a long-term connection."""
    if not Path(db_path).is_file():
        raise FileNotFoundError(f"Database file not found at: '{db_path}'")

    conn = None
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.cursor()

        cursor.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?;",
            (TABLE_NAME,)
        )
        if not cursor.fetchone():
            raise RuntimeError(f"Database Error: Table '{TABLE_NAME}' was not found in '{db_path}'.")

        cursor.execute(f"PRAGMA table_info({TABLE_NAME});")
        columns_info = cursor.fetchall()
        existing_columns = {col[1] for col in columns_info}

        missing_columns = REQUIRED_COLUMNS - existing_columns
        if missing_columns:
            raise RuntimeError(
                f"Database Error: Missing required column(s) {missing_columns} in table '{TABLE_NAME}'."
            )
    except sqlite3.Error as e:
        raise RuntimeError(f"Database integrity check failed: {e}")
    finally:
        if conn:
            conn.close()


def backup_database(db_path, timestamp):
    """Creates a timestamped backup before any write."""
    db_file = Path(db_path)
    backup_path = db_file.with_name(f"{db_file.stem}_backup_{timestamp}{db_file.suffix}")
    try:
        shutil.copy2(db_file, backup_path)
        print(f"[INFO] Database backup created: {backup_path}")
        return backup_path
    except Exception as e:
        raise RuntimeError(f"Failed to create database backup: {e}")


def clean_tag(text):
    """Converts string to lowercase and removes all whitespace."""
    return "".join(text.lower().split())


def parse_media_path(file_path: Path):
    """Extracts url, title, playlist, and category from a file path."""
    posix_path = file_path.as_posix()
    parts = posix_path.lstrip("/").split("/")

    # Needs at least: [root1, root2, playlist, category, filename] -> 5 parts
    if len(parts) < 5:
        return None, "SKIPPED: Path depth too shallow (needs /root1/root2/playlist/category/file)"

    playlist = clean_tag(parts[2])
    category = clean_tag(parts[3])
    title = file_path.stem

    return {
        "url": posix_path,
        "title": title,
        "playlist": playlist,
        "category": category,
    }, None


def scan_and_update(scan_dir, db_path, target_extensions, csv_report_path):
    """Scans directory, updates SQLite DB safely, and writes CSV report."""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    # Step 1: Pre-validation
    try:
        validate_database_schema(db_path)
    except Exception as e:
        print(f"[FATAL SCHEMA ERROR] Script aborted: {e}", file=sys.stderr)
        sys.exit(1)

    # Step 2: Database Backup
    try:
        backup_database(db_path, timestamp)
    except Exception as e:
        print(f"[FATAL BACKUP ERROR] Safe abort: {e}", file=sys.stderr)
        sys.exit(1)

    conn = None
    report_rows = []
    added_count = 0
    skipped_count = 0

    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.cursor()

        # Explicit transaction control
        conn.isolation_level = None
        cursor.execute("BEGIN TRANSACTION;")

        # Pre-load existing URLs
        cursor.execute(f"SELECT url FROM {TABLE_NAME};")
        existing_urls = {row[0] for row in cursor.fetchall()}

        # Determine current maximum video_id in case manual sequencing is needed
        cursor.execute(f"SELECT MAX(CAST(video_id AS INTEGER)) FROM {TABLE_NAME};")
        max_id_result = cursor.fetchone()
        next_manual_id = (max_id_result[0] or 0) if max_id_result else 0

        # Test whether inserting NULL works for auto-increment on this table
        auto_increment_works = True
        cursor.execute("SAVEPOINT test_id_check;")
        try:
            cursor.execute(f"""
                INSERT INTO {TABLE_NAME} (video_id, url, title, playlist, category)
                VALUES (NULL, '__temp_probe_test__', 'temp', 'temp', 'temp');
            """)
            cursor.execute("ROLLBACK TO SAVEPOINT test_id_check;")
        except sqlite3.IntegrityError:
            cursor.execute("ROLLBACK TO SAVEPOINT test_id_check;")
            auto_increment_works = False
            print("[INFO] Schema requires explicit video_id generation; auto-sequencing enabled.")

        # Walk through directory recursively
        print(f"[INFO] Scanning directory: {scan_dir} ...")
        for root, _, files in os.walk(scan_dir):
            for file in sorted(files):
                file_path = Path(root) / file
                ext = file_path.suffix.lower()

                if ext not in target_extensions:
                    continue

                parsed_data, err_reason = parse_media_path(file_path)

                if err_reason:
                    skipped_count += 1
                    report_rows.append({
                        "url": file_path.as_posix(),
                        "title": file_path.stem,
                        "playlist": "",
                        "category": "",
                        "status": "NOT ADDED",
                        "reason": err_reason,
                    })
                    continue

                url = parsed_data["url"]
                title = parsed_data["title"]
                playlist = parsed_data["playlist"]
                category = parsed_data["category"]

                # Check duplicate
                if url in existing_urls:
                    skipped_count += 1
                    report_rows.append({
                        "url": url,
                        "title": title,
                        "playlist": playlist,
                        "category": category,
                        "status": "NOT ADDED",
                        "reason": "Duplicate URL already in database",
                    })
                    continue

                try:
                    if auto_increment_works:
                        cursor.execute(f"""
                            INSERT INTO {TABLE_NAME} (video_id, url, title, playlist, category)
                            VALUES (NULL, ?, ?, ?, ?);
                        """, (url, title, playlist, category))
                    else:
                        next_manual_id += 1
                        cursor.execute(f"""
                            INSERT INTO {TABLE_NAME} (video_id, url, title, playlist, category)
                            VALUES (?, ?, ?, ?, ?);
                        """, (next_manual_id, url, title, playlist, category))

                    existing_urls.add(url)
                    added_count += 1
                    report_rows.append({
                        "url": url,
                        "title": title,
                        "playlist": playlist,
                        "category": category,
                        "status": "ADDED",
                        "reason": "Successfully inserted",
                    })
                except sqlite3.IntegrityError as ie:
                    skipped_count += 1
                    report_rows.append({
                        "url": url,
                        "title": title,
                        "playlist": playlist,
                        "category": category,
                        "status": "NOT ADDED",
                        "reason": f"SQLite IntegrityError: {ie}",
                    })

        cursor.execute("COMMIT;")
        print(f"[SUCCESS] Database updated safely. Added: {added_count} | Skipped/Not Added: {skipped_count}")

    except Exception as run_err:
        if conn:
            try:
                cursor.execute("ROLLBACK;")
                print("[WARNING] Transaction rolled back safely to prevent corruption.", file=sys.stderr)
            except sqlite3.Error as rb_err:
                print(f"[CRITICAL] Rollback failed: {rb_err}", file=sys.stderr)
        print(f"[FATAL SCAN ERROR] Execution aborted: {run_err}", file=sys.stderr)
        sys.exit(1)
    finally:
        if conn:
            conn.close()

    # Step 3: Write CSV
    if not csv_report_path:
        csv_report_path = f"scan_report_{timestamp}.csv"

    try:
        with open(csv_report_path, mode="w", newline="", encoding="utf-8") as csv_f:
            fieldnames = ["status", "reason", "playlist", "category", "title", "url"]
            writer = csv.DictWriter(csv_f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(report_rows)
        print(f"[INFO] CSV report generated: {csv_report_path}")
    except OSError as os_err:
        print(f"[ERROR] Failed to write CSV report '{csv_report_path}': {os_err}", file=sys.stderr)
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(
        description="Recursively scan media files and update SQLite database safely."
    )
    parser.add_argument("scan_path", help="Mandatory path to scan recursively (e.g., /Media/Video)")
    parser.add_argument("-m", "--mode", choices=["vdo", "mp3"], default="vdo",
                        help="Select mode: 'vdo' (default, data/mm/vdo.db) or 'mp3' (data/mm/mp3.db)")
    parser.add_argument("-d", "--db", help="Override database path")
    parser.add_argument("-e", "--ext", nargs="+", help="Override extensions (e.g., -e .mp4 .mkv)")
    parser.add_argument("-o", "--csv", help="Custom CSV report path")

    args = parser.parse_args()

    scan_dir = Path(args.scan_path)
    if not scan_dir.exists() or not scan_dir.is_dir():
        print(f"[ERROR] Path does not exist or is not a directory: '{args.scan_path}'", file=sys.stderr)
        sys.exit(1)

    db_path = args.db if args.db else (DEFAULT_VDO_DB if args.mode == "vdo" else DEFAULT_MP3_DB)

    if args.ext:
        target_extensions = {e.lower() if e.startswith(".") else f".{e.lower()}" for e in args.ext}
    else:
        target_extensions = VIDEO_EXTENSIONS if args.mode == "vdo" else AUDIO_EXTENSIONS

    print(f"[INFO] Mode: {args.mode.upper()}")
    print(f"[INFO] Target Database: {db_path}")
    print(f"[INFO] Target Extensions: {sorted(target_extensions)}")

    scan_and_update(
        scan_dir=scan_dir,
        db_path=db_path,
        target_extensions=target_extensions,
        csv_report_path=args.csv
    )


if __name__ == "__main__":
    main()
