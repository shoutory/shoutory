"""The only module of this package that reaches the network."""

import http.client
import json
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, cast

from ._error import Outcome, ShoutoryError
from ._generated import Operations
from ._version import __version__

_TIMEOUT = 30.0
_UPLOAD_TIMEOUT = 600.0
# The longest a timer of Node takes, so both libraries refuse the same limits.
_MAX_TIMEOUT = 2_147_483.647
_MAX_ANSWER_BYTES = 8 * 1024 * 1024
_MAX_ATTEMPTS = 3
_MAX_WAIT_SECONDS = 60
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1"})
_AUTHORITY = re.compile(r"(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._\-]+)(:[0-9]{1,5})?")
_VISIBLE_ASCII = re.compile(r"[\x21-\x7e]+")
_HEADER_NAME = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
_HEADER_VALUE = re.compile(r"[\t\x20-\x7e]*")
_IN_DOUBT = frozenset({"idempotency_key_in_flight", "in_flight", "idempotency_key_consumed"})
_USER_AGENT = f"shoutory-python/{__version__}"
# Before a connection stands, only these mean the request never left.
_NEVER_SENT = (ConnectionRefusedError, socket.gaierror, TimeoutError)


@dataclass(frozen=True)
class _Request:
    """One request without its key, which is added where it is sent. Tools that record frames print a `repr`."""

    method: str
    url: str = field(repr=False)
    headers: dict[str, str] = field(repr=False)
    body: bytes | None = field(repr=False)
    write: bool
    key: str | None
    bearer: Callable[[], str] | None = field(repr=False)


@dataclass(frozen=True)
class _Answer:
    status: int
    retry_after: str | None
    body: bytes = field(repr=False)


@dataclass(frozen=True)
class _Lost:
    failure: str
    sent: bool
    repeatable: bool = True


class _Watch:
    """Ends one attempt at its limit: a socket's own timeout covers one read, not the whole exchange."""

    def __init__(self, seconds: float) -> None:
        self.deadline = time.monotonic() + seconds
        self.socket: socket.socket | None = None
        self._timer = threading.Timer(seconds, self._end)
        self._timer.daemon = True
        self._timer.start()

    def expired(self) -> bool:
        return time.monotonic() >= self.deadline

    def cancel(self) -> None:
        self._timer.cancel()

    def _end(self) -> None:
        if self.socket is None:
            return
        try:
            # The plain socket's: an `SSLSocket` would drop TLS first, and what is still being sent would go unsealed.
            socket.socket.shutdown(self.socket, socket.SHUT_RDWR)
        except OSError:
            return  # The exchange closed it first.


def _watched(base: type[http.client.HTTPConnection], watch: _Watch) -> Callable[..., http.client.HTTPConnection]:
    class Watched(base):
        def connect(self) -> None:
            super().connect()
            watch.socket = cast("socket.socket", self.sock)
            # The timer fires once: if it did while the connection was being made, nothing would watch the attempt.
            if watch.expired():
                watch.socket = None
                self.close()
                raise TimeoutError("the limit passed while connecting")

    return Watched


class _Http(urllib.request.HTTPHandler):
    def __init__(self, watch: _Watch) -> None:
        super().__init__()
        self._watch = watch

    def http_open(self, req: urllib.request.Request) -> http.client.HTTPResponse:
        return self.do_open(_watched(http.client.HTTPConnection, self._watch), req)


class _Https(urllib.request.HTTPSHandler):
    def __init__(self, watch: _Watch) -> None:
        super().__init__()
        self._watch = watch

    def https_open(self, req: urllib.request.Request) -> http.client.HTTPResponse:
        return self.do_open(_watched(http.client.HTTPSConnection, self._watch), req)


class _AsAnswered(urllib.request.HTTPErrorProcessor):
    """Hands every status back as it came, so no redirect is ever followed."""

    def http_response(self, request: urllib.request.Request, response: Any) -> Any:
        return response

    https_response = http_response


def _opener(url: str, watch: _Watch) -> urllib.request.OpenerDirector:
    handlers: list[urllib.request.BaseHandler] = [_Http(watch), _Https(watch), _AsAnswered()]
    # Plain http goes to this machine only, and must not pass a proxy with the key.
    if urllib.parse.urlsplit(url).hostname in _LOCAL_HOSTS:
        handlers.append(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers)


def _body_of(response: http.client.HTTPResponse, watch: _Watch) -> bytes | _Lost:
    chunks: list[bytes] = []
    size = 0
    while chunk := response.read1(65536):
        size += len(chunk)
        if size > _MAX_ANSWER_BYTES:
            return _Lost("answer_too_large", sent=True, repeatable=False)
        chunks.append(chunk)
        if watch.expired():
            return _Lost("timeout", sent=True)
    # A cut body ends like a whole one, so its length is compared with what was announced.
    announced = response.headers.get("content-length", "")
    if watch.expired() or (announced.isdigit() and size != int(announced)):
        return _Lost("timeout" if watch.expired() else "cut", sent=True)
    return b"".join(chunks)


def _attempt(request: _Request, timeout: float) -> _Answer | _Lost:
    watch = _Watch(timeout)
    try:
        wanted = urllib.request.Request(
            request.url, data=request.body, headers=request.headers, method=request.method
        )
        if request.bearer is not None:
            wanted.add_unredirected_header("authorization", request.bearer())
        with _opener(request.url, watch).open(wanted, timeout=timeout) as response:
            body = _body_of(response, watch)
            if isinstance(body, _Lost):
                return body
            return _Answer(response.status, response.headers.get("retry-after"), body)
    except (http.client.HTTPException, OSError, ValueError) as error:
        # The error itself is never passed on: it can quote the address and the headers.
        reason = error.reason if isinstance(error, urllib.error.URLError) else error
        never_sent = watch.socket is None and isinstance(reason, _NEVER_SENT)
        failure = "timeout" if watch.expired() else type(reason).__name__
        return _Lost(failure, sent=not never_sent)
    finally:
        watch.cancel()


def _parsed(body: bytes) -> tuple[bool, object]:
    try:
        return True, json.loads(body)
    except ValueError:
        return False, None


def _mapping(value: object) -> Mapping[str, object]:
    return cast("Mapping[str, object]", value) if isinstance(value, dict) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _outcome(request: _Request, unknown: bool) -> Outcome | None:
    if not request.write:
        return None
    return "unknown" if unknown else "none"


def _refusal(request: _Request, answer: _Answer, lost: bool) -> ShoutoryError:
    error = _mapping(_mapping(_parsed(answer.body)[1]).get("error"))
    details = _mapping(error.get("details"))
    unknown = lost or answer.status >= 500 or str(details.get("reason")) in _IN_DOUBT
    return ShoutoryError(
        _text(error.get("message")) or f"the server answered {answer.status}",
        status=answer.status,
        code=_text(error.get("code")),
        request_id=_text(error.get("requestId")),
        details=details or None,
        idempotency_key=request.key,
        outcome=_outcome(request, unknown),
        next_step=_text(error.get("next_step")),
        fix_url=_text(error.get("fix_url")),
    )


def _wait_after(got: _Answer | _Lost, request: _Request, attempts: int) -> int | None:
    """The seconds to wait before the next attempt, or None when this answer is the last one."""
    if attempts >= _MAX_ATTEMPTS:
        return None
    if isinstance(got, _Lost):
        repeatable = got.sent and got.repeatable and (not request.write or request.key is not None)
        return attempts if repeatable else None
    if got.status not in (409, 429) or not re.fullmatch(r"[0-9]+", got.retry_after or ""):
        return None
    seconds = int(got.retry_after or "0")
    return seconds if seconds <= _MAX_WAIT_SECONDS else None


def _answer_of(request: _Request, got: _Answer | _Lost, lost: bool) -> object:
    if isinstance(got, _Lost):
        raise ShoutoryError(
            f"the request got no answer ({got.failure})",
            idempotency_key=request.key,
            outcome=_outcome(request, lost),
        )
    if got.status == 204:
        return None
    if not 200 <= got.status < 300:
        raise _refusal(request, got, lost)
    whole, value = _parsed(got.body)
    if not whole:
        raise ShoutoryError(
            "the server's answer is not JSON",
            status=got.status,
            idempotency_key=request.key,
            outcome=_outcome(request, True),
        )
    return value


def _exchange(request: _Request, timeout: float) -> object:
    lost = False
    attempts = 1
    while True:
        got = _attempt(request, timeout)
        lost = lost or (isinstance(got, _Lost) and got.sent)
        wait = _wait_after(got, request, attempts)
        if wait is None:
            return _answer_of(request, got, lost)
        time.sleep(wait)
        attempts += 1


def _visible(value: object, what: str) -> str:
    """The value of a header a call gives, refused before anything is sent."""
    if not isinstance(value, str) or not _VISIBLE_ASCII.fullmatch(value):
        raise ShoutoryError(f"{what} must be visible ASCII with no space", outcome="none")
    return value


def _limit_of(value: object, outcome: Outcome | None = None) -> float:
    number = value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0
    if not 0 < number <= _MAX_TIMEOUT:
        message = f"timeout must be a number of seconds above 0 and at most {_MAX_TIMEOUT}"
        raise ShoutoryError(message, outcome=outcome)
    return number


def _version_of(value: object) -> str:
    """The version as an answer gave it: text, or a whole number."""
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return str(value)
    if isinstance(value, str) and _VISIBLE_ASCII.fullmatch(value):
        return value
    raise ShoutoryError("if_match must be the version from an answer: text or a whole number", outcome="none")


def _origin_of(server: str) -> str:
    refused = "server must be https://host with no path (http only for localhost or 127.0.0.1)"
    try:
        parts = urllib.parse.urlsplit(server)
    except ValueError:
        raise ShoutoryError(refused) from None
    secure = parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in _LOCAL_HOSTS)
    bare = parts.path in ("", "/") and not parts.query and not parts.fragment
    if not (secure and bare and _AUTHORITY.fullmatch(parts.netloc)):
        raise ShoutoryError(refused)
    return _origin(parts)


def _origin(parts: urllib.parse.SplitResult) -> str:
    """Scheme and host as two addresses of one server compare: without the port the scheme implies."""
    implied = ":443" if parts.scheme == "https" else ":80"
    return f"{parts.scheme}://{parts.netloc.lower().removesuffix(implied)}"


def _path_of(template: str, values: Mapping[str, object]) -> str:
    for name, value in values.items():
        text = str(value)
        if text in ("", ".", ".."):
            raise ShoutoryError(f'{name} must not be empty, "." or ".."', outcome="none")
        template = template.replace("{%s}" % name, urllib.parse.quote(text, safe=""))
    return template


def _query_of(query: Mapping[str, object]) -> str:
    given = {
        name: str(value).lower() if isinstance(value, bool) else str(value)
        for name, value in query.items()
        if value is not None
    }
    return f"?{urllib.parse.urlencode(given)}" if given else ""


def _listed_headers(listed: object) -> dict[str, str] | None:
    headers: dict[str, str] = {}
    for name, value in _mapping(listed).items():
        if value is None:
            continue
        if not (_HEADER_NAME.fullmatch(name) and isinstance(value, str) and _HEADER_VALUE.fullmatch(value)):
            return None
        headers[name.lower()] = value
    return headers


def _upload_address(origin: str, url: object) -> tuple[str, bool] | None:
    """The address a file goes to, and whether it is on the client's own server."""
    try:
        address = urllib.parse.urljoin(f"{origin}/", str(url))
        parts = urllib.parse.urlsplit(address)
    except ValueError:
        return None
    own = _origin(parts) == origin
    plain = parts.scheme == "http" and origin.startswith("http://")
    if "@" in parts.netloc or not (own or parts.scheme == "https" or plain):
        return None
    return address, own


def _upload_request(
    origin: str, target: Mapping[str, object], data: bytes, bearer: Callable[[], str]
) -> _Request | str:
    """The request that sends a file, or why none can be made. It is returned, not raised: an error would keep the
    frames that hold the signed address."""
    found = _upload_address(origin, target.get("url"))
    if found is None:
        return "the upload address is not one to send a file to"
    headers = _listed_headers(target.get("headers"))
    if headers is None:
        return "the upload target lists a header that cannot be sent"
    url, own = found
    # Without a type, urllib labels the bytes as a form.
    headers.setdefault("content-type", "application/octet-stream")
    headers["user-agent"] = _USER_AGENT
    return _Request("PUT", url, headers, data, True, None, bearer if own else None)


def _bearer_of(key: object) -> Callable[[], str] | None:
    # Held by a function, so that neither `repr`, `vars` nor a recorded frame can show it.
    if not isinstance(key, str) or not _VISIBLE_ASCII.fullmatch(key):
        return None
    return lambda: f"Bearer {key}"


class Shoutory(Operations):
    """A client of one Shoutory server.

    `server` is `https://host` with no path; `http` only for localhost and 127.0.0.1. `timeout` is the limit
    in seconds on one attempt. Each call opens a new connection.
    """

    def __init__(self, *, server: str, api_key: str, timeout: float = _TIMEOUT) -> None:
        bearer = _bearer_of(api_key)
        # A later refusal would otherwise keep the key in this frame.
        del api_key
        if bearer is None:
            raise ShoutoryError("the API key must be visible ASCII with no space")
        self._bearer = bearer
        self._origin = _origin_of(server)
        self._timeout = _limit_of(timeout)

    def _call(
        self,
        method: str,
        path: str,
        path_values: dict[str, object],
        query: dict[str, object],
        *,
        if_match: object = ...,
        body: object = ...,
        keyed: bool = False,
        idempotency_key: str | None = None,
        timeout: float | None = None,
        own_limit: float | None = None,
    ) -> object:
        url = self._origin + _path_of(path, path_values) + _query_of(query)
        headers = {"user-agent": _USER_AGENT}
        key = None
        if keyed:
            given = str(uuid.uuid4()) if idempotency_key is None else idempotency_key
            key = headers["idempotency-key"] = _visible(given, "the idempotency key")
        if if_match is not ...:
            headers["if-match"] = f'"{_version_of(if_match)}"'
        data = None
        # A delete sent without its list of copies removes them all.
        if body is None:
            raise ShoutoryError("this method needs a body", outcome="none")
        if body is not ...:
            data = json.dumps(body, allow_nan=False).encode()
            headers["content-type"] = "application/json"
        request = _Request(method, url, headers, data, method != "GET", key, self._bearer)
        unset = self._timeout if own_limit is None else own_limit
        return _exchange(request, unset if timeout is None else _limit_of(timeout, "none"))

    def upload(self, target: Mapping[str, object], data: bytes) -> None:
        """Sends a file's bytes where a register or part-URL call said. The key goes to the client's own server only."""
        request = _upload_request(self._origin, target, data, self._bearer)
        del target
        if isinstance(request, str):
            raise ShoutoryError(request, outcome="none")
        got = _attempt(request, _UPLOAD_TIMEOUT)
        if isinstance(got, _Lost):
            raise ShoutoryError(f"the upload got no answer ({got.failure})", outcome=_outcome(request, got.sent))
        if not 200 <= got.status < 300:
            # Only a 4xx says the store refused the file; after anything else it may have kept it.
            outcome = _outcome(request, not 400 <= got.status < 500)
            refused = f"the upload was refused with status {got.status}"
            raise ShoutoryError(refused, status=got.status, outcome=outcome)
