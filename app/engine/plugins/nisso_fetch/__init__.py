"""Nisso page reader: bots read web pages downloaded from this machine, without a key. The engine provider is in
provider.py; the rest imports without the engine."""


def register(ctx) -> None:
    from .provider import NissoPageReader

    ctx.register_web_search_provider(NissoPageReader())
