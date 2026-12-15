#!/usr/bin/env python3
"""Issue one Vaultwarden invitation with local sendmail capture."""

import argparse
import base64
from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
from html.parser import HTMLParser
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, urlencode, urlsplit


class InviteLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href", "")
            if urlsplit(href).fragment.startswith("/accept-organization/?"):
                self.links.append(href)


def podman(*args, capture=False):
    result = subprocess.run(
        ["podman", *args], check=True,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.stdout


def check_data_directory(directory):
    if not directory.is_dir() or directory.stat().st_uid != os.getuid():
        raise ValueError("Pass an existing data directory owned by the Podman user.")
    if (directory / "config.json").exists():
        raise ValueError("Remove persisted settings overrides before running this bootstrap.")
    container_ids = podman("ps", "--quiet", capture=True).decode().split()
    if not container_ids:
        return
    for container in json.loads(podman("inspect", *container_ids, capture=True)):
        for mount in container["Mounts"]:
            source = Path(mount["Source"]).resolve()
            if source == directory or source in directory.parents or directory in source.parents:
                raise ValueError("Stop the container using the vault data before running this bootstrap.")


def request(port, method, path, payload=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request(method, path, payload, headers or {})
        response = conn.getresponse()
        response.read()
        return response.status, response.headers
    finally:
        conn.close()


def wait_for_vault(port):
    for _ in range(30):
        try:
            if request(port, "GET", "/alive")[0] == 200:
                return
        except OSError:
            pass
        time.sleep(0.5)
    raise RuntimeError("Loopback bootstrap did not become healthy.")


def read_invitation(path, recipient, domain, hours):
    message = BytesParser(policy=policy.default).parsebytes(path.read_bytes())
    if [item.addr_spec for item in message["To"].addresses] != [recipient]:
        raise ValueError("Captured invitation recipient differs from the requested recipient.")
    parser = InviteLinks()
    parser.feed(message.get_body(preferencelist=("html",)).get_content())
    if len(parser.links) != 1:
        raise ValueError("Expected exactly one invitation link.")
    link = parser.links[0]
    parsed = urlsplit(link)
    if parsed._replace(fragment="").geturl().rstrip("/") != domain:
        raise ValueError("Invitation URL differs from the configured vault domain.")
    params = parse_qs(parsed.fragment.split("?", 1)[1])
    encoded_claims = params["token"][0].split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(encoded_claims + "=" * (-len(encoded_claims) % 4)))
    if params["email"] != [recipient] or claims["email"] != recipient:
        raise ValueError("Invitation link is bound to a different email address.")
    if claims["exp"] - claims["nbf"] != hours * 3600:
        raise ValueError("The invitation expiration differs from the configured lifetime.")
    return link, datetime.fromtimestamp(claims["exp"], timezone.utc)


def issue_invitation(args):
    check_data_directory(args.data_dir)
    name = "vaultwarden-invite-" + secrets.token_hex(6)
    admin_token = secrets.token_urlsafe(36)
    with tempfile.TemporaryDirectory(prefix="vaultwarden-invite-") as temp:
        private_dir = Path(temp)
        capture = private_dir / "sendmail"
        capture.write_text("#!/bin/sh\nset -eu\numask 077\nset -C\ncat > /bootstrap/invitation.eml\n")
        capture.chmod(0o700)
        env_file = private_dir / "vaultwarden.env"
        env_file.write_text(
            f"DOMAIN={args.domain}\n"
            "SIGNUPS_ALLOWED=false\nINVITATIONS_ALLOWED=false\n"
            f"ADMIN_TOKEN={admin_token}\nINVITATION_EXPIRATION_HOURS={args.hours}\n"
            "USE_SENDMAIL=true\nSENDMAIL_COMMAND=/bootstrap/sendmail\n"
            "SMTP_FROM=bootstrap@example.invalid\nLOG_LEVEL=warn\n"
        )
        podman("create", "--pull=never", "--name", name,
               "--publish", f"127.0.0.1:{args.port}:80",
               "--volume", f"{args.data_dir}:/data",
               "--volume", f"{private_dir}:/bootstrap",
               "--env-file", str(env_file), args.image)
        try:
            podman("start", name)
            wait_for_vault(args.port)
            status, headers = request(args.port, "POST", "/admin/",
                                      urlencode({"token": admin_token}),
                                      {"Content-Type": "application/x-www-form-urlencoded"})
            cookie = headers.get("Set-Cookie")
            if status != 200 or not cookie:
                raise RuntimeError("Temporary Vaultwarden admin authentication failed.")
            status, _ = request(args.port, "POST", "/admin/invite",
                                json.dumps({"email": args.recipient}),
                                {"Content-Type": "application/json", "Cookie": cookie.split(";", 1)[0]})
            if status != 200:
                raise RuntimeError(f"Vaultwarden rejected the invitation request with HTTP {status}.")
            return read_invitation(private_dir / "invitation.eml", args.recipient,
                                   args.domain, args.hours)
        finally:
            podman("rm", "--force", name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True, help="Locally installed Vaultwarden image")
    parser.add_argument("--data-dir", type=lambda path: Path(path).resolve(), required=True)
    parser.add_argument("--domain", required=True, help="Production HTTPS origin")
    parser.add_argument("--recipient", required=True)
    parser.add_argument("--hours", type=int, default=24)
    parser.add_argument("--port", type=int, default=17843)
    args = parser.parse_args()
    args.domain = args.domain.rstrip("/")
    domain = urlsplit(args.domain)
    if domain.scheme != "https" or not domain.hostname or domain.username or domain.password or domain.path or domain.query or domain.fragment:
        parser.error("--domain must be an HTTPS origin.")
    if not 1 <= args.port <= 65535 or not 1 <= args.hours <= 65535:
        parser.error("--port and --hours must be between 1 and 65535.")
    if args.recipient != args.recipient.strip().lower() or "@" not in args.recipient:
        parser.error("--recipient must be a lowercase email address.")
    os.umask(0o077)
    try:
        link, expiry = issue_invitation(args)
    except subprocess.CalledProcessError as error:
        sys.exit(f"Podman {error.cmd[1]} failed with exit status {error.returncode}.")
    except (OSError, RuntimeError, ValueError, KeyError, AttributeError) as error:
        if isinstance(error, (RuntimeError, ValueError)) and not isinstance(error, json.JSONDecodeError):
            sys.exit(str(error))
        sys.exit(f"Invitation bootstrap failed ({type(error).__name__}).")
    print(f"Vaultwarden invitation expires at {expiry.isoformat()}.", file=sys.stderr)
    print(link)


if __name__ == "__main__":
    main()
