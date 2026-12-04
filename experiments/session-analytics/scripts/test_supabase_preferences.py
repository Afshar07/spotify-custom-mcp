import hashlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from supabase_preferences import Storage, extract_audio


class StorageTests(unittest.TestCase):
    def test_requires_publishable_key(self):
        with self.assertRaises(ValueError):
            Storage("a" * 20, "sb_secret_example")

    def test_download_checks_digest(self):
        storage = Storage("a" * 20, "sb_publishable_fixture", "fixture")
        owner = "00000000-0000-0000-0000-000000000001"
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "archive.zip"
            with patch.object(storage, "request", return_value=io.BytesIO(b"fixture")) as call:
                storage.download("streaming-history", owner, "fixture.zip", target, 100,
                                 hashlib.sha256(b"fixture").hexdigest())
                self.assertEqual(call.call_args.args[0], f"/storage/v1/object/authenticated/streaming-history/{owner}/fixture.zip")
            with patch.object(storage, "request", return_value=io.BytesIO(b"corrupt")):
                with self.assertRaises(ValueError):
                    storage.download("streaming-history", owner, "fixture.zip", Path(d)/"bad", 100, "0"*64)

    def test_listing_paginates_with_owner_prefix(self):
        storage = Storage("a" * 20, "sb_publishable_fixture", "fixture")
        owner = "00000000-0000-0000-0000-000000000001"
        first = [{"id": str(i), "name": f"{i:03}.ndjson"} for i in range(100)]
        with patch.object(storage, "json", side_effect=[first, [{"id": "last", "name": "last.ndjson"}]]) as call:
            self.assertEqual(len(storage.list_captures(owner)), 101)
            self.assertEqual(call.call_args_list[1].args[1]["offset"], 100)
            self.assertEqual(call.call_args_list[0].args[1]["prefix"], owner)

    def test_extract_only_audio_without_using_archive_paths(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            archive = work / "test.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr("../../Streaming_History_Audio_0.json", "[]")
                z.writestr("account.json", "{}")
            self.assertEqual(extract_audio(archive, work / "audio"), 1)
            self.assertEqual(list((work / "audio").iterdir()), [work / "audio/Streaming_History_Audio_0.json"])

    def test_duplicate_archive_basenames_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            archive = work / "test.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr("a/endsong_0.json", "[]")
                z.writestr("b/endsong_0.json", "[]")
            with self.assertRaises(ValueError):
                extract_audio(archive, work / "audio")


if __name__ == "__main__":
    unittest.main()
