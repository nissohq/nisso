"""``python -I <dir>/nisso_memory/__main__.py …`` or ``python -m nisso_memory …``: the app CLI.

Isolated mode (-I) ignores PYTHONPATH and does not put the script's directory on sys.path, so when
run as a file this bootstraps the parent of the package directory (the bundled ``plugins/memory``).

Everything sits under ``__name__ == "__main__"``: the engine's plugin loader execs EVERY top-level ``*.py`` of a
provider dir as a submodule (plugins/plugin_loader.py ``_load_plugin_module_locked`` at v0.23.6), this file
included, and an unguarded ``sys.exit`` there ends the engine process (SystemExit is not an Exception)."""

import sys
from pathlib import Path

if __name__ == "__main__":
    if not __package__:
        sys.path.append(str(Path(__file__).resolve().parents[1]))  # never shadows stdlib or site
        from nisso_memory.cli import main  # noqa: E402
    else:
        from .cli import main

    sys.exit(main(sys.argv[1:]))
