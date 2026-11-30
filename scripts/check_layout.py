# Checks of the layout endpoint against the demonstration room, run inside a transaction that is rolled back:
#   docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < scripts/check_layout.py
from django.core.exceptions import ValidationError
from django.db import transaction

from dcim.models import Rack
from netbox_room3d.layout import LayoutError, apply_layout
from netbox_room3d.models import RackPlacement, Room
from users.models import User

room = Room.objects.get(location__slug='server-room-a')
user = User.objects.filter(is_superuser=True).first()
results = []


def check(name, condition):
    results.append((name, bool(condition)))


def current():
    return [
        {'rack': p.rack_id, 'x': p.x, 'y': p.y, 'rotation': p.rotation}
        for p in room.placements.filter(rack__name__regex=r'^[AB]0[1-5]$')
    ]


class Rollback(Exception):
    pass


try:
    with transaction.atomic():
        # Start from the ten racks of the demonstration only
        room.placements.exclude(rack__name__regex=r'^[AB]0[1-5]$').delete()
        base = current()
        check('ten racks', len(base) == 10)

        check('no change', apply_layout(room, user, base) == (0, 0, 0))

        moved = [dict(item) for item in base]
        moved[0]['y'] -= 600
        moved[0]['rotation'] = (moved[0]['rotation'] + 180) % 360
        check('move one', apply_layout(room, user, moved) == (0, 1, 0))
        placement = RackPlacement.objects.get(rack_id=moved[0]['rack'])
        check('saved', (placement.y, placement.rotation) == (moved[0]['y'], moved[0]['rotation']))

        # Swapping two racks must not trip over the intermediate state
        swapped = [dict(item) for item in base]
        swapped[1]['x'], swapped[3]['x'] = swapped[3]['x'], swapped[1]['x']
        check('swap', apply_layout(room, user, swapped) == (0, 3, 0))

        check('remove one', apply_layout(room, user, swapped[1:]) == (0, 0, 1))
        check('place it back', apply_layout(room, user, swapped) == (1, 0, 0))

        overlapping = [dict(item) for item in swapped]
        overlapping[0]['x'] = overlapping[1]['x'] + 100
        overlapping[0]['y'] = overlapping[1]['y']
        try:
            apply_layout(room, user, overlapping)
            check('overlap refused', False)
        except LayoutError as error:
            check('overlap refused', 'overlap' in error.errors[0]['message'])

        outside = [dict(item) for item in swapped]
        outside[0]['x'] = room.width
        try:
            apply_layout(room, user, outside)
            check('outside refused', False)
        except LayoutError as error:
            check('outside refused', 'fit' in error.errors[0]['message'])
        check('nothing saved on error', RackPlacement.objects.get(rack_id=outside[0]['rack']).x == swapped[0]['x'])

        try:
            apply_layout(room, user, [{'rack': 999999, 'x': 1000, 'y': 1000, 'rotation': 0}] + swapped)
            check('unknown rack refused', False)
        except LayoutError:
            check('unknown rack refused', True)

        try:
            apply_layout(room, user, [dict(swapped[0], rotation=45)] + swapped[1:])
            check('bad rotation refused', False)
        except LayoutError:
            check('bad rotation refused', True)

        # The form path refuses overlaps too
        first = RackPlacement.objects.get(rack_id=swapped[0]['rack'])
        second = RackPlacement.objects.get(rack_id=swapped[1]['rack'])
        first.x, first.y = second.x + 100, second.y
        try:
            first.full_clean()
            check('form overlap refused', False)
        except ValidationError:
            check('form overlap refused', True)

        # Where the cables leave the rack travels with the layout
        cabled = [dict(item) for item in swapped]
        cabled[0]['cable_side'] = 'left'
        cabled[0]['cable_face'] = 'rear'
        check('cable corner saved', apply_layout(room, user, cabled) == (0, 1, 0))
        saved = RackPlacement.objects.get(rack_id=cabled[0]['rack'])
        check('cable corner read back', (saved.cable_side, saved.cable_face) == ('left', 'rear'))
        check('cable corner kept when not sent', apply_layout(room, user, swapped) == (0, 0, 0))
        try:
            apply_layout(room, user, [dict(swapped[0], cable_side='top')] + swapped[1:])
            check('bad cable side refused', False)
        except LayoutError:
            check('bad cable side refused', True)

        raise Rollback()
except Rollback:
    pass

for name, ok in results:
    print(('ok   ' if ok else 'FAIL ') + name)
print('ALL OK' if all(ok for _, ok in results) else 'FAILURES')
print('racks in database:', Rack.objects.count(), '- placements:', RackPlacement.objects.count())
