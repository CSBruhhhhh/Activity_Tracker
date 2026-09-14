# -----------------------------------------------------------------------
# Activity Tracker configuration
#
# This app is meant to run on your own machine and be reachable from your
# phone over the same wifi network. Since it's on shared/college wifi,
# a shared password gates access to it. Change the password below before
# using it anywhere that isn't fully private.
#
# Copy this file to config.py and fill in your own values — config.py is
# gitignored so your real password never ends up in version control.
# -----------------------------------------------------------------------

# Shared password required to log in (same password for every device).
# CHANGE THIS before using on a shared network.
PASSWORD = "changeme"

# How many days a login stays valid on a given browser/device before it
# has to log in again.
SESSION_DAYS = 30

# Host/port the server binds to. 0.0.0.0 makes it reachable from other
# devices (like your phone) on the same wifi network, not just this machine.
HOST = "0.0.0.0"
PORT = 8420

# If you use Tailscale, the laptop's Tailscale IP is auto-detected (via
# the `tailscale` CLI) and added to the HTTPS certificate so the phone
# can reach it from anywhere with internet, not just the same wifi.
# Auto-detection needs the `tailscale` command available; if it isn't
# found, run `tailscale ip -4` yourself and paste the result here instead.
TAILSCALE_IP = None
