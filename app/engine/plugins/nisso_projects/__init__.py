"""Tells each session which of the owner's projects it belongs to. Imports without the engine."""


def register(ctx) -> None:
    from .context import note_job, project_context, stamp_tool

    ctx.register_hook("pre_llm_call", project_context)
    ctx.register_hook("pre_tool_call", stamp_tool)
    ctx.register_hook("post_tool_call", note_job)
