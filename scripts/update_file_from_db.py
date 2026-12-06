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
            (TABLE_NAME,),
        )
        if not cursor.fetchone():
            raise RuntimeError(
                f"Database Error: Table '{TABLE_NAME}' was not found in '{db_path}'."
            )

        cursor.execute(f"PRAGMA table_info({TABLE_NAME});")
        columns_info = cursor.fetchall()
        existing_columns = {col[1] for col in columns_info}

        missing_columns = REQUIRED_COLUMNS - existing_columns
        if missing_columns:
            raise RuntimeError(
                f"Database Error: Missing required column(s) {missing_columns} "
                f"in table '{TABLE_NAME}' (Found: {existing_columns})."
            )
    except sqlite3.Error as e:
        raise RuntimeError(f"Database integrity check failed: {e}")
    finally:
        if conn:
            conn.close()


def backup_database(db_path, timestamp):
    """Creates a timestamped backup of the SQLite database file before any write."""
    db_file = Path(db_path)
    backup_path = db_file.with_name(
        f"{db_file.stem}_move_backup_{timestamp}{db_file.suffix}"
    )
    try:
        shutil.copy2(db_file, backup_path)
        print(f"[INFO] Database backup created: {backup_path}")
        return backup_path
    except Exception as e:
        raise RuntimeError(f"Failed to create database backup: {e}")


def clean_tag(text):
    """Converts string to lowercase and removes all whitespace."""
    return "".join(str(text).lower().split())


def sanitize_filename(title):
    """Ensures the title can be safely used as a filename without directory traversal."""
    if not title:
        return ""
    # Replace forward/back slashes with dashes so it doesn't create unexpected subfolders
    cleaned = str(title).strip().replace("/", "-").replace("\\", "-").replace("\0", "")
    return cleaned


def build_target_path(current_url: str, playlist: str, category: str, title: str):
    """
    Constructs the new file path while preserving the first two root segments.
    Example:
      current_url: /Media/Video/old_pl/old_cat/old_name.mp4
      returns:     /Media/Video/<playlist>/<category>/<title>.mp4
    """
    old_path = Path(current_url)
    posix_str = old_path.as_posix()
    has_leading_slash = posix_str.startswith("/")

    parts = posix_str.lstrip("/").split("/")
    if len(parts) < 3:
        return None, f"Invalid current URL structure (needs at least 2 root parts): '{current_url}'"

    # Preserve first two root segments (e.g., 'Media' and 'Video')
    root_part1, root_part2 = parts[0], parts[1]

    ext = old_path.suffix  # Preserves original extension (e.g., .mp4, .mkv)
    if not ext:
        return None, f"Current URL has no file extension: '{current_url}'"

    safe_title = sanitize_filename(title)
    if not safe_title:
        return None, "Database title is empty or invalid"

    clean_pl = clean_tag(playlist)
    clean_cat = clean_tag(category)

    if not clean_pl or not clean_cat:
        return None, f"Playlist ('{playlist}') or category ('{category}') is empty"

    prefix = "/" if has_leading_slash else ""
    new_posix = f"{prefix}{root_part1}/{root_part2}/{clean_pl}/{clean_cat}/{safe_title}{ext}"
    return Path(new_posix), None


def organize_and_update(db_path, playlist_filter, category_filter, csv_report_path, dry_run=False):
    """Moves files to match playlist/category/title and updates only the url in the database."""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    # Step 1: Validate Database Schema
    try:
        validate_database_schema(db_path)
    except Exception as e:
        print(f"[FATAL SCHEMA ERROR] Script aborted: {e}", file=sys.stderr)
        sys.exit(1)

    # Step 2: Backup Database (unless dry-run)
    if not dry_run:
        try:
            backup_database(db_path, timestamp)
        except Exception as e:
            print(f"[FATAL BACKUP ERROR] Safe abort: {e}", file=sys.stderr)
            sys.exit(1)

    conn = None
    report_rows = []
    moved_count = 0
    unchanged_count = 0
    failed_count = 0

    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.cursor()

        # Build query based on filters
        query = f"SELECT video_id, url, title, playlist, category FROM {TABLE_NAME} WHERE 1=1"
        params = []

        if playlist_filter.lower() != "all":
            query += " AND LOWER(REPLACE(playlist, ' ', '')) = ?"
            params.append(clean_tag(playlist_filter))

        if category_filter.lower() != "all":
            query += " AND LOWER(REPLACE(category, ' ', '')) = ?"
            params.append(clean_tag(category_filter))

        cursor.execute(query, tuple(params))
        rows = cursor.fetchall()

        print(f"[INFO] Found {len(rows)} matching record(s) in '{db_path}'.")

        for video_id, current_url, title, db_playlist, db_category in rows:
            # Use the target playlist/category from DB (or filter if explicitly moving)
            target_pl = clean_tag(db_playlist) if playlist_filter.lower() == "all" else clean_tag(playlist_filter)
            target_cat = clean_tag(db_category) if category_filter.lower() == "all" else clean_tag(category_filter)

            new_path, err_msg = build_target_path(current_url, target_pl, target_cat, title)
            if err_msg:
                failed_count += 1
                report_rows.append({
                    "video_id": video_id,
                    "status": "FAILED",
                    "reason": err_msg,
                    "title": title,
                    "playlist": target_pl,
                    "category": target_cat,
                    "old_url": current_url,
                    "new_url": "",
                })
                continue

            old_path = Path(current_url)
            new_url_str = new_path.as_posix()

            # Check if file is already in the exact target location with the exact name
            if current_url == new_url_str:
                if old_path.is_file():
                    unchanged_count += 1
                    report_rows.append({
                        "video_id": video_id,
                        "status": "UNCHANGED",
                        "reason": "File and URL already match target path and title",
                        "title": title,
                        "playlist": target_pl,
                        "category": target_cat,
                        "old_url": current_url,
                        "new_url": new_url_str,
                    })
                else:
                    failed_count += 1
                    report_rows.append({
                        "video_id": video_id,
                        "status": "FAILED",
                        "reason": "URL matches target, but file is missing on disk",
                        "title": title,
                        "playlist": target_pl,
                        "category": target_cat,
                        "old_url": current_url,
                        "new_url": new_url_str,
                    })
                continue

            # Verify source file exists before attempting move
            if not old_path.is_file():
                failed_count += 1
                report_rows.append({
                    "video_id": video_id,
                    "status": "FAILED",
                    "reason": f"Source file does not exist on disk: '{current_url}'",
                    "title": title,
                    "playlist": target_pl,
                    "category": target_cat,
                    "old_url": current_url,
                    "new_url": new_url_str,
                })
                continue

            # Prevent overwriting a different physical file at the destination
            # (Note: On case-insensitive filesystems, renaming 'song.MP4' to 'song.mp4' may point to same inode)
            if new_path.exists():
                try:
                    same_physical_file = os.path.samefile(old_path, new_path)
                except OSError:
                    same_physical_file = False

                if not same_physical_file:
                    failed_count += 1
                    report_rows.append({
                        "video_id": video_id,
                        "status": "FAILED",
                        "reason": f"Destination file already exists on disk: '{new_url_str}'",
                        "title": title,
                        "playlist": target_pl,
                        "category": target_cat,
                        "old_url": current_url,
                        "new_url": new_url_str,
                    })
                    continue

            if dry_run:
                moved_count += 1
                report_rows.append({
                    "video_id": video_id,
                    "status": "DRY_RUN_WOULD_UPDATE",
                    "reason": "Dry run: File would be moved and DB url updated",
                    "title": title,
                    "playlist": target_pl,
                    "category": target_cat,
                    "old_url": current_url,
                    "new_url": new_url_str,
                })
                continue

            # Step 3: Move physical file and update DB atomically
            try:
                # Create target directories if they don't exist
                new_path.parent.mkdir(parents=True, exist_ok=True)

                # Move the file
                shutil.move(str(old_path), str(new_path))

                # Strictly validate that the new path exists and is a valid file before updating DB
                if not new_path.is_file():
                    raise RuntimeError(
                        f"Post-move validation failed: '{new_url_str}' is not a valid file on disk."
                    )

                # Update ONLY the url column in the database
                try:
                    cursor.execute(
                        f"UPDATE {TABLE_NAME} SET url = ? WHERE video_id = ?;",
                        (new_url_str, video_id),
                    )
                    conn.commit()

                    moved_count += 1
                    report_rows.append({
                        "video_id": video_id,
                        "status": "UPDATED",
                        "reason": "File moved and database URL updated",
                        "title": title,
                        "playlist": target_pl,
                        "category": target_cat,
                        "old_url": current_url,
                        "new_url": new_url_str,
                    })
                except sqlite3.Error as db_err:
                    # Rollback DB transaction and move physical file back to original location!
                    conn.rollback()
                    try:
                        shutil.move(str(new_path), str(old_path))
                        revert_msg = "Physical file reverted back to original path."
                    except Exception as rev_err:
                        revert_msg = f"CRITICAL: Failed to revert physical file: {rev_err}"

                    failed_count += 1
                    report_rows.append({
                        "video_id": video_id,
                        "status": "FAILED",
                        "reason": f"DB Update Error ({db_err}). {revert_msg}",
                        "title": title,
                        "playlist": target_pl,
                        "category": target_cat,
                        "old_url": current_url,
                        "new_url": new_url_str,
                    })

            except Exception as move_err:
                failed_count += 1
                report_rows.append({
                    "video_id": video_id,
                    "status": "FAILED",
                    "reason": f"File move error: {move_err}",
                    "title": title,
                    "playlist": target_pl,
                    "category": target_cat,
                    "old_url": current_url,
                    "new_url": new_url_str,
                })

        print(
            f"[SUCCESS] Operation complete. Updated: {moved_count} | "
            f"Unchanged: {unchanged_count} | Failed: {failed_count}"
        )

    except sqlite3.Error as sql_err:
        print(f"[FATAL SQLITE ERROR] {sql_err}", file=sys.stderr)
        sys.exit(1)
    except Exception as e:
        print(f"[FATAL ERROR] {e}", file=sys.stderr)
        sys.exit(1)
    finally:
        if conn:
            conn.close()

    # Step 4: Write CSV Audit Report
    if not csv_report_path:
        csv_report_path = f"move_report_{timestamp}.csv"

    try:
        with open(csv_report_path, mode="w", newline="", encoding="utf-8") as csv_f:
            fieldnames = [
                "video_id",
                "status",
                "reason",
                "playlist",
                "category",
                "title",
                "old_url",
                "new_url",
            ]
            writer = csv.DictWriter(csv_f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(report_rows)
        print(f"[INFO] Change log CSV generated: {csv_report_path}")
    except OSError as os_err:
        print(
            f"[ERROR] Failed to write CSV report '{csv_report_path}': {os_err}",
            file=sys.stderr,
        )
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(
        description=(
            "Move and rename media files based on playlist, category, and title in SQLite DB, "
            "and update the url column safely."
        )
    )

    # Mandatory arguments: playlist and category
    parser.add_argument(
        "playlist",
        help="Target playlist to process (use 'all' to process all playlists in DB)",
    )
    parser.add_argument(
        "category",
        help="Target category to process (use 'all' to process all categories in DB)",
    )

    # Database selection arguments
    parser.add_argument(
        "-m",
        "--mode",
        choices=["vdo", "mp3"],
        default="vdo",
        help="Select mode: 'vdo' (default, uses data/mm/vdo.db) or 'mp3' (uses data/mm/mp3.db)",
    )
    parser.add_argument(
        "-d",
        "--db",
        help="Explicit database file path (overrides --mode default)",
    )
    parser.add_argument(
        "-o",
        "--csv",
        help="Custom output path for the CSV change log (default: move_report_<timestamp>.csv)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Simulate the file moves and DB updates without modifying disk or database",
    )

    args = parser.parse_args()

    db_path = args.db if args.db else (DEFAULT_VDO_DB if args.mode == "vdo" else DEFAULT_MP3_DB)

    print(f"[INFO] Target Database : {db_path}")
    print(f"[INFO] Playlist Filter : {args.playlist}")
    print(f"[INFO] Category Filter : {args.category}")
    if args.dry_run:
        print("[INFO] Mode            : DRY-RUN (No files or DB records will be modified)")

    organize_and_update(
        db_path=db_path,
        playlist_filter=args.playlist,
        category_filter=args.category,
        csv_report_path=args.csv,
        dry_run=args.dry_run,
    )


if __name__ == "__main__":
    main()
