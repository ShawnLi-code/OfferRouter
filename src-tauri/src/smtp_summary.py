"""Optional SMTP_SSL (port 465, certificate verified) sender for event summaries.

All connection settings are read from local process environment variables.
The process prints only a short status code; it never prints credentials or
recipient addresses.
"""
import json
import os
import re
import smtplib
import ssl
import sys
from email.message import EmailMessage


def _env(name):
    return os.environ.get(name, "").strip()


def _header(value):
    value = str(value or "")
    if any(ch in value for ch in "\r\n\x00"):
        return ""
    return value.strip()


def _input_payload():
    try:
        raw = sys.stdin.read()
        data = json.loads(raw or "{}")
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    return data


def main():
    payload = _input_payload()
    if payload is None:
        print("ERR:INPUT")
        return 0
    smtp_cfg = payload.get("smtp")
    if not isinstance(smtp_cfg, dict):
        smtp_cfg = {}

    def cfg(key, env_name):
        value = smtp_cfg.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        return _env(env_name)

    host = _header(cfg("host", "OFFERROUTER_SMTP_HOST"))
    user = _header(cfg("user", "OFFERROUTER_SMTP_USER"))
    password = cfg("pass", "OFFERROUTER_SMTP_PASS")
    from_addr = _header(cfg("from", "OFFERROUTER_SMTP_FROM") or user)
    to_raw = cfg("to", "OFFERROUTER_SMTP_TO")
    recipients = [_header(part) for part in re.split(r"[,;]", to_raw) if part.strip()]
    if (
        not host
        or any(ch.isspace() for ch in host)
        or not user
        or not password
        or not from_addr
        or not recipients
        or any(not r or not _header(r) for r in recipients)
        or "@" not in from_addr
        or any("@" not in r for r in recipients)
    ):
        print("ERR:CONFIG")
        return 0

    subject = _header(payload.get("subject", ""))
    body = str(payload.get("body", ""))
    if not subject:
        print("ERR:INPUT")
        return 0
    body = body.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")

    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = from_addr
    message["To"] = ", ".join(recipients)
    message.set_content(body, charset="utf-8")

    # Default context verifies certificate chain and hostname; never disable it.
    context = ssl.create_default_context()
    try:
        with smtplib.SMTP_SSL(host, 465, context=context, timeout=20) as server:
            server.ehlo()
            try:
                server.login(user, password)
            except smtplib.SMTPAuthenticationError:
                print("ERR:AUTH")
                return 0
            except smtplib.SMTPException:
                print("ERR:AUTH")
                return 0
            server.send_message(message, from_addr=from_addr, to_addrs=recipients)
        print("OK")
    except ssl.SSLCertVerificationError:
        print("ERR:CERT")
    except smtplib.SMTPAuthenticationError:
        print("ERR:AUTH")
    except (smtplib.SMTPConnectError, OSError, TimeoutError):
        print("ERR:CONNECT")
    except smtplib.SMTPException:
        print("ERR:SMTP")
    except Exception:
        print("ERR:SMTP")
    return 0


if __name__ == "__main__":
    sys.exit(main())
