"""The standalone InkOS MCP server."""

from pkgutil import extend_path

# The optional HTTP transport uses the installed SDK under the same package name.
__path__ = extend_path(__path__, __name__)


def __getattr__(name):
    if name == "ClientSession":
        from .client.session import ClientSession

        return ClientSession
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
