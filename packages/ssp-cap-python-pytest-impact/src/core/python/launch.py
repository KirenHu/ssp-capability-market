"""Isolated entry point; never imports code from the analysed repository."""
import sys
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_impact.cli import main
raise SystemExit(main())
