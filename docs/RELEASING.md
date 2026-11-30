# Releasing

Releases are cut with `scripts/release.py` (Python 3 standard library only). It
prepares a release commit locally; you push, merge and tag by hand, so CI always
gates the tag.

## Flow

1. Make sure `## [Unreleased]` in `CHANGELOG.md` lists the changes ([Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) format).
2. On a clean `main` (pulled): `python3 scripts/release.py <major|minor|patch|X.Y.Z> --dry-run` and review the diff.
3. Run it without `--dry-run`. It creates branch `release/vX.Y.Z` with one commit, `chore(release): vX.Y.Z`.
4. Push the branch and open a PR to `main` (the script prints the exact commands). Wait for CI.
5. After the PR is merged: `git switch main && git pull --ff-only && git tag vX.Y.Z && git push origin vX.Y.Z`.
6. The tag triggers `.github/workflows/release.yml`, which builds the zip and creates the GitHub release.

The script refuses when the tree is dirty, when not on `main`, when the version is invalid
or not greater than the current one, when `[Unreleased]` is empty, or when the branch/tag
already exists. It never pushes, tags or merges.

## Version fields

| File | Field | Update |
|------|-------|--------|
| `package.json` | `version` (SemVer) | set to `X.Y.Z` |
| `metadata.json` | `version-name` (SemVer) | set to `X.Y.Z` |
| `metadata.json` | `version` (integer, extensions.gnome.org) | **+1** per release; not SemVer |

The SemVer source of truth is `package.json` `version`; the script refuses if `version-name`
disagrees. The EGO integer must only ever increase. `release.yml` raises it again at tag time
if the committed value is not above the highest previous tag.

## Changelog

`## [Unreleased]` becomes `## [X.Y.Z] - YYYY-MM-DD` and a new empty `## [Unreleased]` is
inserted above it. `release.yml` extracts the notes with an `awk` range from `## [X.Y.Z]` to the
next `## [` heading, which matches the heading the script writes. HTML comments and bare
headings do not count as content.

## Tests

`python3 -m unittest discover -s tests/release` (also run in CI).
