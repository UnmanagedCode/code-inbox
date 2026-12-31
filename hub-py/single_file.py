# The entry code of the downloadable code-inbox-hub.py (docs/hub-py.md → Packaging). scripts/hubFiles.mjs writes it
# after a header that supplies MIN_PYTHON, MIN_CRYPTOGRAPHY, REQUIREMENT and FILES ({'code_inbox_hub/<name>.py':
# source lines}). It must parse on an old Python, so that one reaches the version message: no f-strings, walrus,
# `match` or annotations, and nothing but os, sys and % formatting before the version check.
import os
import sys


def refuse(message):
    # Exit 1: exit 2 is the command line's "usage".
    sys.stderr.write('code-inbox hub: %s\n' % message)
    sys.exit(1)


if sys.version_info < MIN_PYTHON:
    refuse('needs Python %s or newer; this is Python %s (%s)' % ('.'.join(map(str, MIN_PYTHON)), '.'.join(map(str, sys.version_info[:3])), sys.executable))

import importlib.abc
import importlib.util
import re
import shlex


def cryptography_problem():
    try:
        import cryptography
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ModuleNotFoundError as err:
        return 'it is not installed' if err.name == 'cryptography' else 'it does not load (%s)' % err
    except ImportError as err:
        return 'it does not load (%s)' % err
    found = re.match(r'\d+(?:\.\d+)*', cryptography.__version__)
    if found and tuple(map(int, found.group().split('.'))) >= MIN_CRYPTOGRAPHY:
        return None
    return 'version %s is installed' % cryptography.__version__


problem = cryptography_problem()
if problem:
    refuse('needs the Python package cryptography %s or newer; %s for %s\nInstall it in a virtual environment with:\n  %s -m pip install --upgrade %s'
           % ('.'.join(map(str, MIN_CRYPTOGRAPHY)), problem, sys.executable, shlex.quote(sys.executable), shlex.quote(REQUIREMENT)))


class Embedded(importlib.abc.MetaPathFinder, importlib.abc.ExecutionLoader):
    """Imports the modules in FILES from memory."""

    def _key(self, name):
        base = name.replace('.', '/')
        for key in (base + '/__init__.py', base + '.py'):
            if key in FILES:
                return key
        return None

    def find_spec(self, name, path, target=None):
        if self._key(name) is None:
            return None
        return importlib.util.spec_from_loader(name, self, is_package=self.is_package(name))

    def is_package(self, name):
        return self._key(name).endswith('/__init__.py')

    def get_filename(self, name):
        return os.path.join(os.path.abspath(__file__), self._key(name))

    def get_source(self, name):
        return ''.join(FILES[self._key(name)])


# First, so that an installed code_inbox_hub never wins.
sys.meta_path.insert(0, Embedded())

from code_inbox_hub.__main__ import run

run('python3 ' + os.path.basename(sys.argv[0]))
