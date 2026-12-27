import json
import os
import pathlib
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "packages" / "sdk-python" / "src"))

KEY = "sk-canary1"
OK = (200, {"data": {"id": "p1"}}, {})
AFTER_0 = {"retry-after": "0"}
HUGE = (200, "a" * (8 * 1024 * 1024 + 1), {})


def refusal(status, reason=None, headers=None):
    error = {"code": "refused", "message": "no", "requestId": "r-1"}
    if reason:
        error["details"] = {"reason": reason}
    return (status, {"error": error}, headers or {})


IN_FLIGHT = refusal(409, "idempotency_key_in_flight", AFTER_0)
CONSUMED = refusal(409, "idempotency_key_consumed")


class Recorder:
    """A local server that answers with the replies in order; the last one repeats."""

    def __init__(self, case, *replies, context=None):
        self.seen = []
        recorder = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self):
                length = int(self.headers.get("content-length") or 0)
                recorder.seen.append((self.command, self.path, self.headers, self.rfile.read(length)))
                recorder.send(self, replies[min(len(recorder.seen), len(replies)) - 1] if replies else OK)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = reply

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        if context:
            self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        case.addCleanup(self.server.server_close)
        case.addCleanup(self.server.shutdown)

    def send(self, handler, reply):
        handler.close_connection = True
        if reply == "drop":
            return
        if reply == "hang":
            time.sleep(1.5)
            return
        if reply == "late":
            time.sleep(0.6)
            reply = OK
        if reply in ("drip", "cut chunked"):
            self.stream(handler, reply)
            return
        status, body, headers = (201, '{"data"', {"content-length": "100"}) if reply == "cut" else reply
        data = b"" if body is None else (body if isinstance(body, str) else json.dumps(body)).encode()
        try:
            handler.send_response(status)
            headers = {"content-type": "application/json", "content-length": str(len(data)), **headers}
            for name, value in headers.items():
                handler.send_header(name, value)
            handler.end_headers()
            handler.wfile.write(data)
        except OSError:
            pass

    def stream(self, handler, reply):
        """An answer that never finishes: one byte at a time, or chunks without the last one."""
        try:
            handler.protocol_version = "HTTP/1.1"
            handler.send_response(201)
            handler.send_header("content-type", "application/json")
            if reply == "cut chunked":
                handler.send_header("transfer-encoding", "chunked")
                handler.end_headers()
                handler.wfile.write(b'7\r\n{"data"\r\n')
                return
            handler.send_header("content-length", "1000")
            handler.end_headers()
            for _ in range(60):
                handler.wfile.write(b" ")
                handler.wfile.flush()
                time.sleep(0.1)
        except OSError:
            pass

    def keys(self):
        return {headers.get("idempotency-key") for _, _, headers, _ in self.seen}


def client(server, api_key=KEY, **options):
    from shoutory import Shoutory

    return Shoutory(server=server, api_key=api_key, **options)


def call(made, name, **given):
    return getattr(made, name)(**given)


def create(made, **given):
    return call(made, "create_post", workspace_id="w1", body={"variants": []}, **given)


def every_text(value):
    texts = [str(value), repr(value), repr(getattr(value, "__dict__", None))]
    if isinstance(value, BaseException):
        texts += traceback.format_exception(value)
    return "\n".join(texts)


class Case(unittest.TestCase):
    def failure(self, run):
        from shoutory import ShoutoryError

        with self.assertRaises(ShoutoryError) as caught:
            run()
        return caught.exception


class KeyNeverShown(Case):
    def test_not_in_errors_or_the_client(self):
        replies = [refusal(401), refusal(500), (302, None, {"location": "/x"}), "drop", "hang", (201, "<html>", {})]
        for reply in replies:
            with self.subTest(reply=str(reply)):
                server = Recorder(self, reply)
                made = client(server.url, timeout=0.5)
                error = self.failure(lambda: create(made))
                self.assertTrue(server.seen)
                self.assertNotIn("canary", every_text(error))
                self.assertNotIn("canary", every_text(made))

    def test_a_key_that_is_not_visible_ascii_is_refused_without_repeating_it(self):
        client("http://127.0.0.1:9")
        for key in ["sk-canary\n1", "sk-canary1\n", "sk-canaryé"]:
            with self.subTest(key=repr(key)):
                with self.assertRaises(Exception) as caught:
                    client("http://127.0.0.1:9", api_key=key)
                self.assertNotIn("canary", every_text(caught.exception))

    def test_an_idempotency_key_with_a_newline_sends_nothing(self):
        server = Recorder(self)
        made = client(server.url)
        with self.assertRaises(Exception):
            create(made, idempotency_key="a\nb")
        self.assertEqual(server.seen, [])


def library_locals(error):
    """What a tool that records frame variables sees in the library's own frames."""
    told = traceback.TracebackException.from_exception(error, capture_locals=True)
    package = os.path.join("src", "shoutory", "")
    return "\n".join(f"{frame.name} {frame.locals}" for frame in told.stack if package in frame.filename)


class FrameVariables(Case):
    def secrets_in(self, run):
        from shoutory import ShoutoryError

        # `assertRaises` would drop the traceback.
        try:
            run()
            self.fail("the call did not fail")
        except ShoutoryError as error:
            seen = library_locals(error)
        self.assertTrue(seen, "no frame of the library in the traceback")
        return [secret for secret in ("canary", "s3cr3t1", "v-hush1") if secret in seen]

    def test_hold_no_key_after_a_refused_or_a_lost_answer(self):
        for reply in [refusal(401), "drop"]:
            with self.subTest(reply=str(reply)):
                made = client(Recorder(self, reply).url)
                run = lambda: made.update_post(workspace_id="w1", post_id="p1", if_match="1", body={})
                self.assertEqual(self.secrets_in(run), [])

    def test_hold_no_key_after_a_key_is_refused(self):
        self.assertEqual(self.secrets_in(lambda: client("http://127.0.0.1:9", api_key="sk-canary 1")), [])

    def test_hold_no_signature_after_an_upload_error(self):
        storage = Recorder(self, (403, "denied", {}))
        made = client(Recorder(self).url)
        signed = f"{storage.url}/a?sig=s3cr3t1"
        rows = [
            ("refused by the store", signed, {"x-listed": "v-hush1"}),
            ("a header that cannot be sent", signed, {"x-listed": "v-hush1\n"}),
            ("an address that is not one", "ftp://store.example.test/a?sig=s3cr3t1", {"x-listed": "v-hush1"}),
        ]
        for name, url, headers in rows:
            with self.subTest(row=name):
                run = lambda: made.upload({"url": url, "headers": headers}, b"\x01")
                self.assertEqual(self.secrets_in(run), [])


class WhereTheKeyMayGo(Case):
    def test_a_redirect_to_another_host_is_not_followed(self):
        other = Recorder(self)
        server = Recorder(self, (302, None, {"location": f"{other.url}/api/v1/me"}))
        error = self.failure(lambda: client(server.url).get_me())
        self.assertEqual((error.status, len(server.seen), other.seen), (302, 1, []))

    def test_plain_http_is_for_this_machine_only(self):
        client("http://localhost:9")
        client("http://127.0.0.1:9")
        with self.assertRaisesRegex(Exception, "https"):
            client("http://shoutory.example.test")

    def test_an_upload_to_another_host_never_carries_the_key(self):
        storage = Recorder(self, (200, None, {}))
        target = {"url": f"{storage.url}/bucket/a?sig=1", "headers": {"x-listed": "yes"}}
        client(Recorder(self).url).upload(target, b"\x01\x02\x03")
        _, _, headers, body = storage.seen[0]
        self.assertEqual((headers.get("x-listed"), headers.get("authorization"), body), ("yes", None, b"\x01\x02\x03"))

    def test_an_upload_to_its_own_server_carries_the_key(self):
        server = Recorder(self, (200, None, {}))
        client(server.url).upload({"url": "/api/v1/upload", "headers": {}}, b"\x01")
        self.assertEqual(server.seen[0][2].get("authorization"), f"Bearer {KEY}")

    def test_no_plain_http_upload_when_the_server_is_https(self):
        storage = Recorder(self)
        made = client("https://shoutory.example.test")
        with self.assertRaises(Exception):
            made.upload({"url": f"{storage.url}/a", "headers": {}}, b"\x01")
        self.assertEqual(storage.seen, [])

    def test_a_dot_or_empty_path_value_sends_nothing(self):
        server = Recorder(self)
        made = client(server.url)
        for value in ["", ".", ".."]:
            with self.subTest(value=value):
                with self.assertRaises(Exception):
                    made.get_post(workspace_id="w1", post_id=value)
        self.assertEqual(server.seen, [])

    def test_a_path_value_stays_one_segment(self):
        for value in ["a/b", "a?b", "a#b", "%2e%2e", "%2E%2E"]:
            with self.subTest(value=value):
                server = Recorder(self)
                client(server.url).get_post(workspace_id="w1", post_id=value)
                quoted = urllib.parse.quote(value, safe="")
                self.assertEqual(server.seen[0][1], f"/api/v1/workspaces/w1/posts/{quoted}")

    def test_a_server_that_is_not_a_plain_origin_is_refused(self):
        client("http://127.0.0.1:9")
        servers = [
            "http://127.0.0.1:9/api",
            "http://127.0.0.1:9?a=1",
            "http://user:hunter22@127.0.0.1:9",
            "http://localhost.example.test",
            "http://127.0.0.1.example.test",
        ]
        for server in servers:
            with self.subTest(server=server):
                with self.assertRaises(Exception) as caught:
                    client(server)
                self.assertNotIn("hunter22", every_text(caught.exception))

    def test_a_localhost_call_goes_past_the_proxy(self):
        proxy = Recorder(self)
        server = Recorder(self)
        old = {name: os.environ.pop(name, None) for name in ("http_proxy", "no_proxy", "NO_PROXY")}
        self.addCleanup(lambda: os.environ.update({k: v for k, v in old.items() if v is not None}))
        self.addCleanup(os.environ.pop, "http_proxy", None)
        os.environ["http_proxy"] = proxy.url
        client(server.url).get_me()
        self.assertEqual((len(server.seen), proxy.seen), (1, []))


class WhatAMethodTakes(Case):
    def test_no_body_where_the_method_has_one_sends_nothing(self):
        server = Recorder(self)
        made = client(server.url)
        error = self.failure(lambda: made.delete_post(workspace_id="w1", post_id="p1", if_match="1", body=None))
        self.assertIn("body", error.message)
        self.assertEqual((error.outcome, server.seen), ("none", []))


class TheExpectedVersion(Case):
    def update(self, made, version):
        return made.update_post(workspace_id="w1", post_id="p1", if_match=version, body={})

    def test_text_and_whole_numbers_are_sent_quoted(self):
        for version, header in [(0, '"0"'), (12, '"12"'), ("0198-ab", '"0198-ab"')]:
            with self.subTest(version=version):
                server = Recorder(self)
                self.update(client(server.url), version)
                self.assertEqual(server.seen[0][2].get("if-match"), header)

    def test_anything_else_is_refused_before_sending(self):
        for version in [-1, 1.5, True, "7\n", "", None]:
            with self.subTest(version=repr(version)):
                server = Recorder(self)
                made = client(server.url)
                error = self.failure(lambda: self.update(made, version))
                self.assertIn("if_match", error.message)
                self.assertEqual((error.outcome, server.seen), ("none", []))


class WhatARefusalSaysToDoNext(Case):
    def test_the_next_step_and_the_page(self):
        page = "https://example.test/w/w1/channels"
        rows = [
            ("both", {"next_step": "Do this.", "fix_url": page}, ("Do this.", page)),
            ("no page", {"next_step": "Do this.", "fix_url": None}, ("Do this.", None)),
            ("an older server", {}, (None, None)),
        ]
        for name, fields, expected in rows:
            with self.subTest(row=name):
                server = Recorder(self, (409, {"error": {"code": "conflict", "message": "no", **fields}}, {}))
                error = self.failure(lambda: create(client(server.url)))
                self.assertEqual((error.next_step, error.fix_url), expected)


class WhatAnUploadErrorSaysWasDone(Case):
    def outcome(self, url, headers=None):
        made = client(Recorder(self).url)
        return self.failure(lambda: made.upload({"url": url, "headers": headers or {}}, b"\x01")).outcome

    def test_of_a_file_that_was_sent(self):
        rows = [
            ("a 403", (403, "denied", {}), "none"),
            ("a redirect", (307, None, {"location": "/elsewhere"}), "unknown"),
            ("a 500", (500, None, {}), "unknown"),
            ("a lost answer", "drop", "unknown"),
        ]
        for name, reply, outcome in rows:
            with self.subTest(row=name):
                self.assertEqual(self.outcome(f"{Recorder(self, reply).url}/a"), outcome)

    def test_of_a_file_that_was_never_sent(self):
        with socket.create_server(("127.0.0.1", 0)) as closed:
            port = closed.getsockname()[1]
        rows = [
            ("a refused connection", f"http://127.0.0.1:{port}/a", {}),
            ("an address it may not send to", "ftp://store.example.test/a", {}),
            ("a header that cannot be sent", "/api/v1/upload", {"x-listed": "a\nb"}),
        ]
        for name, url, headers in rows:
            with self.subTest(row=name):
                self.assertEqual(self.outcome(url, headers), "none")


class WhatTheClientRefusesToTake(Case):
    LIMITS = [0, -5, float("nan"), float("inf"), "5", True, 2_147_483.648, 1e300]

    def test_a_key_that_is_not_text(self):
        for key in [None, b"sk-canary1", 12345]:
            with self.subTest(key=type(key).__name__):
                error = self.failure(lambda: client("http://127.0.0.1:9", api_key=key))
                self.assertEqual(error.message, "the API key must be visible ASCII with no space")

    def test_an_idempotency_key_that_is_not_one_as_a_write_not_done(self):
        server = Recorder(self)
        made = client(server.url)
        for key in ["a b", 7]:
            with self.subTest(key=key):
                error = self.failure(lambda: create(made, idempotency_key=key))
                self.assertEqual((error.outcome, server.seen), ("none", []))

    def test_a_time_limit_for_the_client(self):
        for limit in self.LIMITS:
            with self.subTest(limit=repr(limit)):
                error = self.failure(lambda: client("http://127.0.0.1:9", timeout=limit))
                self.assertIn("timeout", error.message)

    def test_a_time_limit_for_one_call(self):
        server = Recorder(self)
        made = client(server.url)
        for limit in self.LIMITS:
            with self.subTest(limit=repr(limit)):
                error = self.failure(lambda: create(made, timeout=limit))
                self.assertEqual((error.outcome, server.seen), ("none", []))


class TheServersName(Case):
    def sent_by(self, server, url):
        """The request an upload would make, taken where it would be sent."""
        from shoutory import _transport

        made = client(server)
        with mock.patch.object(_transport, "_attempt", return_value=_transport._Answer(200, None, b"")) as attempt:
            made.upload({"url": url, "headers": {}}, b"\x01")
        return attempt.call_args.args[0]

    def test_a_default_port_is_the_same_server(self):
        rows = [
            ("https://social.example.test:443", "https://social.example.test/a"),
            ("https://social.example.test", "https://social.example.test:443/a"),
            ("http://localhost:80", "http://localhost/a"),
        ]
        for server, url in rows:
            with self.subTest(server=server, url=url):
                self.assertIsNotNone(self.sent_by(server, url).bearer)

    def test_a_host_with_an_underscore_is_taken(self):
        client("https://social_app.example.test")


class TheServersCertificate(Case):
    def serve(self):
        """An https server whose certificate, made now, names localhost and is signed by an authority of its own."""
        folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)

        def openssl(*args):
            subprocess.run(["openssl", *args], cwd=folder, check=True, capture_output=True)

        new_key = ["-newkey", "rsa:2048", "-nodes"]
        (folder / "leaf.ext").write_text("subjectAltName=DNS:localhost\n")
        openssl("req", "-x509", *new_key, "-keyout", "ca.key", "-out", "ca.pem", "-days", "2",
                "-subj", "/CN=sdk-test-ca", "-addext", "keyUsage=critical,keyCertSign")  # fmt: skip
        openssl("req", *new_key, "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=localhost")
        openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
                "-CAcreateserial", "-days", "2", "-extfile", "leaf.ext", "-out", "leaf.pem")  # fmt: skip
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(folder / "leaf.pem", folder / "leaf.key")
        server = Recorder(self, OK, context=context)
        return server, f"https://localhost:{server.server.server_port}", str(folder / "ca.pem")

    def test_a_call_completes_when_the_authority_is_trusted(self):
        server, url, authority = self.serve()
        with mock.patch.dict(os.environ, {"SSL_CERT_FILE": authority}):
            answer = client(url).get_me()
        self.assertEqual((answer, len(server.seen)), (OK[1], 1))

    def test_nothing_is_sent_to_a_certificate_that_is_not_trusted(self):
        server, url, _ = self.serve()
        error = self.failure(lambda: create(client(url)))
        self.assertEqual(server.seen, [])
        self.assertIsNotNone(error.outcome)


class Uploads(Case):
    def upload(self, server, url, headers=None):
        client(server).upload({"url": url, "headers": headers or {}}, b"\x01")

    def test_no_redirect_is_followed(self):
        for own_server in (True, False):
            with self.subTest(own_server=own_server):
                other = Recorder(self, (200, None, {}))
                first = Recorder(self, (307, None, {"location": f"{other.url}/b"}))
                server = first if own_server else Recorder(self)
                self.failure(lambda: self.upload(server.url, f"{first.url}/a"))
                self.assertEqual((len(first.seen), other.seen), (1, []))

    def test_a_lost_answer_is_not_repeated(self):
        storage = Recorder(self, "drop")
        server = Recorder(self)
        self.failure(lambda: self.upload(server.url, f"{storage.url}/a"))
        self.assertEqual(len(storage.seen), 1)

    def test_an_error_holds_neither_the_signature_nor_a_listed_header(self):
        for reply in [(403, "denied", {}), (302, None, {"location": "/elsewhere"}), "drop"]:
            with self.subTest(reply=str(reply)):
                storage = Recorder(self, reply)
                server = Recorder(self)
                url = f"{storage.url}/a?sig=s3cr3t1"
                error = self.failure(lambda: self.upload(server.url, url, {"x-listed": "v-hush1"}))
                self.assertEqual(len(storage.seen), 1)
                self.assertNotIn("s3cr3t1", every_text(error))
                self.assertNotIn("v-hush1", every_text(error))

    def test_a_target_naming_another_host_without_a_scheme_gets_no_key(self):
        storage = Recorder(self, (200, None, {}))
        self.upload(Recorder(self).url, storage.url.removeprefix("http:") + "/a")
        self.assertIsNone(storage.seen[0][2].get("authorization"))


# name, method, replies, calls, outcome (None: not asserted)
ROWS = [
    ("429 twice", "create", [refusal(429, headers=AFTER_0)] * 2 + [OK], 3, None),
    ("429 on an unkeyed write", "update", [refusal(429, headers=AFTER_0), OK], 2, None),
    ("429 three times", "create", [refusal(429, headers=AFTER_0)], 3, "none"),
    ("429 without Retry-After", "create", [refusal(429)], 1, "none"),
    ("429 with a fraction", "create", [refusal(429, headers={"retry-after": "1.5"})], 1, "none"),
    ("429 above the cap", "create", [refusal(429, headers={"retry-after": "61"})], 1, "none"),
    ("409 with Retry-After", "create", [IN_FLIGHT, OK], 2, None),
    ("409 without Retry-After", "create", [refusal(409, "version_conflict")], 1, "none"),
    ("400", "create", [refusal(400)], 1, "none"),
    ("a redirect", "create", [(302, None, {"location": "/x"})], 1, "none"),
    ("lost, then a 400", "create", ["drop", refusal(400)], 2, "unknown"),
    ("in flight until the end", "create", [IN_FLIGHT], 3, "unknown"),
    ("a split route in flight until the end", "create", [refusal(409, "in_flight", AFTER_0)], 3, "unknown"),
    ("429 with a date", "create", [refusal(429, headers={"retry-after": "Wed, 23 Dec 2026 10:00:00 GMT"})], 1, "none"),
    ("a cut chunked answer every time", "create", ["cut chunked"], 3, "unknown"),
    ("500", "create", [refusal(500)], 1, "unknown"),
    ("502", "create", [refusal(502)], 1, "unknown"),
    ("503 with Retry-After", "create", [refusal(503, headers=AFTER_0)], 1, "unknown"),
    ("504", "create", [refusal(504)], 1, "unknown"),
    ("a dropped read", "read", ["drop", OK], 2, None),
    ("a cut keyed write", "create", ["cut", OK], 2, None),
    ("a timed out keyed write", "create", ["hang", OK], 2, None),
    ("a dropped unkeyed write", "update", ["drop"], 1, "unknown"),
    ("a 201 cut every time", "create", ["cut"], 3, "unknown"),
    ("lost, then in flight twice", "create", ["drop", IN_FLIGHT, IN_FLIGHT], 3, "unknown"),
    ("lost, then consumed", "create", ["drop", CONSUMED], 2, "unknown"),
    ("consumed alone", "create", [CONSUMED], 1, "unknown"),
    ("a 201 that is not JSON", "create", [(201, "<html>", {})], 1, "unknown"),
    ("an answer over 8 MiB", "create", [HUGE], 1, "unknown"),
    ("an error body over 8 MiB", "create", [(400,) + HUGE[1:]], 1, "unknown"),
]


def run_row(made, method):
    if method == "create":
        return create(made)
    if method == "read":
        return made.get_post(workspace_id="w1", post_id="p1")
    return made.update_post(workspace_id="w1", post_id="p1", if_match="1", body={"variants": []})


class TheTimeLimit(Case):
    def test_the_limit_of_one_call_replaces_the_clients(self):
        made = client(Recorder(self, "hang").url)
        started = time.monotonic()
        post = {"workspace_id": "w1", "post_id": "p1", "if_match": "1", "body": {}}
        error = self.failure(lambda: made.update_post(**post, timeout=0.3))
        self.assertLess(time.monotonic() - started, 1.2)
        self.assertEqual(error.outcome, "unknown")

    def test_an_import_waits_past_the_clients_limit_unless_the_call_gives_one(self):
        server = Recorder(self, "late")
        made = client(server.url, timeout=0.2)
        given = {"workspace_id": "w1", "body": {"url": "https://example.test/a.png"}}
        made.import_media(**given)
        self.assertEqual(len(server.seen), 1)
        error = self.failure(lambda: made.import_media(**given, timeout=0.2))
        self.assertEqual(error.outcome, "unknown")

    def test_a_connection_made_after_the_limit_sends_nothing(self):
        server = Recorder(self)
        made = client(server.url, timeout=0.2)
        connect = socket.create_connection

        def slow(*args, **options):
            time.sleep(0.5)
            return connect(*args, **options)

        with mock.patch("socket.create_connection", slow):
            error = self.failure(lambda: create(made))
        time.sleep(0.2)
        self.assertEqual((server.seen, error.outcome), ([], "none"))

    def test_headers_that_drip_end_at_the_limit(self):
        with socket.create_server(("127.0.0.1", 0)) as listening:
            threading.Thread(target=drip_headers, args=(listening,), daemon=True).start()
            made = client(f"http://127.0.0.1:{listening.getsockname()[1]}", timeout=0.5)
            started = time.monotonic()
            error = self.failure(lambda: made.update_post(workspace_id="w1", post_id="p1", if_match="1", body={}))
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(error.outcome, "unknown")


def drip_headers(listening):
    """A status line, then one header byte at a time for six seconds: every read succeeds."""
    connection, _ = listening.accept()
    with connection:
        try:
            connection.recv(65536)
            connection.sendall(b"HTTP/1.1 200 OK\r\nx-slow: ")
            for _ in range(60):
                connection.sendall(b"a")
                time.sleep(0.1)
        except OSError:
            pass


class Retries(Case):
    def test_the_retry_list(self):
        for name, method, replies, calls, outcome in ROWS:
            with self.subTest(row=name):
                server = Recorder(self, *replies)
                made = client(server.url, timeout=0.5)
                if replies[-1] == OK:
                    self.assertEqual(run_row(made, method), OK[1])
                else:
                    error = self.failure(lambda: run_row(made, method))
                    if outcome:
                        self.assertEqual(error.outcome, outcome)
                    if method == "create":
                        self.assertEqual(error.idempotency_key, server.seen[0][2].get("idempotency-key"))
                self.assertEqual((len(server.seen), len(server.keys())), (calls, 1))

    def test_one_then_two_seconds_with_the_same_key(self):
        server = Recorder(self, "drop")
        made = client(server.url)
        started = time.monotonic()
        error = self.failure(lambda: create(made, idempotency_key="mine-1"))
        self.assertGreaterEqual(time.monotonic() - started, 2.9)
        self.assertEqual((server.keys(), error.idempotency_key, error.outcome), ({"mine-1"}, "mine-1", "unknown"))

    def test_a_refused_connection_did_nothing(self):
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        error = self.failure(lambda: create(client(f"http://127.0.0.1:{port}")))
        self.assertEqual(error.outcome, "none")
        self.assertIsNotNone(error.idempotency_key)

    def test_a_dripping_answer_ends_at_the_limit_of_the_whole_attempt(self):
        server = Recorder(self, "drip")
        made = client(server.url, timeout=0.5)
        started = time.monotonic()
        error = self.failure(lambda: create(made))
        self.assertLess(time.monotonic() - started, 8)
        self.assertEqual((len(server.seen), error.outcome), (3, "unknown"))

    def test_a_name_that_cannot_be_looked_up_did_nothing(self):
        error = self.failure(lambda: create(client("https://nothing.invalid")))
        self.assertEqual(error.outcome, "none")

    def test_the_server_refusal_is_carried(self):
        server = Recorder(self, refusal(422, "too_long"))
        error = self.failure(lambda: create(client(server.url)))
        self.assertEqual(
            (error.status, error.code, error.message, error.request_id, error.details),
            (422, "refused", "no", "r-1", {"reason": "too_long"}),
        )


DOCUMENT = json.loads((ROOT / "apps" / "api" / "openapi" / "v1.json").read_text(encoding="utf-8"))
BINARY = re.compile(r"/(original|parts/\{number\})$")
OPERATIONS = [
    (path, method.upper(), operation)
    for path, item in DOCUMENT["paths"].items()
    for method, operation in item.items()
    if not (method == "put" and BINARY.search(path))
]


def scalar(kind, schema, label):
    if kind in ("integer", "number"):
        return max(schema.get("minimum", 0), len(label) + 1)
    if kind == "boolean":
        return True
    return "2027-01-02T03:04:05Z" if schema.get("format") == "date-time" else f"v-{label}"


def sample(schema, label):
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return next(value for value in schema["enum"] if value is not None)
    choices = schema.get("anyOf") or schema.get("oneOf")
    if choices:
        return sample(next(one for one in choices if one.get("type") != "null"), label)
    kinds = schema.get("type")
    kind = next((one for one in kinds if one != "null"), None) if isinstance(kinds, list) else kinds
    if kind == "array":
        return [sample(schema.get("items", {}), f"{label}-0")]
    if kind != "object" and "properties" not in schema:
        return scalar(kind, schema, label)
    properties = schema.get("properties", {})
    if not properties:
        return {"extra": f"v-{label}"}
    return {name: sample(one, f"{label}-{name}") for name, one in properties.items()}


def request_of(path, operation):
    given, query, url, keyed = {}, {}, path, False
    for parameter in operation.get("parameters", []):
        name, place = parameter["name"], parameter["in"]
        if name == "Idempotency-Key":
            keyed, given["idempotency_key"] = True, "key-1"
            continue
        if name == "If-Match":
            given["if_match"] = "7"
            continue
        given[name] = sample(parameter["schema"], name)
        if place == "path":
            url = url.replace("{%s}" % name, str(given[name]))
        if place == "query":
            query[name] = [str(given[name])]
    content = operation.get("requestBody", {}).get("content", {}).get("application/json")
    if content:
        given["body"] = sample(content["schema"], "body")
    return given, url, query, keyed


class EveryOperation(Case):
    def test_each_sends_what_was_given_and_answers_each_2xx(self):
        for path, method, operation in OPERATIONS:
            with self.subTest(operation=f"{method} {path}"):
                self.assertIn("operationId", operation)
                name = re.sub(r"(?<!^)(?=[A-Z])", "_", operation["operationId"]).lower()
                for code in [code for code in operation["responses"] if code.startswith("2")]:
                    self.check(path, method, operation, name, int(code))

    def check(self, path, method, operation, name, status):
        answer = None if status == 204 else {"data": {"marker": status}, "meta": {"next_cursor": None}}
        server = Recorder(self, (status, answer, {}))
        given, url, query, keyed = request_of(path, operation)
        self.assertEqual(call(client(server.url), name, **given), answer)
        command, target, headers, body = server.seen[0]
        split = urllib.parse.urlsplit(target)
        self.assertEqual((command, split.path, urllib.parse.parse_qs(split.query)), (method, url, query))
        self.assertEqual(headers.get("if-match"), '"7"' if "if_match" in given else None)
        self.assertEqual(headers.get("idempotency-key"), "key-1" if keyed else None)
        self.assertRegex(headers.get("user-agent"), r"^shoutory-python/\d")
        self.assertEqual(json.loads(body) if body else None, given.get("body"))


if __name__ == "__main__":
    unittest.main()
