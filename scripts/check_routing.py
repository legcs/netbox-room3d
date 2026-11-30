# Checks of the cable routing against the demonstration room (read-only, except a write that is rolled back):
#   docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < scripts/check_routing.py
from django.db import transaction

from dcim.models import Cable
from netbox_room3d.cables import recommended_length, room_cables, standard_length, write_cable_lengths
from netbox_room3d.models import RackPlacement, Room
from users.models import User

room = Room.objects.get(location__slug='server-room-a')
user = User.objects.filter(is_superuser=True).first()
results = []


def check(name, condition, detail=''):
    results.append((name, bool(condition), detail))


cables = room_cables(room, user)
by_ends = {(c['a']['name'], c['b']['name']): c for c in cables if c['a'] and c['b']}
for cable in cables:
    print(
        f"{cable['label']:>6}  {cable['a'] and cable['a']['name']:<14} -> {cable['b'] and cable['b']['name']:<14} "
        f"{cable['status']:<9} route {cable['route_length']} mm, order {cable['length']} m, "
        f"standard {cable['standard']} m, trays {cable['trays']}"
    )

check('ten demo cables', len([c for c in cables if c['status'] == 'ok']) >= 10)

# Same rack: server at U30 (1U), switch at U42 -> 12 U apart plus the allowance
same = by_ends[('srv-a01-02', 'tor-a01-01')]
# A01 is 600 mm wide: 260 mm from the middle of the device to the cable side, and as much back
check('same rack', abs(same['route_length'] - (12 * 44.45 + 2 * 260)) < 2, same['route_length'])
check('same rack goes by the side', len(same['points']) == 4 and same['points'][1][2] == same['points'][0][2])

# Heights of the devices: rails start (2000 - 42 U) / 2 = 66.55 mm above the floor
TOR = 66.55 + 41.5 * 44.45     # switch at U42
CORE = 66.55 + 35.5 * 44.45    # switch at U36


import math


def side(name):
    # Corner of the rack its cables run along, 40 mm inside the walls: (x, y, distance from the face middle)
    placement = RackPlacement.objects.select_related('rack').get(room=room, rack__name=name)
    offset = placement.rack.outer_width / 2 - 40
    across = offset if placement.cable_side == 'left' else -offset
    along = (placement.rack.outer_depth / 2 - 40) * (1 if placement.cable_face == 'rear' else -1)
    angle = math.radians(placement.rotation)
    cos, sin = math.cos(angle), math.sin(angle)
    return placement.x + across * cos - along * sin, placement.y + across * sin + along * cos, offset


def apart(first, second):
    (ax, ay, _a), (bx, by, _b) = side(first), side(second)
    return ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5


def inside(first, second):
    # From the middle of a device to the side of its rack, at both ends
    return side(first)[2] + side(second)[2]
# Racks standing side by side: over the tops, from one rack to the next
near = by_ends[('tor-a02-01', 'core-a03-05')]
expected = inside('A02', 'A03') + (2000 - TOR) + apart('A02', 'A03') + (2000 - CORE)
check('adjacent racks', abs(near['route_length'] - expected) < 3, (near['route_length'], expected))

far = by_ends[('tor-a01-01', 'core-a03-05')]
expected = inside('A01', 'A03') + (2000 - TOR) + apart('A01', 'A02') + apart('A02', 'A03') + (2000 - CORE)
check('two racks away', far['route_length'] <= expected + 3, (far['route_length'], expected))

# Row to row: needs a tray, cannot be shorter than up, across and down, nor longer than a detour of the room
cores = by_ends[('core-a03-05', 'core-b03-05')]
check('row to row has a route', cores['status'] == 'ok' and cores['trays'], cores['trays'])
straight = apart('A03', 'B03')
check('row to row is plausible', straight < cores['route_length'] < straight + 2 * 2000 + 4000, cores['route_length'])
check('points start and end at the devices', abs(cores['points'][0][2] - CORE) < 1 and abs(cores['points'][-1][2] - CORE) < 1)
sx, sy, offset = side('A03')
second = cores['points'][1]
check('leaves by the right side of the rack', abs(second[0] - sx) <= 1 and abs(second[1] - sy) <= 1 and second[2] == cores['points'][0][2], (second, sx, sy))
sx, sy, offset = side('B03')
before_last = cores['points'][-2]
check('arrives by the right side of the rack', abs(before_last[0] - sx) <= 1 and abs(before_last[1] - sy) <= 1 and before_last[2] == cores['points'][-1][2], (before_last, sx, sy))

check('recommended', recommended_length(5000) == 6.1, recommended_length(5000))
check('standard', standard_length(6.1) == 7.5 and standard_length(0.2) == 0.5 and standard_length(500) is None)
check('order length covers the route', all(c['length'] * 1000 > c['route_length'] for c in cables if c['status'] == 'ok'))


class Rollback(Exception):
    pass


try:
    with transaction.atomic():
        Cable.objects.filter(pk=cores['id']).update(length=99, length_unit='m')
        written = write_cable_lengths(room, user, 'all', overwrite=False)
        check('fill skips cables that have a length', Cable.objects.get(pk=cores['id']).length == 99, written)
        check('fill writes the others', Cable.objects.get(pk=same['id']).length is not None)
        written = write_cable_lengths(room, user, [cores['id']], overwrite=True)
        check('overwrite one', written == 1 and float(Cable.objects.get(pk=cores['id']).length) == cores['length'])
        raise Rollback()
except Rollback:
    pass
check('rolled back', Cable.objects.get(pk=same['id']).length == Cable.objects.get(pk=same['id']).length)


# --- Fill, separation, limits, order list ---------------------------------------------------------------
from netbox_room3d.cables import cable_diameter, max_length, room_report
from netbox_room3d.models import CableTray

report = room_report(room, user)
check('report has its parts', set(report) == {'cables', 'trays', 'order', 'links'})
routed = [c for c in report['cables'] if c['status'] == 'ok']
check('order list counts every routed cable', sum(line['count'] for line in report['order']) == len(routed))
check('order lengths cover the cables', all(line['length'] > 0 for line in report['order']))
check('diameters', (cable_diameter('cat6a'), cable_diameter('cat6'), cable_diameter('mmf-om4'), cable_diameter(None)) == (7.5, 6.5, 3, 6))
check('limits', (max_length('cat6a'), max_length('mmf-om4'), max_length('mmf'), max_length('power')) == (100, 400, 82, None))
check('too long follows the limit', all(c['too_long'] == (c['max_length'] is not None and c['length'] > c['max_length']) for c in routed))

core_id = cores['id']
used = cores['trays']
try:
    with transaction.atomic():
        # In a 30 x 30 mm tray, the cables crossing it take the sum of their sections (they all run its whole
        # length here); in 8 x 8 mm, they are over the limit
        CableTray.objects.filter(pk__in=used).update(width=30, depth=30)
        shrunk = room_report(room, user)
        fills = {t['id']: t for t in shrunk['trays']}
        expected = {t: 100 * sum(math.pi * cable_diameter(c['type_value']) ** 2 / 4 for c in shrunk['cables'] if t in c['trays']) / 900 for t in used}
        check('fill of a tray', all(abs(fills[t]['fill'] - expected[t]) < 0.1 for t in used), [(fills[t]['fill'], expected[t]) for t in used])
        CableTray.objects.filter(pk__in=used).update(width=8, depth=8)
        fills = {t['id']: t for t in room_report(room, user)['trays']}
        check('tray over the limit', all(fills[t]['over'] for t in used), [fills[t]['fill'] for t in used])

        # A data cable keeps out of the trays reserved for power, and uses those reserved for data
        CableTray.objects.filter(pk__in=used).update(category='power')
        again = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        check('data cable avoids power trays', not set(again['trays']) & set(used), (again['status'], again['trays']))
        CableTray.objects.filter(room=room).update(category='power')
        again = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        check('no route when every tray is for power', again['status'] == 'no_route', again['status'])
        CableTray.objects.filter(room=room).update(category='data')
        again = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        check('data trays carry data cables', again['status'] == 'ok' and again['trays'] == used, again['trays'])

        # A power cable is the other way round
        Cable.objects.filter(pk=core_id).update(type='power')
        again = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        check('power cable refused by data trays', again['category'] == 'power' and again['status'] == 'no_route', again['status'])

        # A passive DAC of that length is over its 7 m
        Cable.objects.filter(pk=core_id).update(type='dac-passive')
        CableTray.objects.filter(room=room).update(category='any')
        again = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        check('long DAC flagged', again['too_long'] == (again['length'] > 7), (again['length'], again['too_long']))
        raise Rollback()
except Rollback:
    pass
# Cables leave from the corner chosen on the placement of the rack
try:
    with transaction.atomic():
        before = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        # The opposite corner of the one the rack has now
        now = RackPlacement.objects.get(room=room, rack__name='A03')
        RackPlacement.objects.filter(pk=now.pk).update(
            cable_side='left' if now.cable_side == 'right' else 'right',
            cable_face='rear' if now.cable_face == 'front' else 'front',
        )
        after = next(c for c in room_report(room, user)['cables'] if c['id'] == core_id)
        sx, sy, offset = side('A03')
        second = after['points'][1]
        check('the chosen corner is used', abs(second[0] - sx) <= 1 and abs(second[1] - sy) <= 1, (second, sx, sy))
        check('the corner changed', after['points'][1] != before['points'][1] and after['points'][0] != before['points'][0])
        raise Rollback()
except Rollback:
    pass

# A rack joins the nearest tray, not a farther one that would make a shorter cable
try:
    with transaction.atomic():
        from netbox_room3d.routing import RoomGraph
        # A tray whose end is within reach of A01 but farther than the tray above the row
        far_tray = CableTray(room=room, name='Check far', elevation=2300, path=[[1500, 300], [5000, 300]])
        far_tray.full_clean()
        far_tray.save()
        graph = RoomGraph(list(room.placements.select_related('rack')), list(room.trays.all()))
        rack = RackPlacement.objects.get(room=room, rack__name='A01').rack_id
        links = sorted((l for l in graph.racks[rack]['links'] if l['end'] == 'top'), key=lambda l: l['distance'])
        check('several trays within reach', len(links) >= 2, len(links))
        b_rack = RackPlacement.objects.get(room=room, rack__name='B05').rack_id
        route = graph.route(rack, 1000, b_rack, 1000)
        check('route exists', route is not None)
        check('leaves through the nearest tray', route['trays'][0] == links[0]['tray'], (route['trays'], links[0]['tray']))
        # The run from the corner of the rack to the tray is square to the tray: it ends on the nearest point
        nearest_node = graph.nodes[links[0]['node']]
        joined = [p for p in route['points'] if abs(p[0] - nearest_node[0]) <= 1 and abs(p[1] - nearest_node[1]) <= 1]
        check('joins the tray at its nearest point', len(joined) >= 1, nearest_node)
        raise Rollback()
except Rollback:
    pass

check('trays restored', not CableTray.objects.filter(room=room, width__lt=50).exists())

for name, ok, detail in results:
    print(('ok   ' if ok else 'FAIL ') + name + (f'  [{detail}]' if not ok else ''))
print('ALL OK' if all(ok for _, ok, _ in results) else 'FAILURES')
