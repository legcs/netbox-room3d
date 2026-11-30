"""
State of the current thread shared by the signal handlers and the code that writes cable lengths.
"""
import threading
from contextlib import contextmanager

local = threading.local()


@contextmanager
def writing():
    """
    While cable lengths are written by the plugin, the changes they cause do not start another computation.
    """
    previous = getattr(local, 'writing', False)
    local.writing = True
    try:
        yield
    finally:
        local.writing = previous


def is_writing():
    return getattr(local, 'writing', False)
