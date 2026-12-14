"""A share that was stopped runs nothing more, not even a call that had passed the check before that: one whose approval
comes late. Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

from test_jail_backend import bot, new_bot  # noqa: F401  (fixtures)


def test_a_call_past_the_check_does_not_run(bot):  # noqa: F811
    assert bot.sh("echo hi")["output"].strip() == "hi"
    bot.rules(tools=[])  # as the app writes them when it stops a share
    bot.sh("touch late")
    bot.call("write_file", path="late2", content="x")
    assert list(bot.folder.iterdir()) == []
    bot.rules()
    assert bot.sh("echo again")["output"].strip() == "again"


def test_nor_with_rules_that_cannot_be_read(bot):  # noqa: F811
    bot.sh("true")
    (bot.home / "nisso-share.json").write_text("{")
    bot.sh("touch late")
    assert list(bot.folder.iterdir()) == []


def test_nor_in_an_environment_made_only_then(bot):  # noqa: F811
    bot.rules(tools=["clarify"])
    bot.sh("touch late")
    assert list(bot.folder.iterdir()) == []
