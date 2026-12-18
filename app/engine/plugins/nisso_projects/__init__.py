"""Tells each session which of the owner's projects it belongs to, and keeps the cards of what the bots work on. Imports
without the engine."""


def register(ctx) -> None:
    from .cards import tool_used, turn_answered, turn_ended, turn_started
    from .context import note_job, project_context, stamp_tool

    ctx.register_hook("pre_llm_call", project_context)
    ctx.register_hook("pre_tool_call", stamp_tool)
    ctx.register_hook("post_tool_call", note_job)
    ctx.register_hook("pre_llm_call", turn_started)
    ctx.register_hook("pre_tool_call", tool_used)
    ctx.register_hook("post_llm_call", turn_answered)
    ctx.register_hook("on_session_end", turn_ended)
