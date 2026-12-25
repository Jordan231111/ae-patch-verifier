import importlib.util
import hashlib
import json
from base64 import b64decode
from pathlib import Path
import tempfile
from threading import Event
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("workshop_publish", Path(__file__).resolve().parents[1] / "scripts/catalog/publish.py")
publish = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publish)


class RawTransferTests(unittest.TestCase):
    def setUp(self):
        self.digest = "a" * 64
        self.record = {"version": "1.4.2", "requestKey": "b" * 64, "sha256": self.digest, "sizeBytes": 400}
        self.variant = "rustaxion-arm64-release"
        self.name = publish.bundle_name(self.variant, self.record["version"])

    def test_prepared_release_requires_current_key_nonce_and_run(self):
        ticket = dict(key="selected", nonce="latest", runId=42)
        with patch.dict(publish.os.environ, WORKSHOP_NONCE="latest", GITHUB_RUN_ID="42"), \
                patch.object(publish, "read_record", return_value=(ticket, "revision")), \
                patch.object(publish, "stage_asset") as stage:
            self.assertTrue(publish.current_request(self.variant, "selected"))
            for changed in (dict(nonce="other"), dict(key="old"), dict(runId=41), dict(failed=True)):
                with patch.dict(ticket, changed):
                    self.assertFalse(publish.current_request(self.variant, "selected"))
                    publish.deliver(self.variant, dict(self.record, requestKey="selected", packagingSchema=1), None)
                    stage.assert_not_called()

    def test_uploader_digest_must_match_before_announcement(self):
        env = {"GITHUB_RUN_ID": "10", "WORKSHOP_ARTIFACT_ID": "21", "WORKSHOP_ARTIFACT_DIGEST": "c" * 64}
        with patch.dict(publish.os.environ, env), patch.object(publish, "read_record") as read:
            with self.assertRaises(ValueError): publish.announce(self.variant, self.record)
            read.assert_not_called()

    def test_ready_receipt_only_skips_rebuild_if_its_release_still_exists(self):
        tag = f"catalog-{self.variant}-{self.digest[:20]}"
        url = f"https://github.com/{publish.REPO}/releases/download/{tag}/{self.name}"
        record = {**self.record, "downloadUrl": url}
        asset = {"name": self.name, "state": "uploaded", "digest": f"sha256:{self.digest}",
                 "size": record["sizeBytes"], "browser_download_url": url}
        release = {"draft": False, "tag_name": tag, "assets": [asset]}
        with patch.object(publish, "api") as api:
            for missing in [None, {**release, "draft": True}, {**release, "assets": []},
                            {**release, "assets": [{**asset, "size": 1}]}]:
                api.return_value = missing
                self.assertFalse(publish.has_published_asset(self.variant, record))
            api.return_value = release
            self.assertTrue(publish.has_published_asset(self.variant, record))
            api.assert_called_with(f"releases/tags/{tag}")

    def test_an_existing_public_release_can_recover_its_missing_file(self):
        bundle = b"verified bundle"
        digest = hashlib.sha256(bundle).hexdigest()
        tag = f"catalog-{self.variant}-{digest[:20]}"
        release = {"id": 42, "tag_name": tag, "draft": False, "assets": []}
        asset = {"name": self.name, "state": "uploaded", "digest": f"sha256:{digest}", "size": len(bundle)}
        with tempfile.TemporaryDirectory() as directory, patch.object(publish, "api", side_effect=[release, [asset], release]), \
             patch.object(publish, "gh") as gh:
            path = Path(directory) / self.name
            path.write_bytes(bundle)
            self.assertEqual(publish.stage_asset(self.variant, self.record["version"], path, digest), (release, asset))
            gh.assert_called_once_with("release", "upload", tag, str(path), "-R", publish.REPO)
            path.write_bytes(b"changed bundle")
            with self.assertRaisesRegex(ValueError, "published checksum"):
                publish.stage_asset(self.variant, self.record["version"], path, digest)
            self.assertEqual(gh.call_count, 1)

    def test_clean_runner_has_every_hash_locked_public_wheel_and_archive_tool(self):
        root = Path(__file__).resolve().parents[1]
        tools = json.loads((root / "scripts/catalog/inputs.json").read_bytes())
        wheels = root / ".github/play-client"
        lock = (wheels / "requirements.txt").read_bytes()
        self.assertEqual(hashlib.sha256(lock).hexdigest(), tools["playClientLock"])
        expected = {line.split("--hash=sha256:")[1] for line in lock.decode().splitlines() if line and not line.startswith("#")}
        self.assertEqual(expected, {hashlib.sha256(f.read_bytes()).hexdigest() for f in wheels.glob("*.whl")})
        archive, = (root / "scripts/catalog/tools").glob("zipmerge_*.deb")
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), tools["packager"]["zipmergeSha256"])

    def test_announcement_preserves_the_winning_claim_and_uses_compare_and_swap(self):
        ticket = {"key": self.record["requestKey"], "version": "1.4.2", "nonce": "my-request", "time": 17}
        env = {"WORKSHOP_NONCE": ticket["nonce"], "GITHUB_RUN_ID": "10",
               "WORKSHOP_ARTIFACT_ID": "21", "WORKSHOP_ARTIFACT_DIGEST": self.digest}
        with patch.dict(publish.os.environ, env), patch.object(publish, "api") as api:
            with patch.object(publish, "read_record", return_value=({**ticket, "nonce": "new-request"}, "revision")):
                publish.announce(self.variant, self.record)
                api.assert_not_called()
            with patch.object(publish, "read_record", return_value=(ticket.copy(), "revision")):
                publish.announce(self.variant, self.record)
                path, method, body = api.call_args.args
                self.assertEqual((path, method, body["sha"]), ("contents/requests/" + self.variant + ".json", "PUT", "revision"))
                saved = json.loads(b64decode(body["content"]))
                self.assertEqual(saved["time"], 17)
                self.assertEqual(saved["transfer"]["artifactId"], 21)
                self.assertEqual(saved["transfer"]["sha256"], self.digest)

    def test_permanent_release_can_finish_while_the_temporary_receipt_is_blocked(self):
        announcing = Event()
        published = Event()
        receipt = {**self.record, "downloadUrl": "https://example.test/release"}

        def slow_announcement(*_):
            announcing.set()
            if not published.wait(2):
                raise TimeoutError("Permanent release waited for the temporary receipt")
            raise ValueError("Simulated temporary receipt failure")

        def ready(*_):
            self.assertTrue(announcing.wait(2))
            published.set()

        with patch.dict(publish.os.environ, {"WORKSHOP_ARTIFACT_ID": "21", "RUNNER_TEMP": "/unused"}), \
             patch.object(publish, "announce", side_effect=slow_announcement), \
             patch.object(publish, "stage_asset", return_value=("release", "asset")), \
             patch.object(publish, "publish_verified", return_value=receipt), \
             patch.object(publish, "update_ready", side_effect=ready) as update, \
             patch("builtins.print") as warning:
            publish.deliver(self.variant, self.record, "old-digest")
            update.assert_called_once_with(self.variant, receipt, "old-digest")
            self.assertIn("(ValueError)", warning.call_args.args[0])

    def test_permanent_release_is_saved_when_the_raw_upload_fails(self):
        with patch.dict(publish.os.environ, {"WORKSHOP_ARTIFACT_ID": "", "RUNNER_TEMP": "/unused"}), \
             patch.object(publish, "announce") as announce, \
             patch.object(publish, "stage_asset", return_value=("release", "asset")), \
             patch.object(publish, "publish_verified", return_value=self.record), \
             patch.object(publish, "update_ready") as update:
            publish.deliver(self.variant, self.record, "old-digest")
            announce.assert_not_called()
            update.assert_called_once_with(self.variant, self.record, "old-digest")


class ConcurrentPublicationTests(unittest.TestCase):
    def setUp(self):
        self.variant = "demo-arm64-release"
        self.record = dict(version="1.0", packagingSchema=1, requestKey="ours",
                           sha256="verified", downloadUrl="https://example.test/verified")
        self.ticket = dict(nonce="mine", key="ours", runId=42)
        variables = patch.dict(publish.os.environ, WORKSHOP_NONCE="mine", GITHUB_RUN_ID="42",
                               WORKSHOP_ARTIFACT_ID="", RUNNER_TEMP="/unused")
        variables.start()
        self.addCleanup(variables.stop)

    def test_new_owner_during_upload_does_not_publish_draft(self):
        def staged(*args):
            self.ticket["nonce"] = "newer"
            return {}, {}
        with patch.object(publish, "read_record", return_value=(self.ticket, "rev")), \
             patch.object(publish, "stage_asset", side_effect=staged), \
             patch.object(publish, "publish_verified") as make_public, \
             patch.object(publish, "update_ready") as save:
            publish.deliver(self.variant, self.record, None)
            make_public.assert_not_called()
            save.assert_not_called()

    def race(self, change_ticket):
        from subprocess import CalledProcessError
        ref = ["first"]
        snapshots, parents = [], []
        def read(path, sha):
            self.assertEqual(sha, ref[0])
            if path.startswith("requests/"):
                return self.ticket, "ticket-file"
            return ({"other": {"version": sha}}, "index-file")
        def call(path, method="GET", data=None):
            if method == "GET":
                self.assertEqual(path, "commits/workshop-ready")
                return {"sha": ref[0], "commit": {"tree": {"sha": ref[0]+"-tree"}}}
            if path == "git/trees":
                self.assertEqual(data["base_tree"], ref[0]+"-tree")
                snapshots.append(json.loads(data["tree"][0]["content"]))
                return {"sha": "tree"}
            if path == "git/commits":
                parents.append(data["parents"])
                return {"sha": ref[0]+"-commit"}
            self.assertEqual((path, method), ("git/refs/heads/workshop-ready", "PATCH"))
            self.assertEqual(data, {"sha": ref[0]+"-commit", "force": False})
            if ref[0] == "first":
                ref[0] = "second"
                if change_ticket:
                    self.ticket["nonce"] = "changed"
                raise CalledProcessError(1, "gh", stderr="Conflict (HTTP 422)")
            return {}
        with patch.object(publish, "api", side_effect=call), patch.object(publish, "read_record", side_effect=read), \
             patch.object(publish.time, "sleep"):
            published = publish.update_ready(self.variant, self.record, None)
        return published, snapshots, parents

    def test_new_ticket_between_last_read_and_update_rejects_stale_writer(self):
        success, snapshots, parents = self.race(True)
        self.assertFalse(success)
        self.assertEqual(parents, [["first"]])

    def test_parallel_edition_retries_with_both_records_and_new_parent(self):
        success, snapshots, parents = self.race(False)
        self.assertTrue(success)
        self.assertEqual(parents, [["first"], ["second"]])
        self.assertEqual(snapshots[-1], {"other": {"version": "second"}, self.variant: self.record})
