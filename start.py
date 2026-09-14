"""
Launcher: initializes the database, prints the localhost and LAN URLs so
you can open the app from your phone, opens your browser, and starts the
server.

Run with:  python start.py
"""

import socket
import threading
import time
import webbrowser

import uvicorn

import certs
import config
from db import init_db


def get_lan_ip() -> str:
    """Best-effort guess at this machine's LAN IP (the one your phone
    would use). Doesn't actually send any traffic."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def open_browser_later(url: str, delay: float = 1.0):
    def _open():
        time.sleep(delay)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=_open, daemon=True).start()


def main():
    init_db()
    cert_file, key_file = certs.ensure_cert()
    using_ts_cert = cert_file == str(certs.TS_CERT_FILE)
    lan_ip = get_lan_ip()
    ts_ip = certs.tailscale_ip()
    ts_hostname = certs.tailscale_hostname()
    local_url = f"https://127.0.0.1:{config.PORT}/"
    lan_url = f"https://{lan_ip}:{config.PORT}/"
    ts_ip_url = f"https://{ts_ip}:{config.PORT}/" if ts_ip else None
    ts_host_url = f"https://{ts_hostname}:{config.PORT}/" if ts_hostname else None

    print("=" * 62, flush=True)
    print("  Activity Tracker", flush=True)
    print("=" * 62, flush=True)
    if using_ts_cert:
        # A real, CA-trusted cert only covers the exact hostname it was
        # issued for — the raw Tailscale IP won't match it, so that's the
        # one URL to actually use from the phone now.
        print(f"  On this computer:  {local_url}", flush=True)
        print(f"  From your phone (Tailscale, anywhere): {ts_host_url}", flush=True)
        print("=" * 62, flush=True)
        print("  Using a real Tailscale-issued certificate - no security", flush=True)
        print("  warning on any device, and (unlike a self-signed cert) the", flush=True)
        print("  service worker can actually install with it, so fully-", flush=True)
        print("  offline opens work. Always use the URL above, not a raw IP.", flush=True)
    else:
        print(f"  On this computer:            {local_url}", flush=True)
        print(f"  From your phone (same wifi): {lan_url}", flush=True)
        if ts_ip_url:
            print(f"  From your phone (Tailscale, anywhere): {ts_ip_url}", flush=True)
        print("=" * 62, flush=True)
        print("  The certificate is self-signed, so the browser will show a", flush=True)
        print("  'connection is not private' warning the first time on each", flush=True)
        print("  device - click through it (e.g. Advanced > Proceed).", flush=True)
        print("  NOTE: clicking through is enough to load the app, but NOT", flush=True)
        print("  enough for the fully-offline PWA install to work (service", flush=True)
        print("  workers need a properly trusted cert). Turn on 'HTTPS", flush=True)
        print("  Certificates' at https://login.tailscale.com/admin/dns to", flush=True)
        print("  get a real trusted cert here automatically next run.", flush=True)
        if ts_ip_url:
            print("  Tailscale detected: the Tailscale URL above works from any", flush=True)
            print("  network with internet, not just this wifi, and keeps", flush=True)
            print("  working even if the laptop's LAN IP later changes.", flush=True)
        else:
            print("  On your phone: open the LAN URL above once on wifi, log in,", flush=True)
            print("  then use your browser's 'Install app' / 'Add to Home screen'", flush=True)
            print("  option.", flush=True)
    print("=" * 62, flush=True)
    if config.PASSWORD == "changeme":
        print("  WARNING: you're still using the default password 'changeme'.", flush=True)
        print("  Edit config.py before using this on a shared network.", flush=True)
        print("=" * 62, flush=True)

    # 127.0.0.1 can never get a real CA-issued cert (it's a loopback
    # address, not a hostname a certificate authority can vouch for), so
    # opening it here would show a misleading cert error once a trusted
    # Tailscale cert is in play, even though everything's actually fine.
    # Open the real trusted URL instead whenever we have one.
    open_browser_later(ts_host_url if using_ts_cert and ts_host_url else local_url)
    uvicorn.run(
        "app:app",
        host=config.HOST,
        port=config.PORT,
        log_level="warning",
        ssl_certfile=cert_file,
        ssl_keyfile=key_file,
    )


if __name__ == "__main__":
    main()
