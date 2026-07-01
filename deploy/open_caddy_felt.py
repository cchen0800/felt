#!/usr/bin/env python3
"""Remove the felt basic_auth block from the shared Caddyfile (the app now gates
itself with an in-page password screen). Writes Caddyfile.new and validates; does
NOT swap the live file. Only touches felt's block — trade's path-scoped
basic_auth (`basic_auth /path* {`) is left alone."""
import re
import subprocess
import sys

HOSTING = "/Users/chris/hosting"
CADDY = "/opt/homebrew/bin/caddy"

src = open(f"{HOSTING}/Caddyfile").read()
# felt's block is `basic_auth {` with no path arg; trade's is `basic_auth /..* {`.
pat = re.compile(r"\n        basic_auth \{\n            felt [^\n]*\n        \}")
new, n = pat.subn("", src)
if n != 1:
    print(f"EXPECTED_1_MATCH_GOT_{n}")
    sys.exit(2)

open(f"{HOSTING}/Caddyfile.new", "w").write(new)
v = subprocess.run(
    [CADDY, "validate", "--adapter", "caddyfile", "--config", f"{HOSTING}/Caddyfile.new"],
    capture_output=True,
    text=True,
)
if v.returncode == 0:
    print("OK_VALIDATED")
else:
    sys.stderr.write((v.stderr or "")[-800:])
    print("VALIDATE_FAILED")
    sys.exit(1)
