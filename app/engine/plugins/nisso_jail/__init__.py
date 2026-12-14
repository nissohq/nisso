"""Keeps a shared bot to the tools its share allows, and locks its commands into one folder with macOS Seatbelt.
Imports without the engine."""

import contextlib


def register(ctx) -> None:
    from hermes_constants import get_hermes_home

    from .environment import JailProvider, keep_jailed
    from .guest_tools import end_recorded_turn, mark_guest_tool, mark_offered_turn, mark_sent_tools
    from .rules import mark_loaded

    ctx.register_terminal_environment_provider(JailProvider())
    ctx.register_hook("pre_tool_call", keep_jailed)
    # The guest's own tools: a conversation that had them on offer is marked before the model sees them, and every call of
    # one is marked again and stamped with its turn.
    ctx.register_hook("pre_llm_call", mark_offered_turn)
    ctx.register_hook("pre_tool_call", mark_guest_tool)
    # And at its end: a call stamped with a turn that ended is not relayed.
    ctx.register_hook("on_session_end", end_recorded_turn)
    # And from what the model is sent: the registry may have lost a tool that this turn's request still carries.
    ctx.register_middleware("llm_request", mark_sent_tools)
    # Only now that the hook is there. The engine of the owner's bots must start whatever goes wrong with this.
    with contextlib.suppress(Exception):
        mark_loaded(get_hermes_home())
