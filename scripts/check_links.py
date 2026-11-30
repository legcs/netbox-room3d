# Checks of the end-to-end links through patch panels, on the demonstration room (run room3d_demo first), in a
# transaction that is rolled back:
#   docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < scripts/check_links.py
from decimal import Decimal

from django.conf import settings
from django.db import transaction

from dcim.models import Cable
from netbox_room3d.cables import room_report
from netbox_room3d.models import Room

room = Room.objects.get(location__slug='server-room-a')
config = settings.PLUGINS_CONFIG.setdefault('netbox_room3d', {})
results = []


def check(name, condition, detail=''):
    results.append((name, bool(condition), detail))


def links():
    return {(link['a']['device_name'], link['b']['device_name'] if link['b'] else None): link
            for link in room_report(room, None)['links']}


def find(a_name):
    return next(link for key, link in links().items() if key[0] == a_name or key[1] == a_name)


copper = find('srv-a05-02')
fibre = find('srv-a01-03')
check('two links through patch panels', len(links()) >= 2, list(links()))
check('three cables and two panels each', all(len(l['cable_ids']) == 3 and l['passes'] == 2 for l in (copper, fibre)))
check('both ends named', copper['b'] and {copper['a']['device_name'], copper['b']['device_name']} == {'srv-a05-02', 'srv-b05-02'})
check('total is the sum of the cables', abs(copper['length'] - sum(c['length'] for c in copper['cables'])) < 1e-9)
check('copper: 100 m and 4 connections', (copper['medium'], copper['max_length'], copper['max_connections']) == ('copper', 100, 4))
expected = round(0.75 * 2 + 3.0 * fibre['length'] / 1000, 2)
check('fibre loss = 2 pairs + attenuation', fibre['loss'] == expected and fibre['max_loss'] == 2.9, (fibre['loss'], expected))
check('demo links within limits', not any(l[k] for l in (copper, fibre) for k in ('too_long', 'over_loss', 'too_many_connections')))


class Rollback(Exception):
    pass


trunk_copper = copper['cable_ids'][1]
trunk_fibre = fibre['cable_ids'][1]
saved_connections = config.get('max_copper_connections')
saved_fibre = config.get('fibre_loss')
try:
    with transaction.atomic():
        Cable.objects.filter(pk=trunk_copper).update(length=Decimal('95'), length_unit='m', _abs_length=Decimal('95'))
        long_copper = find('srv-a05-02')
        check('copper channel over 100 m', long_copper['too_long'] and long_copper['length'] > 100, long_copper['length'])

        # 380 m of OM4 and two panels: 2.66 dB, within the 2.9 dB of 10GBASE-SR; over a stricter budget
        Cable.objects.filter(pk=trunk_fibre).update(length=Decimal('380'), length_unit='m', _abs_length=Decimal('380'))
        check('fibre within the budget', not find('srv-a01-03')['over_loss'])
        config['fibre_loss'] = {'mmf-om4': [3.0, 2.0], 'mmf': [3.5, 2.0]}
        lossy = find('srv-a01-03')
        check('fibre loss over the budget', lossy['over_loss'] and not lossy['too_long'], (lossy['loss'], lossy['length']))

        config['max_copper_connections'] = 1
        check('too many connections', find('srv-a05-02')['too_many_connections'])

        # Unplug the last cord: the path stops at the patch panel
        Cable.objects.get(pk=copper['cable_ids'][-1]).delete()
        broken = next(l for l in room_report(room, None)['links'] if trunk_copper in l['cable_ids'])
        check('interrupted path seen', not broken['complete'] and broken['b'] is None, broken['complete'])
        raise Rollback()
except Rollback:
    pass
finally:
    if saved_fibre is None:
        config.pop('fibre_loss', None)
    else:
        config['fibre_loss'] = saved_fibre
    if saved_connections is None:
        config.pop('max_copper_connections', None)
    else:
        config['max_copper_connections'] = saved_connections

check('rolled back', len(find('srv-a05-02')['cable_ids']) == 3 and find('srv-a05-02')['length'] < 100)

for name, ok, detail in results:
    print(('ok   ' if ok else 'FAIL ') + name + (f'  [{detail}]' if not ok else ''))
print('ALL OK' if all(ok for _, ok, _ in results) else 'FAILURES')
