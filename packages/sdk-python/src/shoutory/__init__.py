"""The Python client of a Shoutory server's public API."""

from ._error import Outcome, ShoutoryError
from ._generated import *
from ._transport import Shoutory
from ._version import __version__ as __version__

__all__ = ["Outcome", "Shoutory", "ShoutoryError"]
