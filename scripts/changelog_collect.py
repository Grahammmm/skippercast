"""Fold the changelog notes in docs/changelog.d/ into CHANGELOG.md when a release is cut.

Each PR adds its own docs/changelog.d/<slug>.md (user-facing) or
<slug>.internal.md, so two open PRs never edit the same changelog lines.

Usage: python3 scripts/changelog_collect.py [--check]

Notes go to the top of "## Unreleased", or of its "### Internal" subsection,
in file-name order, and the note files are deleted. --check only validates.
Every note is checked before anything is written; a bad one exits 1.
"""
import argparse
from pathlib import Path
import re
import sys

from changelog_section import fenced_lines

ROOT = Path(__file__).resolve().parents[1]
NAME = re.compile(r'[a-z0-9][a-z0-9-]*(\.internal)?\.md')
# A heading or a fence in a note could end or hide a section of the release notes.
STRUCTURE = re.compile(r' {0,3}(#{1,6}(\s|$)|```|~~~)')


def read_notes(folder):
    notes = {False: [], True: []}
    paths = sorted(folder.iterdir()) if folder.is_dir() else []
    for path in paths:
        match = NAME.fullmatch(path.name)
        if not match or path.is_symlink() or not path.is_file():
            raise ValueError(f'{path.name}: expected <slug>.md or <slug>.internal.md (lowercase letters, digits, hyphens)')
        body = path.read_text(encoding='utf-8').strip()
        if not body.startswith('- '):
            raise ValueError(f'{path.name}: the note must start with "- "')
        if any(STRUCTURE.match(line) for line in body.splitlines()):
            raise ValueError(f'{path.name}: headings and code fences are not allowed in a note')
        notes[bool(match[1])].append(body)
    return paths, notes


def fold(text, notes):
    lines = text.splitlines()
    fenced = fenced_lines(lines)
    heads = [i for i, line in enumerate(lines) if not fenced[i] and line.startswith('## ')]
    starts = [i for i in heads if lines[i].strip() == '## Unreleased']
    if len(starts) != 1:
        raise ValueError(f'CHANGELOG has {len(starts)} Unreleased sections; expected one')
    start = starts[0]
    end = next((i for i in heads if i > start), len(lines))
    internal = next((i for i in range(start, end) if not fenced[i] and lines[i].strip() == '### Internal'), None)

    def block(bodies):
        return [line for body in bodies for line in ('', *body.splitlines())]

    # Insert from the bottom up, so the earlier index stays right.
    if notes[True]:
        if internal is None:
            while not lines[end - 1].strip():
                end -= 1
            lines[end:end] = ['', '### Internal', *block(notes[True])]
        else:
            lines[internal + 1:internal + 1] = block(notes[True])
    lines[start + 1:start + 1] = block(notes[False])
    return '\n'.join(lines) + '\n'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--check', action='store_true', help='validate the notes; write nothing')
    parser.add_argument('--root', type=Path, default=ROOT, help='repository root')
    args = parser.parse_args(argv)
    changelog = args.root / 'CHANGELOG.md'
    try:
        paths, notes = read_notes(args.root / 'docs/changelog.d')
        text = fold(changelog.read_text(encoding='utf-8'), notes)
    except (OSError, UnicodeDecodeError, ValueError, LookupError) as error:
        print(f'::error::{error}', file=sys.stderr)
        return 1
    if paths and not args.check:
        changelog.write_text(text, encoding='utf-8')
        for path in paths:
            path.unlink()
    print(f'{len(paths)} changelog notes {"valid" if args.check else "collected"}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
