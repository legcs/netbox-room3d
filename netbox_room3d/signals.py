"""
Keeps the lengths of NetBox cables in line with the rooms, without anyone opening the 3D view.

When a cable is connected, or when a rack placement, a cable tray, a device or a rack changes, the rooms
concerned are noted; once the change is committed, the cables of those rooms get their length (see
cables.update_lengths and the `auto_lengths` setting), by NetBox's background worker unless
`auto_lengths_background` is off (see jobs.py). Each room is computed once per transaction, so a bulk import or
a bulk edit costs one computation per room.

Before a placement, a tray, a device or a rack changes, the cables whose length is the computed one are
adopted: the plugin then keeps them up to date, as it does for the lengths it wrote itself. A length typed by
hand, different from the computed one, is never changed.
"""
from django.core.signals import request_started
from django.db import transaction
from django.db.models.signals import post_delete, post_save, pre_delete, pre_save
from django.dispatch import receiver

from dcim.models import Cable, CableTermination, Device, Rack
from netbox.plugins import get_plugin_config

from .models import CableTray, RackPlacement, Room
from .state import is_writing, local

# What changes the route of a cable inside a rack or the shape of a rack
DEVICE_FIELDS = ('rack_id', 'position', 'face')
RACK_FIELDS = ('u_height', 'width', 'outer_width', 'outer_depth', 'outer_height', 'outer_unit', 'starting_unit',
               'desc_units')


def _mode():
    return get_plugin_config('netbox_room3d', 'auto_lengths')


def _rooms_of_racks(rack_ids):
    rack_ids = {rack_id for rack_id in rack_ids if rack_id}
    if not rack_ids:
        return set()
    return set(RackPlacement.objects.filter(rack_id__in=rack_ids).values_list('room_id', flat=True))


def adopt(room_ids):
    """
    Before a change: cables whose length is the computed one are kept up to date from now on.
    Once per room until the change is committed.
    """
    if _mode() != 'managed' or is_writing():
        return
    from .cables import adopt_lengths

    done = getattr(local, 'adopted', None)
    if done is None:
        done = local.adopted = set()
    for room in Room.objects.filter(pk__in={pk for pk in room_ids if pk} - done):
        adopt_lengths(room)
        done.add(room.pk)


def schedule(room_ids):
    """
    After a change: compute the lengths of these rooms once the transaction is committed
    (at once when there is no transaction).
    """
    room_ids = {pk for pk in room_ids if pk}
    if not room_ids or _mode() not in ('missing', 'managed') or is_writing():
        return
    pending = getattr(local, 'rooms', None)
    if pending is None:
        pending = local.rooms = set()
    pending.update(room_ids)
    # Registered on every change: the first call to run does the work, the others find nothing left. A rolled
    # back transaction drops its calls; what it noted is then done after the next change, which is harmless.
    transaction.on_commit(_flush)


def _flush():
    from .jobs import enqueue, update_rooms

    rooms = getattr(local, 'rooms', None) or set()
    local.rooms = set()
    local.adopted = set()
    if not rooms:
        return
    if get_plugin_config('netbox_room3d', 'auto_lengths_background') and enqueue(rooms):
        return
    update_rooms(rooms)


@receiver(request_started)
def _new_request(**kwargs):
    # Nothing noted by an earlier request (a rolled back one) carries over
    local.rooms = set()
    local.adopted = set()


#
# Cables
#

@receiver(post_save, sender=CableTermination)
def _termination_saved(instance, **kwargs):
    schedule(_rooms_of_racks({instance._rack_id}))


@receiver(post_save, sender=Cable)
def _cable_saved(instance, created, **kwargs):
    # A new cable gets its ends afterwards (see _termination_saved); a changed one, here
    if created:
        return
    schedule(_rooms_of_racks(CableTermination.objects.filter(cable=instance).values_list('_rack_id', flat=True)))


#
# Rack placements and cable trays
#

@receiver(pre_save, sender=RackPlacement)
@receiver(pre_save, sender=CableTray)
def _room_object_changing(sender, instance, **kwargs):
    rooms = {instance.room_id}
    if instance.pk:
        rooms |= set(sender.objects.filter(pk=instance.pk).values_list('room_id', flat=True))
    adopt(rooms)
    instance._room3d_rooms = rooms


@receiver(pre_delete, sender=RackPlacement)
@receiver(pre_delete, sender=CableTray)
def _room_object_deleting(sender, instance, **kwargs):
    adopt({instance.room_id})


@receiver(post_save, sender=RackPlacement)
@receiver(post_save, sender=CableTray)
def _room_object_saved(sender, instance, **kwargs):
    schedule(getattr(instance, '_room3d_rooms', None) or {instance.room_id})


@receiver(post_delete, sender=RackPlacement)
@receiver(post_delete, sender=CableTray)
def _room_object_deleted(sender, instance, **kwargs):
    schedule({instance.room_id})


#
# Devices and racks
#

def _changed(model, instance, fields):
    """
    The racks concerned when `instance` changes one of `fields`, or None when it does not.
    """
    if not instance.pk:
        return None
    old = model.objects.filter(pk=instance.pk).values(*fields).first()
    if old is None or all(old[field] == getattr(instance, field) for field in fields):
        return None
    if model is Device:
        return {old['rack_id'], instance.rack_id}
    return {instance.pk}


@receiver(pre_save, sender=Device)
@receiver(pre_save, sender=Rack)
def _rack_or_device_changing(sender, instance, **kwargs):
    racks = _changed(sender, instance, DEVICE_FIELDS if sender is Device else RACK_FIELDS)
    instance._room3d_rooms = _rooms_of_racks(racks) if racks else set()
    if instance._room3d_rooms:
        adopt(instance._room3d_rooms)


@receiver(post_save, sender=Device)
@receiver(post_save, sender=Rack)
def _rack_or_device_saved(sender, instance, **kwargs):
    rooms = getattr(instance, '_room3d_rooms', None)
    instance._room3d_rooms = set()
    if rooms:
        schedule(rooms)
