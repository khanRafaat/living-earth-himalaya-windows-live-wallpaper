import sys

if '--renderer' in sys.argv:
    from .renderer import run_standalone
    sys.exit(run_standalone(sys.argv))

from .app import main  # noqa: E402

sys.exit(main())
