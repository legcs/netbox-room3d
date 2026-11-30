"""
Saves the whole layout of a room in one go, as sent by the placement editor.
"""
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.utils.translation import gettext as _

from dcim.models import Rack

from .choices import CableFaceChoices, CableSideChoices, RotationChoices
from .geometry import footprints_overlap
from .models import RackPlacement

ROTATIONS = {choice[0] for choice in RotationChoices.CHOICES}
CABLE_SIDES = {choice[0] for choice in CableSideChoices.CHOICES}
CABLE_FACES = {choice[0] for choice in CableFaceChoices.CHOICES}


class LayoutError(Exception):
    """
    The requested layout cannot be saved. `errors` is a list of {'rack': id or None, 'message': str}.
    """
    def __init__(self, errors):
        super().__init__('invalid layout')
        self.errors = errors


def _parse(items):
    if not isinstance(items, list):
        raise LayoutError([{'rack': None, 'message': _('A list of placements is expected.')}])
    wanted = {}
    for item in items:
        try:
            rack_id = int(item['rack'])
            x, y, rotation = int(item['x']), int(item['y']), int(item['rotation'])
        except (KeyError, TypeError, ValueError):
            raise LayoutError([{'rack': None, 'message': _('Each placement needs rack, x, y and rotation.')}])
        if rotation not in ROTATIONS:
            raise LayoutError([{'rack': rack_id, 'message': _('Rotation must be 0, 90, 180 or 270.')}])
        if x < 0 or y < 0:
            raise LayoutError([{'rack': rack_id, 'message': _('Positions cannot be negative.')}])
        if rack_id in wanted:
            raise LayoutError([{'rack': rack_id, 'message': _('This rack appears twice.')}])
        fields = {'x': x, 'y': y, 'rotation': rotation}
        # Where the cables leave the rack; left as it is when the editor does not say
        for name, choices in (('cable_side', CABLE_SIDES), ('cable_face', CABLE_FACES)):
            if item.get(name) is not None:
                if item[name] not in choices:
                    raise LayoutError([{'rack': rack_id, 'message': _('Unknown value for {name}.').format(name=name)}])
                fields[name] = item[name]
        wanted[rack_id] = fields
    return wanted


def apply_layout(room, user, items):
    """
    Make the placements of `room` match `items`, a list of {'rack', 'x', 'y', 'rotation'} with, optionally,
    'cable_side' and 'cable_face': racks that are listed
    are placed or moved, racks of the room that are not listed are removed from it. Placements of racks the user
    is not allowed to view are left untouched. Everything is saved, or nothing is.

    Returns the numbers of placements created, updated and deleted.
    """
    wanted = _parse(items)

    visible_racks = Rack.objects.restrict(user, 'view')
    existing = {p.rack_id: p for p in room.placements.select_related('rack')}
    visible_ids = set(visible_racks.filter(pk__in=existing).values_list('pk', flat=True))

    to_delete = [p for rack_id, p in existing.items() if rack_id in visible_ids and rack_id not in wanted]
    to_update = []
    for rack_id, placement in existing.items():
        if rack_id in wanted and any(getattr(placement, name) != value for name, value in wanted[rack_id].items()):
            to_update.append(placement)
    new_ids = [rack_id for rack_id in wanted if rack_id not in existing]

    # Permissions, model level then object level
    for action, objects in (('add', new_ids), ('change', to_update), ('delete', to_delete)):
        if objects and not user.has_perm(f'netbox_room3d.{action}_rackplacement'):
            raise PermissionDenied(_('You are not allowed to {action} rack placements.').format(action=action))
    for action, objects in (('change', to_update), ('delete', to_delete)):
        allowed = set(
            RackPlacement.objects.restrict(user, action)
            .filter(pk__in=[p.pk for p in objects]).values_list('pk', flat=True)
        )
        if any(p.pk not in allowed for p in objects):
            raise PermissionDenied(_('You are not allowed to {action} some of these placements.').format(action=action))

    new_racks = {rack.pk: rack for rack in visible_racks.filter(pk__in=new_ids)}
    errors = [
        {'rack': rack_id, 'message': _('Rack not found.')} for rack_id in new_ids if rack_id not in new_racks
    ]
    elsewhere = RackPlacement.objects.filter(rack_id__in=new_racks).select_related('rack', 'room__location')
    errors += [
        {'rack': p.rack_id, 'message': _('Rack {rack} is already placed in {room}.').format(rack=p.rack, room=p.room)}
        for p in elsewhere
    ]
    if errors:
        raise LayoutError(errors)

    # Final state of the room, used to check that no two racks overlap
    final = []
    for rack_id, placement in existing.items():
        if placement in to_delete:
            continue
        if placement in to_update:
            # Keep the state before the change for the change log
            placement.snapshot()
            for name, value in wanted[rack_id].items():
                setattr(placement, name, value)
        final.append(placement)
    created = []
    for rack_id in new_ids:
        placement = RackPlacement(room=room, rack=new_racks[rack_id], **wanted[rack_id])
        created.append(placement)
        final.append(placement)

    footprints = [(p, p.footprint) for p in final]
    for index, (placement, footprint) in enumerate(footprints):
        for other, other_footprint in footprints[index + 1:]:
            if footprints_overlap(footprint, other_footprint):
                errors.append({
                    'rack': placement.rack_id,
                    'message': _('Racks {a} and {b} overlap.').format(a=placement.rack, b=other.rack),
                })
    if errors:
        raise LayoutError(errors)

    with transaction.atomic():
        for placement in to_delete:
            placement.snapshot()
            placement.delete()
        for placement in to_update + created:
            placement._skip_overlap_check = True
            try:
                placement.full_clean()
            except ValidationError as error:
                messages = error.messages if hasattr(error, 'messages') else [str(error)]
                raise LayoutError([{'rack': placement.rack_id, 'message': f'{placement.rack}: {m}'} for m in messages])
            placement.save()

    return len(created), len(to_update), len(to_delete)
