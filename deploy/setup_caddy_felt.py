#!/usr/bin/env python3
"""Insert a password-gated felt.leveragedxlabs.com route into the shared Caddyfile.
Generates a password, writes Caddyfile.new, and VALIDATES it. Does NOT swap the
live file — that's a separate, deliberate step only run after this validates."""
import secrets
import subprocess
import sys

HOSTING = "/Users/chris/hosting"
CADDY = "/opt/homebrew/bin/caddy"

src = open(f"{HOSTING}/Caddyfile").read()
if "host felt.leveragedxlabs.com" in src:
    print("FELT_ALREADY_PRESENT")
    sys.exit(3)

marker = '    handle {\n        respond "Unknown host" 404\n    }'
if marker not in src:
    print("MARKER_NOT_FOUND")
    sys.exit(2)

pw = "felt-" + secrets.token_hex(3)
h = subprocess.run(
    [CADDY, "hash-password", "--plaintext", pw], capture_output=True, text=True, check=True
).stdout.strip()

block = f"""    @felt host felt.leveragedxlabs.com
    handle @felt {{
        basic_auth {{
            felt {h}
        }}
        reverse_proxy 127.0.0.1:18091 {{
            header_up X-Real-IP {{remote_host}}
            header_up X-Forwarded-Proto https
        }}
    }}

"""

new = src.replace(marker, block + marker, 1)
open(f"{HOSTING}/Caddyfile.new", "w").write(new)

v = subprocess.run(
    [CADDY, "validate", "--adapter", "caddyfile", "--config", f"{HOSTING}/Caddyfile.new"],
    capture_output=True,
    text=True,
)
if v.returncode == 0:
    print(f"FELT_PASSWORD={pw}")
    print("OK_VALIDATED")
else:
    sys.stderr.write((v.stderr or "")[-800:])
    print("VALIDATE_FAILED")
    sys.exit(1)
