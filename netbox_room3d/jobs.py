"""
Lengths of the cables computed by NetBox's background worker (netbox-rq), so that saving a rack, a device or a
tray does not wait for the cables of a large room. While a room waits for its computation, it is marked in the
cache: the 3D view shows it and reloads the cables once it is done.
"""
import logging

from django.core.cache import cache

logger = logging.getLogger('netbox_room3d')

# How long a room stays marked if the worker never gets to it (seconds)
PENDING_TIMEOUT = 600


def _key(room_id):
    return f'netbox_room3d:pending:{room_id}'


def _mark(room_id, step):
    """
    Count the computations waiting for a room: +1 when one is queued, -1 when it is done.
    """
    key = _key(room_id)
    try:
        cache.add(key, 0, PENDING_TIMEOUT)
        if cache.incr(key, step) <= 0:
            cache.delete(key)
        else:
            cache.touch(key, PENDING_TIMEOUT)
    except Exception:
        pass


def pending(room_id):
    """
    The lengths of this room are waiting for the background worker, or being computed by it.
    """
    try:
        return bool(cache.get(_key(room_id)))
    except Exception:
        return False


def enqueue(room_ids):
    """
    Hand the rooms to the background worker. Returns False when that is not possible (no queue reachable): the
    caller then computes them itself.
    """
    try:
        import django_rq

        queue = django_rq.get_queue('default')
        for room_id in room_ids:
            _mark(room_id, 1)
        queue.enqueue('netbox_room3d.jobs.update_rooms', sorted(room_ids), job_timeout=1800)
        return True
    except Exception as error:
        logger.warning('Room 3D: lengths computed in the request, the background queue failed: %s', error)
        for room_id in room_ids:
            _mark(room_id, -1)
        return False


def update_rooms(room_ids):
    """
    Bring the lengths of the cables of these rooms in line with them (see cables.update_lengths).
    """
    from .cables import update_lengths
    from .models import Room

    written = 0
    try:
        for room in Room.objects.filter(pk__in=room_ids):
            written += update_lengths(room)
    finally:
        for room_id in room_ids:
            _mark(room_id, -1)
    return written
