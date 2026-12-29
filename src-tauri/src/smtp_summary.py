"""Receive the resolved configuration over stdin only. Print fixed status codes."""
import base64
import ipaddress
import socket
import json
import os
import re
import smtplib
import ssl
import sys
from email.message import EmailMessage


def _decrypt(raw):
    if os.name != "nt":
        return raw
    import ctypes as ct

    class Blob(ct.Structure):
        _fields_ = [("size", ct.c_uint32), ("data", ct.c_void_p)]

    def blob(data):
        return Blob(len(data), ct.cast(ct.c_char_p(data), ct.c_void_p))

    encrypted = blob(base64.b64decode(raw, validate=True))
    entropy = blob(b"OfferRouterMail.dpapi.v1")
    clear = Blob()
    if not ct.windll.crypt32.CryptUnprotectData(ct.byref(encrypted), None, ct.byref(entropy),
                                               None, None, 1, ct.byref(clear)):
        raise ValueError()
    try:
        return ct.string_at(clear.data, clear.size)
    finally:
        ct.memset(clear.data, 0, clear.size)
        ct.windll.kernel32.LocalFree(ct.c_void_p(clear.data))


def public_addresses(host, port):
    if (len(host) > 253 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host)
            or host.split(".")[-1] in ("local", "internal", "lan", "localhost", "invalid", "test", "home", "arpa")
            or "localhost" in host.split(".")):
        raise ValueError()
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not addresses:
        raise ValueError()
    for _, _, _, _, addr in addresses:
        ip = ipaddress.ip_address(addr[0])
        if (not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_loopback
                or ip.is_link_local or ip.is_unspecified or getattr(ip, "ipv4_mapped", None)
                or getattr(ip, "sixtofour", None) or getattr(ip, "teredo", None)):
            raise ValueError()
    return addresses


def connect_public(host, port, timeout):
    # Connect directly to the checked sockaddr. No second DNS lookup.
    for family, kind, proto, _, address in public_addresses(host, port):
        sock = socket.socket(family, kind, proto)
        try:
            sock.settimeout(timeout)
            sock.connect(address)
            return sock
        except OSError:
            sock.close()
    raise OSError()


class PublicSMTP(smtplib.SMTP):
    def _get_socket(self, host, port, timeout):
        return connect_public(host, port, timeout)


class PublicSMTPSSL(smtplib.SMTP_SSL):
    def _get_socket(self, host, port, timeout):
        sock = connect_public(host, port, timeout)
        try:
            return self.context.wrap_socket(sock, server_hostname=host)
        except Exception:
            sock.close()
            raise


def _header(value):
    value = str(value or "")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return ""
    return value.strip()


def _escape_html(raw):
    return (str(raw).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&#39;"))


def build_html_alternative(body, subject=""):
    sections = []
    list_open = False
    paragraph = []

    def flush_paragraph():
        nonlocal paragraph
        text = " ".join(part.strip() for part in paragraph if part.strip())
        paragraph = []
        if not text:
            return
        if list_open:
            sections.append("</ul>")
        sections.append(
            '<p style="margin:0 0 12px;line-height:1.65;color:#1f2937">'
            + _escape_html(text) + "</p>")

    for line in str(body or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        trimmed = line.strip()
        if not trimmed:
            flush_paragraph()
            continue
        if trimmed.startswith("----"):
            flush_paragraph()
            sections.append('<hr style="border:0;border-top:1px solid #e5e7eb;margin:16px 0">')
            continue
        if len(trimmed) > 2 and trimmed[0].isdigit() and (". " in trimmed or "、" in trimmed):
            if not list_open:
                flush_paragraph()
                sections.append('<ul style="margin:0 0 12px;padding-left:20px;color:#1f2937;line-height:1.65">')
                list_open = True
            sections.append('<li style="margin:0 0 6px">' + _escape_html(trimmed) + "</li>")
            continue
        if list_open:
            sections.append("</ul>")
            list_open = False
        paragraph.append(trimmed)
    flush_paragraph()
    if list_open:
        sections.append("</ul>")
    safe_subject = _escape_html(subject or "OfferRouter 通知")
    return ("<!doctype html><html><body style=\"margin:0;padding:20px;background:#f8fafc;"
            "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif\">"
            "<div style=\"max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;"
            "border-radius:10px;padding:22px\">"
            "<h2 style=\"font-size:18px;margin:0 0 16px;color:#0f172a\">" + safe_subject + "</h2>"
            + "".join(sections) +
            "<div style=\"margin-top:18px;font-size:12px;color:#94a3b8\">"
            "本邮件仅发送脱敏摘要，完整聊天仅保存在本地 OfferRouter；不会自动回复。</div>"
            "</div></body></html>")


def _input_payload():
    try:
        raw = _decrypt(sys.stdin.buffer.read())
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

    host = _header(smtp_cfg.get("host"))
    port = smtp_cfg.get("port", 465)
    security = smtp_cfg.get("security", "ssl")
    user = _header(smtp_cfg.get("user"))
    password = smtp_cfg.get("pass")
    from_addr = _header(smtp_cfg.get("from") or user)
    to_raw = _header(smtp_cfg.get("to"))
    recipients = [_header(part) for part in re.split(r"[,;]", to_raw) if part.strip()]
    if (
        not host or host != smtp_cfg.get("host")
        or (port, security) not in ((465, "ssl"), (587, "starttls"))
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
    message.add_alternative(build_html_alternative(body, subject), subtype="html")

    # Default context verifies certificate chain and hostname; never disable it.
    context = ssl.create_default_context()
    try:
        client = (PublicSMTPSSL(host, port, context=context, timeout=20) if security == "ssl"
                  else PublicSMTP(host, port, timeout=20))
        with client as server:
            if security == "starttls":
                server.ehlo()
                server.starttls(context=context)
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
    try:
        sys.exit(main())
    except Exception:
        print("ERR:CONFIG")
