"""Private Supabase runner; read-only except explicit immutable profile publication."""
import argparse
import getpass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, build_opener, HTTPRedirectHandler
import zipfile

ARCHIVE_LIMIT = 128 * 1024 * 1024
AUDIO_LIMIT = 512 * 1024 * 1024
CAPTURE_LIMIT = 32 * 1024 * 1024
PROFILE_LIMIT = 16 * 1024 * 1024
AUDIO_NAME = re.compile(r"(?:Streaming_History_Audio.*|endsong(?:_\d+)?)\.json", re.I)
CAPTURE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\.ndjson")
REF = re.compile(r"[a-z0-9]{20}")
OWNER = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
SHA256 = re.compile(r"[a-f0-9]{64}", re.I)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Storage:
    def __init__(self, project_ref, publishable_key, token=None):
        if not REF.fullmatch(project_ref):
            raise ValueError("Invalid Supabase project reference")
        if not publishable_key:
            raise ValueError("Missing Supabase publishable key")
        # Prefer the current publishable key format. Reject legacy service-role
        # JWTs rather than guessing their privileges from an unverified token.
        if not publishable_key.startswith("sb_publishable_"):
            raise ValueError("Use the project's sb_publishable_ key")
        self.base = f"https://{project_ref}.supabase.co"
        self.key = publishable_key
        self.token = token
        self.opener = build_opener(NoRedirect())

    def request(self, route, payload=None):
        headers = {"apikey": self.key}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        data = None
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        try:
            return self.opener.open(Request(self.base + route, data=data, headers=headers), timeout=60)
        except HTTPError as exc:
            code = exc.code
            exc.close()
            raise RuntimeError(f"Supabase request failed (HTTP {code}); check owner authentication") from None
        except URLError:
            raise RuntimeError("Supabase connection failed") from None

    def publish_profile(self, owner, source, directory, prefix='preferences-v1-'):
        if not OWNER.fullmatch(owner) or not self.token:
            raise ValueError("Invalid authenticated owner")
        if source.stat().st_size > PROFILE_LIMIT:
            raise ValueError("Profile exceeds size limit")
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        name = f"{prefix}{digest}.json"
        route = f"/storage/v1/object/streaming-history/{quote(owner)}/{quote(name)}"
        headers = {"apikey": self.key, "Authorization": "Bearer " + self.token,
                   "Content-Type": "application/json", "x-upsert": "false"}
        try:
            with self.opener.open(Request(self.base + route, data=data, headers=headers, method="POST"), timeout=60):
                pass
        except HTTPError as exc:
            code = exc.code
            exc.close()
            # Storage may report an existing key as 400 or 409. Never overwrite:
            # accept only if the authenticated readback proves identical bytes.
            if code not in (400, 409):
                raise RuntimeError(f"Profile upload failed (HTTP {code})") from None
        self.download("streaming-history", owner, name, directory / "verified-profile.json",
                      PROFILE_LIMIT, digest)
        return name, digest, len(data)

    def json(self, route, payload=None):
        with self.request(route, payload) as response:
            data = response.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            raise ValueError("Unexpectedly large metadata response")
        return json.loads(data)

    def authenticate(self):
        if not self.token:
            email = input("Existing Supabase owner email: ").strip()
            password = getpass.getpass("Supabase password: ")
            result = self.json("/auth/v1/token?grant_type=password", {"email": email, "password": password})
            self.token = result["access_token"]
        # Confirm owner with Auth, not an unverified JWT or a caller-provided ID.
        owner = self.json("/auth/v1/user")["id"]
        if not isinstance(owner, str) or not OWNER.fullmatch(owner):
            raise ValueError("Unexpected authenticated user ID")
        return owner

    def list_captures(self, owner):
        offset, names = 0, set()
        while True:
            rows = self.json("/storage/v1/object/list/observer-captures", {
                "prefix": owner, "limit": 100, "offset": offset,
                "sortBy": {"column": "name", "order": "asc"},
            })
            if not isinstance(rows, list) or len(rows) > 100:
                raise ValueError("Invalid capture listing")
            for row in rows:
                name = row.get("name", "")
                if not isinstance(name, str) or not CAPTURE_NAME.fullmatch(name):
                    continue
                if not row.get("id"):
                    raise ValueError("Unexpected capture folder")
                if name in names:
                    raise ValueError("Capture listing changed during pagination; retry")
                names.add(name)
            if len(rows) < 100:
                break
            offset += len(rows)
            if offset > 100_000:
                raise ValueError("Capture listing exceeds safety limit")
        return sorted(names)

    def download(self, bucket, owner, name, destination, limit, expected_hash=None):
        if bucket not in {"streaming-history", "observer-captures"} or not OWNER.fullmatch(owner):
            raise ValueError("Invalid storage target")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            raise ValueError("Invalid object name")
        digest = hashlib.sha256()
        total = 0
        route = f"/storage/v1/object/authenticated/{bucket}/{quote(owner)}/{quote(name)}"
        with self.request(route) as response, destination.open("xb") as output:
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > limit:
                    raise ValueError("Object exceeds size limit")
                digest.update(chunk)
                output.write(chunk)
        if expected_hash and digest.hexdigest() != expected_hash.lower():
            raise ValueError("Archive SHA-256 mismatch; refusing to process")
        return total


def extract_audio(archive, target):
    """Extract only recognized audio JSON basenames, never ZIP paths."""
    target.mkdir(mode=0o700)
    names = set()
    total = 0
    with zipfile.ZipFile(archive) as source:
        for member in source.infolist():
            name = PurePosixPath(member.filename).name
            if member.is_dir() or not AUDIO_NAME.fullmatch(name):
                continue
            if name.casefold() in names:
                raise ValueError("Duplicate audio archive filename")
            names.add(name.casefold())
            if member.file_size > AUDIO_LIMIT - total:
                raise ValueError("Audio archive exceeds extraction limit")
            with source.open(member) as inp, (target / name).open("xb") as out:
                while chunk := inp.read(1024 * 1024):
                    total += len(chunk)
                    if total > AUDIO_LIMIT:
                        raise ValueError("Audio archive exceeds extraction limit")
                    out.write(chunk)
    if not names:
        raise ValueError("No audio history JSON files found")
    return len(names)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["historical", "observer", "rank", "publish-profile", "publish-baseline"])
    parser.add_argument("--timezone", default="UTC")
    parser.add_argument("--archive-name", default="my_spotify_data.zip")
    parser.add_argument("--sha256", help="Expected archive digest from trusted upload receipt")
    parser.add_argument("--cutoff")
    parser.add_argument("--pool", type=Path)
    args = parser.parse_args()
    if args.command != "publish-baseline" and (not args.sha256 or not SHA256.fullmatch(args.sha256)):
        parser.error("Expected a 64-digit SHA-256")
    if args.command in ("historical", "publish-profile") and not args.cutoff:
        parser.error("Historical evaluation and profile publication require --cutoff")
    if args.command == "rank" and not args.pool:
        parser.error("Ranking requires --pool (private external candidate pool)")
    if args.pool and not args.pool.is_file():
        parser.error("Candidate pool file not found")

    root = Path(__file__).resolve().parents[3]
    tsx = root / "node_modules" / "tsx" / "dist" / "cli.mjs"
    if not tsx.is_file():
        raise RuntimeError("Install the repository's existing Node dependencies first")
    ref = os.environ.get("SUPABASE_PROJECT_REF") or input("Supabase project ref: ").strip()
    key = os.environ.get("SUPABASE_PUBLISHABLE_KEY") or getpass.getpass("Supabase publishable key: ")
    storage = Storage(ref, key, os.environ.get("SUPABASE_ACCESS_TOKEN"))
    owner = storage.authenticate()

    if args.command == "publish-baseline":
        with tempfile.TemporaryDirectory(prefix="spotify-baseline-") as directory:
            work = Path(directory)
            captures = work / "captures"
            captures.mkdir(mode=0o700)
            names = storage.list_captures(owner)
            if not names:
                raise RuntimeError("No observer captures available")
            for name in names:
                storage.download("observer-captures", owner, name, captures / name, CAPTURE_LIMIT)
            output = work / "baseline.json"
            env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE_")}
            subprocess.run(["node", str(tsx), str(root / "experiments/session-analytics/src/baseline-cli.ts"),
                            str(captures), str(output)], cwd=root, env=env, check=True)
            name, digest, size = storage.publish_profile(owner, output, work, prefix="baseline-v1-")
            print(json.dumps({"profileName": name, "sha256": digest, "bytes": size, "verified": True}))
        return

    # Nothing from the archive or captures is placed under the repository.
    with tempfile.TemporaryDirectory(prefix="spotify-preferences-") as directory:
        work = Path(directory)
        archive = work / "history.zip"
        storage.download("streaming-history", owner, args.archive_name, archive, ARCHIVE_LIMIT, args.sha256)
        audio = work / "audio"
        count = extract_audio(archive, audio)
        print(f"Verified archive; extracted {count} audio files.", file=sys.stderr)
        command = ["node", str(tsx), str(root / "experiments/session-analytics/src/preference-cli.ts"),
                   args.command, str(audio), args.timezone]
        if args.command == "publish-profile":
            output = work / "profile.json"
            command.extend([args.cutoff, args.sha256.lower(), str(output)])
        elif args.command == "historical":
            command.append(args.cutoff)
        else:
            captures = work / "captures"
            captures.mkdir(mode=0o700)
            names = storage.list_captures(owner)
            if not names:
                raise RuntimeError("No observer captures available for this owner")
            for name in names:
                storage.download("observer-captures", owner, name, captures / name, CAPTURE_LIMIT)
            print(f"Downloaded {len(names)} private captures.", file=sys.stderr)
            command.append(str(captures))
            if args.command == "rank":
                command.append(str(args.pool.resolve()))
        # Never pass the authentication token or key to the analytics child.
        env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE_")}
        subprocess.run(command, cwd=root, env=env, check=True)
        if args.command == "publish-profile":
            name, digest, size = storage.publish_profile(owner, output, work)
            print(json.dumps({"profileName": name, "sha256": digest, "bytes": size, "verified": True}))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, OSError, KeyError, zipfile.BadZipFile, subprocess.CalledProcessError) as exc:
        # Avoid printing request bodies, tokens, archive paths or personal rows.
        print(f"Preference runner failed: {type(exc).__name__}. Check configuration and private input.", file=sys.stderr)
        sys.exit(1)
