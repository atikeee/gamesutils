"""Rejoin text that was split one word per line; break lines only at sentence-ending punctuation.

Usage: python txtbook_cleanup.py input.txt   ->  writes inputo.txt
"""
import sys
from pathlib import Path

SENTENCE_END = set("।॥.?!")
CLOSERS = set("\"'”’)]}»")


def ends_sentence(token: str) -> bool:
    stripped = token.rstrip("".join(CLOSERS))
    return bool(stripped) and stripped[-1] in SENTENCE_END


def is_attachable(token: str) -> bool:
    # Stray punctuation/closing quotes that landed on their own line belong to the previous word.
    return all(ch in SENTENCE_END or ch in CLOSERS or ch in ",;:" for ch in token)


def cleanup(text: str) -> str:
    lines, current = [], []
    for token in text.split():
        if current and is_attachable(token):
            current[-1] += token
        else:
            current.append(token)
        if ends_sentence(current[-1]):
            lines.append(" ".join(current))
            current = []
    if current:
        lines.append(" ".join(current))
    return "\n".join(lines) + "\n"


def main():
    if len(sys.argv) != 2:
        print("Usage: python txtbook_cleanup.py <input.txt>")
        sys.exit(1)
    src = Path(sys.argv[1])
    dst = src.with_name(f"{src.stem}o{src.suffix}")
    text = src.read_text(encoding="utf-8-sig")
    dst.write_text(cleanup(text), encoding="utf-8")
    print(f"Wrote {dst}")


if __name__ == "__main__":
    main()
