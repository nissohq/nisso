"""nisso_memory: a light SQLite memory provider for the engine (bundled memory plugin).

Only ``register`` touches the engine; the provider module is imported lazily so the standalone
modules (store, search, guards, cli, ...) import without engine installed.
"""


def register(ctx) -> None:
    """engine plugin entry point: one NEW provider instance per load (multiplexing contract)."""
    from .provider import NissoMemoryProvider  # noqa: PLC0415 - lazy: needs agent.memory_provider

    ctx.register_memory_provider(NissoMemoryProvider())
