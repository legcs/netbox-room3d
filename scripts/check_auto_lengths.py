# Checks of the lengths kept up to date by the server, with real saves: the computation runs when a change is
# committed, which a rolled back transaction would never show. Works on the demonstration room and puts back
# everything it changes at the end.
#   docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < scripts/check_auto_lengths.py
import time
import uuid
from types import SimpleNamespace
from decimal import Decimal

from django.conf import settings

from dcim.models import Cable, Device, Interface
from django.contrib.auth import get_user_model

from core.models import ObjectChange
from netbox.context import current_request
from netbox_room3d.cables import room_cables, write_cable_lengths
from netbox_room3d.jobs import pending
from netbox_room3d.models import CableTray, ManagedCableLength, Room

room = Room.objects.get(location__slug='server-room-a')
User = get_user_model()
config = settings.PLUGINS_CONFIG.setdefault('netbox_room3d', {})
results = []


def check(name, condition, detail=''):
    results.append((name, bool(condition), detail))


def computed(cable_id):
    item = next(c for c in room_cables(room, None) if c['id'] == cable_id)
    return Decimal(str(item['length'])) if item['status'] == 'ok' else None


def length(cable_id):
    return Cable.objects.get(pk=cable_id).length


def connect(a_device, b_device, name):
    a = Interface.objects.create(device=a_device, name=name, type='1000base-t')
    b = Interface.objects.create(device=b_device, name=name, type='1000base-t')
    cable = Cable(a_terminations=[a], b_terminations=[b])
    cable.save()
    return cable, a, b


core_a = Device.objects.get(name='core-a03-05')
core_b = Device.objects.get(name='core-b03-05')
cable = Cable.objects.filter(terminations___device=core_a).filter(terminations___device=core_b).distinct().get()
tray = CableTray.objects.get(room=room, name='Cross link')
original = {
    'path': [list(point) for point in tray.path],
    'length': cable.length,
    'unit': cable.length_unit,
    'managed': ManagedCableLength.objects.filter(cable=cable).values_list('length', flat=True).first(),
    'position': core_a.position,
    'mode': config.get('auto_lengths'),
    'background': config.get('auto_lengths_background'),
}
shifted = [[x + 400, y] for x, y in original['path']]
made = []

try:
    # Computed in the request, to check the result right after each save; the worker is checked at the end
    config['auto_lengths_background'] = False
    config['auto_lengths'] = 'managed'

    # A cable whose length is the computed one, not yet known to the plugin, is adopted when the room changes
    cable.length, cable.length_unit = computed(cable.pk), 'm'
    cable.save()
    ManagedCableLength.objects.filter(cable=cable).delete()
    before = length(cable.pk)
    tray.path = shifted
    tray.save()
    after = length(cable.pk)
    check('adopted cable follows a moved tray', after == computed(cable.pk) and after != before, (before, after))
    check('it is now managed', ManagedCableLength.objects.filter(cable=cable, length=after).exists())

    # A length typed by hand is left alone
    cable.length = Decimal('42')
    cable.save()
    tray.path = original['path']
    tray.save()
    check('length typed by hand left alone', length(cable.pk) == Decimal('42'), length(cable.pk))

    # A new cable gets its length as soon as it is connected
    new, a, b = connect(core_a, core_b, 'room3d-check-1')
    made += [new, a, b]
    check('new cable filled in', length(new.pk) is not None and length(new.pk) == computed(new.pk), length(new.pk))
    check('new cable managed', ManagedCableLength.objects.filter(cable=new).exists())

    # Moving a device moves the ends of its cables
    before = length(new.pk)
    core_a.position = 20
    core_a.save()
    check('cables follow a device moved in its rack',
          length(new.pk) == computed(new.pk) and length(new.pk) != before, (before, length(new.pk)))
    core_a.position = original['position']
    core_a.save()
    check('and come back with it', length(new.pk) == before, (before, length(new.pk)))

    # 'missing': new cables are filled in, existing lengths stay
    config['auto_lengths'] = 'missing'
    kept = length(new.pk)
    tray.path = shifted
    tray.save()
    check("'missing' does not update", length(new.pk) == kept, (kept, length(new.pk)))
    tray.path = original['path']
    tray.save()
    second, a2, b2 = connect(core_a, core_b, 'room3d-check-2')
    made += [second, a2, b2]
    check("'missing' fills a new cable", length(second.pk) is not None)

    # 'off': nothing is written
    config['auto_lengths'] = 'off'
    third, a3, b3 = connect(core_a, core_b, 'room3d-check-3')
    made += [third, a3, b3]
    check("'off' writes nothing", length(third.pk) is None)

    # Written from a request (the button of the 3D view): grouped write, with NetBox's change log
    fake = SimpleNamespace(id=uuid.uuid4(), user=User.objects.filter(is_superuser=True).first())
    token = current_request.set(fake)
    try:
        written = write_cable_lengths(room, fake.user, [third.pk])
    finally:
        current_request.reset(token)
    third.refresh_from_db()
    check('button writes the length', written == 1 and third.length == computed(third.pk), (written, third.length))
    check('length in metres for sorting', third._abs_length == third.length, third._abs_length)
    change = ObjectChange.objects.filter(request_id=fake.id, changed_object_id=third.pk).first()
    check('change logged', change is not None and change.prechange_data['length'] is None
          and Decimal(change.postchange_data['length']) == third.length and change.user_name == fake.user.username,
          change and (change.prechange_data.get('length'), change.postchange_data.get('length')))
    check('managed after the button', ManagedCableLength.objects.filter(cable=third, length=third.length).exists())
    ObjectChange.objects.filter(request_id=fake.id).delete()

    # In the background: the save returns at once, the worker writes the length shortly after
    config['auto_lengths'] = 'managed'
    config['auto_lengths_background'] = True
    fourth, a4, b4 = connect(core_a, core_b, 'room3d-check-4')
    made += [fourth, a4, b4]
    check('background: room marked as pending', pending(room.pk) or length(fourth.pk) is not None)
    for _ in range(60):
        if length(fourth.pk) is not None and not pending(room.pk):
            break
        time.sleep(0.5)
    check('background: worker wrote the length', length(fourth.pk) == computed(fourth.pk), length(fourth.pk))
    check('background: no longer pending', not pending(room.pk))
    config['auto_lengths_background'] = False

finally:
    # Put everything back, without the plugin writing while it is done
    config['auto_lengths'] = 'off'
    for obj in made:
        if isinstance(obj, Cable):
            obj.delete()
    for obj in made:
        if isinstance(obj, Interface):
            obj.delete()
    tray.refresh_from_db()
    tray.path = original['path']
    tray.save()
    core_a.refresh_from_db()
    if core_a.position != original['position']:
        core_a.position = original['position']
        core_a.save()
    cable.refresh_from_db()
    cable.length, cable.length_unit = original['length'], original['unit']
    cable.save()
    ManagedCableLength.objects.filter(cable=cable).delete()
    if original['managed'] is not None:
        ManagedCableLength.objects.create(cable=cable, length=original['managed'])
    if original['background'] is None:
        config.pop('auto_lengths_background', None)
    else:
        config['auto_lengths_background'] = original['background']
    if original['mode'] is None:
        config.pop('auto_lengths', None)
    else:
        config['auto_lengths'] = original['mode']

check('room put back', length(cable.pk) == original['length']
      and CableTray.objects.get(pk=tray.pk).path == original['path']
      and not Interface.objects.filter(name__startswith='room3d-check').exists())

for name, ok, detail in results:
    print(('ok   ' if ok else 'FAIL ') + name + (f'  [{detail}]' if not ok else ''))
print('ALL OK' if all(ok for _, ok, _ in results) else 'FAILURES')
