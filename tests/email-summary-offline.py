#!/usr/bin/env python3
"""Offline checks for the optional event-summary email sender.

Never connects to a real SMTP server, never uses real credentials, and never
writes production data. It loads the embedded Python sender with fake smtplib
and ssl modules, then statically checks the Rust wiring.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "src-tauri" / "src" / "smtp_summary.py"
EMAIL_RS = ROOT / "src-tauri" / "src" / "email_summary.rs"
NOTIFIER_RS = ROOT / "src-tauri" / "src" / "email_summary" / "notifier.rs"
MAIL_CONFIG_RS = ROOT / "src-tauri" / "src" / "email_summary" / "mail_config.rs"
API_RS = ROOT / "src-tauri" / "src" / "api.rs"
LIB_RS = ROOT / "src-tauri" / "src" / "lib.rs"
DB_RS = ROOT / "src-tauri" / "src" / "db.rs"
PLATFORM_RS = ROOT / "src-tauri" / "src" / "platform_sync.rs"

ENV_KEYS = [
    "OFFERROUTER_SMTP_HOST",
    "OFFERROUTER_SMTP_USER",
    "OFFERROUTER_SMTP_PASS",
    "OFFERROUTER_SMTP_TO",
    "OFFERROUTER_SMTP_FROM",
]


class FakeSSLCertError(Exception):
    pass


class FakeSMTPAuthenticationError(Exception):
    pass


class FakeSMTPConnectError(Exception):
    pass


class FakeSMTPException(Exception):
    pass


class FakeSSL:
    SSLCertVerificationError = FakeSSLCertError

    def __init__(self):
        self.sentinel = object()
        self.contexts = 0

    def create_default_context(self):
        self.contexts += 1
        return self.sentinel


class FakeSMTP:
    instances = []
    mode = "ok"
    sentinel = None

    def __init__(self, host, port, context=None, timeout=None):
        self.host = host
        self.port = port
        self.context = context
        self.timeout = timeout
        self.logged_in = None
        self.sent = None
        self.ehlo_called = False
        FakeSMTP.instances.append(self)
        if FakeSMTP.mode == "connect":
            raise OSError("offline connect failure")

    def __enter__(self):
        if FakeSMTP.mode == "cert":
            raise FakeSSLCertError("offline cert failure")
        return self

    def __exit__(self, *args):
        return False

    def ehlo(self):
        self.ehlo_called = True

    def login(self, user, password):
        if FakeSMTP.mode == "auth":
            raise FakeSMTPAuthenticationError("offline auth failure")
        self.logged_in = (user, password)

    def send_message(self, message, from_addr=None, to_addrs=None):
        self.sent = (message, from_addr, to_addrs)


class FakeSmtplib:
    SMTPAuthenticationError = FakeSMTPAuthenticationError
    SMTPConnectError = FakeSMTPConnectError
    SMTPException = FakeSMTPException

    def __init__(self):
        self.smtp = FakeSMTP

    def SMTP_SSL(self, host, port, context=None, timeout=None):  # noqa: N802
        FakeSMTP.sentinel = self._context
        return FakeSMTP(host, port, context=context, timeout=timeout)


def load_sender():
    spec = importlib.util.spec_from_file_location("smtp_summary_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_main(module, env, payload):
    old_env = {k: os.environ.get(k) for k in ENV_KEYS}
    old_stdin = module.sys.stdin
    old_stdout = module.sys.stdout
    try:
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        for k, v in env.items():
            os.environ[k] = v
        buf_in = io.StringIO(json.dumps(payload, ensure_ascii=False))
        buf_out = io.StringIO()
        module.sys.stdin = buf_in
        module.sys.stdout = buf_out
        rc = module.main()
        return rc, buf_out.getvalue().strip()
    finally:
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        module.sys.stdin = old_stdin
        module.sys.stdout = old_stdout


def check_sender():
    source = SCRIPT.read_text(encoding="utf-8")
    assert "create_default_context" in source
    assert "create_unverified_context" not in source
    assert "SMTP_SSL" in source
    assert "465" in source
    for key in ENV_KEYS:
        assert key in source, key
    module = load_sender()
    fake_ssl = FakeSSL()
    fake_smtplib = FakeSmtplib()
    fake_smtplib._context = fake_ssl.sentinel
    module.ssl = fake_ssl
    module.smtplib = fake_smtplib

    ok_env = {
        "OFFERROUTER_SMTP_HOST": "smtp.example.invalid",
        "OFFERROUTER_SMTP_USER": "sender@example.invalid",
        "OFFERROUTER_SMTP_PASS": "offline-fake-not-a-secret",
        "OFFERROUTER_SMTP_TO": "one@example.invalid; two@example.invalid",
    }
    payload = {"subject": "[OfferRouter] 新沟通动态摘要（1 条）", "body": "虚构摘要正文\n不自动回复"}

    FakeSMTP.instances.clear()
    FakeSMTP.mode = "ok"
    rc, out = run_main(module, {}, payload)
    assert rc == 0 and out == "ERR:CONFIG" and not FakeSMTP.instances

    FakeSMTP.instances.clear()
    FakeSMTP.mode = "ok"
    rc, out = run_main(module, ok_env, payload)
    assert rc == 0 and out == "OK", (rc, out)
    assert fake_ssl.contexts >= 1
    assert len(FakeSMTP.instances) == 1
    conn = FakeSMTP.instances[0]
    assert conn.host == "smtp.example.invalid"
    assert conn.port == 465
    assert conn.timeout == 20
    assert conn.context is fake_ssl.sentinel, "must use verified default SSL context"
    assert conn.ehlo_called and conn.logged_in == ("sender@example.invalid", "offline-fake-not-a-secret")
    msg, from_addr, to_addrs = conn.sent
    assert from_addr == "sender@example.invalid"
    assert to_addrs == ["one@example.invalid", "two@example.invalid"]
    assert "不自动回复" in msg.get_content()
    assert "offline-fake-not-a-secret" not in out

    for mode, expected in [("cert", "ERR:CERT"), ("auth", "ERR:AUTH"), ("connect", "ERR:CONNECT")]:
        FakeSMTP.instances.clear()
        FakeSMTP.mode = mode
        rc, out = run_main(module, ok_env, payload)
        assert rc == 0 and out == expected, (mode, out)
        assert "offline-fake-not-a-secret" not in out
        if mode in ("cert", "connect"):
            assert not FakeSMTP.instances or FakeSMTP.instances[-1].sent is None
        if mode == "auth":
            assert FakeSMTP.instances[-1].sent is None

    FakeSMTP.instances.clear()
    FakeSMTP.mode = "ok"
    rc, out = run_main(module, ok_env, {"subject": "bad\r\nBcc: evil@example.invalid", "body": "x"})
    assert rc == 0 and out == "ERR:INPUT" and not FakeSMTP.instances
    bad_env = dict(ok_env)
    bad_env["OFFERROUTER_SMTP_TO"] = "ok@example.invalid\r\nBcc: evil@example.invalid"
    rc, out = run_main(module, bad_env, payload)
    assert rc == 0 and out == "ERR:CONFIG" and not FakeSMTP.instances

    # Backend settings path: SMTP config + secret arrive over stdin JSON only
    # (no secret in env/argv/output).
    cfg_payload = {
        "subject": "[OfferRouter][ORJobReply7Q92] 邮件通知测试",
        "body": "虚构测试正文\n不自动回复",
        "smtp": {
            "host": "smtp.163.com",
            "user": "fake-sender@example.invalid",
            "pass": "offline-cfg-fake-not-a-secret",
            "to": "fake-to@example.invalid",
            "from": "fake-sender@example.invalid",
        },
    }
    FakeSMTP.instances.clear()
    FakeSMTP.mode = "ok"
    rc, out = run_main(module, {}, cfg_payload)
    assert rc == 0 and out == "OK", (rc, out)
    conn = FakeSMTP.instances[-1]
    assert conn.host == "smtp.163.com" and conn.port == 465
    assert conn.logged_in == ("fake-sender@example.invalid", "offline-cfg-fake-not-a-secret")
    assert conn.sent[2] == ["fake-to@example.invalid"]
    assert "offline-cfg-fake-not-a-secret" not in out
    print("   PASS: Python SMTP_SSL 465 verified context, env/stdin config, error codes, injection guard")


def check_rust_wiring():
    email = EMAIL_RS.read_text(encoding="utf-8")
    notifier = NOTIFIER_RS.read_text(encoding="utf-8")
    mail_config = MAIL_CONFIG_RS.read_text(encoding="utf-8")
    api = API_RS.read_text(encoding="utf-8")
    lib = LIB_RS.read_text(encoding="utf-8")
    db = DB_RS.read_text(encoding="utf-8")
    platform = PLATFORM_RS.read_text(encoding="utf-8")
    for name in ("OFFERROUTER_SMTP_HOST", "OFFERROUTER_SMTP_USER", "OFFERROUTER_SMTP_PASS", "OFFERROUTER_SMTP_TO", "OFFERROUTER_SMTP_FROM"):
        assert name in email, name
    assert "NEW_REPLY" in email and "INTERVIEW_INVITE" in email
    assert "pub mod notifier;" in email and "pub mod mail_config;" in email
    assert "notifier::trigger_with_arc" in email and "notifier::status_payload" in email
    for needle in (
        'SMTP_HOST: &str = "smtp.163.com"',
        "OfferRouterMail.dpapi.v1",
        "OfferRouterMail",
        "smtp_pass.dpapi",
        "load_secret_from_path",
        "save_secret_to_path",
    ):
        assert needle in mail_config, needle
    assert "api/settings/email/secret" in api and "api/settings/email/test" in api
    assert "state.is_desktop_mode()" in api
    for token in ("ORJobInvite7Q92", "ORJobContact7Q92", "ORJobReply7Q92", "ORJobDaily7Q92"):
        assert token in notifier, token
    assert "std::thread::Builder::new" in notifier
    assert "tick_with_sender" in notifier and "dispatch_outbox" in notifier
    assert "email_notify_state.db" in notifier and "email_daily_time" in notifier
    assert "chat_messages" not in email
    assert "SELECT" not in email.split("#[cfg(test)]")[0]
    assert "MAX_BODY_CHARS" in email and "sanitize_text" in email
    assert "event_email_log" in db and "event_id INTEGER PRIMARY KEY" in db
    assert "insert_sync_event_with_id" in db and "claim_event_email" in db
    assert 'evt["id"] = json!(id)' in platform
    assert "pub mod email_summary;" in lib and "state.mark_desktop_mode();" in lib
    assert 'desktop_mode: AtomicBool::new(false)' in api
    assert "state.is_desktop_mode()" in api and "crate::email_summary::trigger_after_sync" in api
    assert '"email_summary": crate::email_summary::status_payload(&state.db)' in api
    # Hook must only consume newly inserted events returned by reconcile, never list history.
    assert "reconcile_platform_items(&state.db" in api and 'rec\n            .get("newEvents")' in api
    assert "sync_events" not in email.split("#[cfg(test)]")[0]
    print("   PASS: Rust desktop-only trigger, isolated state ledger, token/wiring checks")


def main():
    try:
        check_sender()
        check_rust_wiring()
    except Exception as exc:
        import traceback
        traceback.print_exc()
        print(f"FAILED: {exc}")
        return 1
    print("ALL EMAIL SUMMARY OFFLINE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
