"""
HTTPS certificate for the local server.

Service workers (needed so the PWA can open with zero connectivity) only
run in a "secure context" — HTTPS, or the exact hostname `localhost`. A
plain LAN address like `http://192.168.1.42:8420` doesn't qualify in any
mobile browser, so the server needs to speak HTTPS even though it's just
serving itself on your own wifi.

Two certificates are possible here, tried in this order:

1. A real Tailscale-issued cert (Let's Encrypt-signed, via `tailscale
   cert`) for the laptop's *.ts.net MagicDNS name. Genuinely trusted by
   every device automatically — no warnings, and critically, service
   workers actually register with it. This needs "HTTPS Certificates"
   turned on once in the Tailscale admin console
   (https://login.tailscale.com/admin/dns); tailscale_cert() returns
   None until that's done.

2. A self-signed fallback covering the LAN IP / Tailscale IP / localhost,
   used only if Tailscale certs aren't available. Every device needs to
   accept a one-time "connection is not private" warning to even load the
   page with this one — and clicking through that warning is NOT enough
   for a service worker to register (confirmed directly: Chrome fetches a
   service worker's script under stricter cert-trust rules than a normal
   page load, and rejects it with a certificate error even after the page
   itself loaded fine). So this fallback lets the app load, but the
   fully-offline PWA behavior needs option 1.
"""

import datetime
import ipaddress
import json
import shutil
import socket
import subprocess
from pathlib import Path

import config

CERT_DIR = Path(__file__).parent / "certs"
CERT_FILE = CERT_DIR / "cert.pem"
KEY_FILE = CERT_DIR / "key.pem"
TS_CERT_FILE = CERT_DIR / "ts_cert.pem"
TS_KEY_FILE = CERT_DIR / "ts_key.pem"

# Where the Tailscale CLI usually lives on Windows when it's not on PATH.
_TAILSCALE_FALLBACK_PATHS = [
    r"C:\Program Files\Tailscale\tailscale.exe",
    r"C:\Program Files (x86)\Tailscale\tailscale.exe",
]


def _lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def tailscale_ip() -> str | None:
    """Best-effort: the laptop's Tailscale IP, if Tailscale is installed
    and running. Reachable from your phone over Tailscale from anywhere
    with internet, not just the same wifi — see config.py to override
    detection manually if this doesn't find it."""
    if config.TAILSCALE_IP:
        return config.TAILSCALE_IP

    exe = shutil.which("tailscale")
    if not exe:
        exe = next((p for p in _TAILSCALE_FALLBACK_PATHS if Path(p).exists()), None)
    if not exe:
        return None

    try:
        result = subprocess.run(
            [exe, "ip", "-4"], capture_output=True, text=True, timeout=3
        )
        ip = result.stdout.strip().splitlines()[0].strip() if result.stdout.strip() else None
        ipaddress.ip_address(ip)  # validates it actually looks like an IP
        return ip
    except Exception:
        return None


def _tailscale_exe() -> str | None:
    exe = shutil.which("tailscale")
    if exe:
        return exe
    return next((p for p in _TAILSCALE_FALLBACK_PATHS if Path(p).exists()), None)


def tailscale_hostname() -> str | None:
    """This machine's Tailscale MagicDNS name (e.g.
    'csbruh.tail516a1a.ts.net'), with the trailing dot the CLI includes
    stripped off. None if Tailscale isn't installed/running."""
    exe = _tailscale_exe()
    if not exe:
        return None
    try:
        result = subprocess.run(
            [exe, "status", "--json"], capture_output=True, text=True, timeout=5
        )
        data = json.loads(result.stdout)
        name = data.get("Self", {}).get("DNSName", "")
        return name.rstrip(".") or None
    except Exception:
        return None


def tailscale_cert() -> tuple[str, str] | None:
    """Real, CA-trusted cert for this machine's Tailscale hostname, via
    `tailscale cert`. Requires "HTTPS Certificates" to be turned on for
    the tailnet in https://login.tailscale.com/admin/dns — returns None
    (not an error) if that's off, Tailscale isn't running, or the
    machine currently has no internet path to reach Tailscale's control
    servers to issue/renew it. Safe and cheap to call on every startup:
    the CLI only actually re-issues when the existing cert is missing or
    close to expiry."""
    exe = _tailscale_exe()
    hostname = tailscale_hostname()
    if not exe or not hostname:
        return None

    CERT_DIR.mkdir(exist_ok=True)
    try:
        result = subprocess.run(
            [exe, "cert", "--cert-file", str(TS_CERT_FILE), "--key-file", str(TS_KEY_FILE), hostname],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if result.returncode != 0:
            return None
        if not (TS_CERT_FILE.exists() and TS_KEY_FILE.exists()):
            return None
        return str(TS_CERT_FILE), str(TS_KEY_FILE)
    except Exception:
        return None


def _all_covered_ips() -> list[str]:
    ips = [_lan_ip()]
    ts_ip = tailscale_ip()
    if ts_ip and ts_ip not in ips:
        ips.append(ts_ip)
    return ips


def _cert_covers_current_ip() -> bool:
    """Home routers reassign LAN IPs sometimes, and Tailscale might not
    have been running the first time the cert was made. If the current
    set of reachable IPs isn't fully in the cert's SAN list, browsers
    reject it outright (not just a self-signed warning), so it's worth
    regenerating in that case."""
    from cryptography import x509

    try:
        cert = x509.load_pem_x509_certificate(CERT_FILE.read_bytes())
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        covered_ips = {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
        return all(ip in covered_ips for ip in _all_covered_ips())
    except Exception:
        return False


def ensure_cert():
    """Real Tailscale-issued cert if available (needed for service worker
    registration to actually work — see module docstring); otherwise the
    self-signed fallback, generated/regenerated as needed. Safe to call
    on every startup."""
    ts = tailscale_cert()
    if ts:
        return ts

    if CERT_FILE.exists() and KEY_FILE.exists() and _cert_covers_current_ip():
        return str(CERT_FILE), str(KEY_FILE)

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    CERT_DIR.mkdir(exist_ok=True)

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    subject = issuer = x509.Name(
        [x509.NameAttribute(NameOID.COMMON_NAME, "Activity Tracker (local)")]
    )

    san_entries = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
    ]
    for ip in _all_covered_ips():
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip)))
        except ValueError:
            pass

    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )

    KEY_FILE.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    CERT_FILE.write_bytes(cert.public_bytes(serialization.Encoding.PEM))

    return str(CERT_FILE), str(KEY_FILE)
