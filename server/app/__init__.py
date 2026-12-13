"""Application factory, imported lazily so storage-only MCP deployments stay lightweight."""


def create_app(*args, **kwargs):
    from .main import create_app as factory

    return factory(*args, **kwargs)
