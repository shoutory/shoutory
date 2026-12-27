from collections.abc import Mapping
from typing import Literal

# What a failed write may have done: "none" is certain, "unknown" means look before trying again.
Outcome = Literal["none", "unknown"]


class ShoutoryError(Exception):
    """Every failure of this client. It holds neither the API key, a request header nor an upload address."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
        request_id: str | None = None,
        details: Mapping[str, object] | None = None,
        idempotency_key: str | None = None,
        outcome: Outcome | None = None,
        next_step: str | None = None,
        fix_url: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.request_id = request_id
        self.details = details
        # What the server says to do next, and the page that does it; an older server says neither.
        self.next_step = next_step
        self.fix_url = fix_url
        # The key the write was sent with: repeating it with the same key within 24 hours is safe.
        self.idempotency_key = idempotency_key
        self.outcome: Outcome | None = outcome
