import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import release as r  # noqa: E402

CL = """# Changelog

## [Unreleased]

### Fixed
- A thing

## [1.0.0] - 2026-01-01

### Added
- First
"""

LINKS = """## [Unreleased]

- x

## [1.0.0] - 2026-01-01

[Unreleased]: https://github.com/o/r/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0
"""


class BumpVersion(unittest.TestCase):
    def test_keywords(self):
        self.assertEqual(r.bump_version("1.5.2", "patch"), "1.5.3")
        self.assertEqual(r.bump_version("1.5.2", "minor"), "1.6.0")
        self.assertEqual(r.bump_version("1.5.2", "major"), "2.0.0")

    def test_explicit(self):
        self.assertEqual(r.bump_version("1.5.2", "v2.0.0-rc.1"), "2.0.0-rc.1")
        self.assertEqual(r.bump_version("2.0.0-rc.1", "2.0.0"), "2.0.0")

    def test_rejects(self):
        for bad in ("1.5.2", "1.5.1", "1.5", "01.0.0", "x", "2.0.0+build"):
            with self.assertRaises(r.ReleaseError, msg=bad):
                r.bump_version("1.5.2", bad)
        with self.assertRaises(r.ReleaseError):
            r.bump_version("2.0.0-rc.1", "patch")


class JsonText(unittest.TestCase):
    def test_gnome_metadata(self):
        t = '{\n  "version": 14,\n  "version-name": "1.5.2",\n  "shell-version": ["45", "46"]\n}\n'
        out = r.bump_json_text(t, "1.5.3")
        self.assertEqual(
            out, '{\n  "version": 15,\n  "version-name": "1.5.3",\n  "shell-version": ["45", "46"]\n}\n'
        )

    def test_package_json(self):
        out = r.bump_json_text('{"name": "x", "version": "1.0.0"}', "1.1.0")
        self.assertEqual(out, '{"name": "x", "version": "1.1.0"}')

    def test_plasma(self):
        t = '{"KPlugin": {"Id": "a", "Version": "1.0.0"}}'
        out = r.bump_json_text(t, "1.0.1")
        self.assertEqual(r.read_json_versions(out), ["1.0.1"])


class Changelog(unittest.TestCase):
    def test_release(self):
        out = r.release_changelog(CL, "1.0.1", "2026-02-02")
        self.assertIn("## [Unreleased]\n\n## [1.0.1] - 2026-02-02\n\n### Fixed\n- A thing", out)
        self.assertIn("## [1.0.0] - 2026-01-01", out)

    def test_empty_unreleased(self):
        empty = CL.replace("### Fixed\n- A thing\n", "<!-- nothing -->\n### Fixed\n")
        with self.assertRaises(r.ReleaseError):
            r.release_changelog(empty, "1.0.1", "2026-02-02")

    def test_missing_or_duplicate(self):
        with self.assertRaises(r.ReleaseError):
            r.release_changelog("# Changelog\n", "1.0.1", "2026-02-02")
        with self.assertRaises(r.ReleaseError):
            r.release_changelog(CL, "1.0.0", "2026-02-02")

    def test_links(self):
        out = r.release_changelog(LINKS, "1.1.0", "2026-02-02")
        self.assertIn("[Unreleased]: https://github.com/o/r/compare/v1.1.0...HEAD", out)
        self.assertIn("[1.1.0]: https://github.com/o/r/compare/v1.0.0...v1.1.0", out)
        self.assertIn("[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0", out)


if __name__ == "__main__":
    unittest.main()
