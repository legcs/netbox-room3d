"""
Lengths of the NetBox cables of a room, computed from where the racks stand and where the trays run,
with the checks that follow from them: fill of the trays, separation of power and data, cables too long
for their type, and the list of cables to order.
"""
import math
from decimal import Decimal

from django.contrib.contenttypes.models import ContentType
from django.db import transaction
from django.utils import timezone

from dcim.models import Cable, CableTermination, Device
from netbox.plugins import get_plugin_config

from .choices import TrayCategoryChoices
from .geometry import RACK_UNIT_MM, rack_dimensions
from .links import room_links
from .models import CableTray, ManagedCableLength
from .state import writing
from .routing import RoomGraph

STATUS_OK = 'ok'
STATUS_NO_DEVICE = 'no_device'     # an end of the cable is not on a device (circuit, power feed...)
STATUS_OUTSIDE = 'outside'         # an end is on a device that is not in a rack placed in this room
STATUS_NO_ROUTE = 'no_route'       # no tray joins the two racks

CATEGORY_DATA = 'data'
CATEGORY_POWER = 'power'
POWER_TERMINATIONS = {'powerport', 'poweroutlet', 'powerfeed'}


def _visible(queryset, user, action='view'):
    """
    What `user` may see of `queryset`; everything when there is no user (the server keeping lengths up to date).
    """
    return queryset if user is None else queryset.restrict(user, action)


def _setting(name):
    return get_plugin_config('netbox_room3d', name)


def _by_type(table, cable_type, default=None):
    """
    Value of `table` for a cable type: exact key first, then the longest key the type starts with.
    """
    if not cable_type:
        return default
    if cable_type in table:
        return table[cable_type]
    matches = [key for key in table if cable_type.startswith(key)]
    return table[max(matches, key=len)] if matches else default


def cable_diameter(cable_type):
    """
    Outer diameter of a cable of this type, in millimetres.
    """
    return float(_by_type(_setting('cable_diameters'), cable_type, _setting('default_cable_diameter')))


def max_length(cable_type):
    """
    Longest cable of this type that works, in metres, or None when there is no limit on record.
    """
    return _by_type(_setting('max_lengths'), cable_type)


def device_height(device, rack, rack_height):
    """
    Height above the floor of the middle of a device, in millimetres.
    """
    if device.position is None:
        return rack_height / 2
    u_height = float(device.device_type.u_height)
    position = float(device.position)
    if rack.desc_units:
        offset_u = rack.u_height - (position - rack.starting_unit) - u_height
    else:
        offset_u = position - rack.starting_unit
    base = max((rack_height - rack.u_height * RACK_UNIT_MM) / 2, 0)
    return base + (offset_u + u_height / 2) * RACK_UNIT_MM


def recommended_length(route_mm):
    """
    Length to order for a route, in metres: the route plus slack, rounded up to 10 cm.
    """
    total = route_mm * (1 + _setting('slack_percent') / 100) + 2 * _setting('termination_slack')
    return math.ceil(total / 100 - 1e-9) / 10


def standard_length(metres):
    """
    Shortest standard cable that is long enough, or None when none is.
    """
    for length in sorted(_setting('standard_lengths')):
        if length >= metres - 1e-9:
            return length
    return None


def _end(device):
    if device is None:
        return None
    return {
        'device': device.pk,
        'name': device.name or str(device),
        'url': device.get_absolute_url(),
        'rack': device.rack.name if device.rack_id else None,
        'rack_id': device.rack_id,
    }


def draft_trays(room, items):
    """
    Unsaved trays built from what the tray editor holds, to see what the cables would become before saving.
    Raises ValueError when an item cannot be read.
    """
    trays = []
    for item in items:
        path = [[float(x), float(y)] for x, y in item['path']]
        if len(path) < 2:
            raise ValueError('path')
        category = item.get('category') or TrayCategoryChoices.CATEGORY_ANY
        if category not in dict(TrayCategoryChoices.CHOICES):
            raise ValueError('category')
        trays.append(CableTray(
            pk=int(item['id']),
            room=room,
            name=str(item.get('name', ''))[:100],
            category=category,
            elevation=int(item['elevation']),
            width=max(int(item['width']), 1),
            depth=max(int(item['depth']), 1),
            path=path,
        ))
    return trays


def room_report(room, user, trays=None, links=True):
    """
    Everything computed for the cables of `room` that `user` may view:

    - 'cables': each cable with an end in a rack of the room, its route, lengths and warnings;
    - 'trays': each tray with the cables it carries and how full it is;
    - 'order': the cables to buy, grouped by type and standard length.

    `trays` replaces the saved trays of the room, to preview a change (see draft_trays).
    """
    placements = list(room.placements.select_related('rack'))
    trays = list(room.trays.all()) if trays is None else list(trays)
    graph = RoomGraph(placements, trays)
    racks = {placement.rack_id: placement.rack for placement in placements}
    heights = {rack_id: rack_dimensions(rack)[2] for rack_id, rack in racks.items()}

    # Trays a cable may not use, by category of cable
    forbidden = {
        CATEGORY_DATA: frozenset(t.pk for t in trays if t.category == TrayCategoryChoices.CATEGORY_POWER),
        CATEGORY_POWER: frozenset(t.pk for t in trays if t.category == TrayCategoryChoices.CATEGORY_DATA),
    }

    cables = list(
        _visible(Cable.objects.all(), user)
        .filter(terminations___rack__in=list(racks))
        .distinct()
        .order_by('pk')
    )

    ends = {}
    power = set()
    terminations = (
        CableTermination.objects
        .filter(cable__in=cables)
        .order_by('pk')
        .values_list('cable_id', 'cable_end', '_device_id', 'termination_type__model')
    )
    for cable_id, cable_end, device_id, model in terminations:
        ends.setdefault(cable_id, {'A': [], 'B': []})[cable_end].append(device_id)
        if model in POWER_TERMINATIONS:
            power.add(cable_id)

    device_ids = {device_id for sides in ends.values() for side in sides.values() for device_id in side if device_id}
    devices = {
        device.pk: device
        for device in _visible(Device.objects.all(), user)
        .filter(pk__in=device_ids)
        .select_related('device_type', 'rack')
    }

    # Section of cable lying in each stretch of tray: (tray id, node, node) -> mm²
    load = {}
    carried = {tray.pk: set() for tray in trays}

    results = []
    for cable in cables:
        sides = ends.get(cable.pk, {'A': [], 'B': []})
        a = devices.get(sides['A'][0]) if sides['A'] else None
        b = devices.get(sides['B'][0]) if sides['B'] else None
        current = float(cable._abs_length) if cable._abs_length is not None else None
        category = CATEGORY_POWER if cable.pk in power or cable.type == 'power' else CATEGORY_DATA
        limit = max_length(cable.type)

        result = {
            'id': cable.pk,
            'label': str(cable),
            'url': cable.get_absolute_url(),
            'type': cable.get_type_display() if cable.type else None,
            'type_value': cable.type or None,
            'category': category,
            'color': f'#{cable.color}' if cable.color else None,
            'a': _end(a),
            'b': _end(b),
            'current': current,
            'status': STATUS_OK,
            'route_length': None,
            'length': None,
            'standard': None,
            'max_length': limit,
            'short': False,
            'too_long': False,
            'points': [],
            'trays': [],
        }

        if a is None or b is None:
            result['status'] = STATUS_NO_DEVICE
        elif a.rack_id not in racks or b.rack_id not in racks:
            result['status'] = STATUS_OUTSIDE
        else:
            route = graph.route(
                a.rack_id, device_height(a, racks[a.rack_id], heights[a.rack_id]),
                b.rack_id, device_height(b, racks[b.rack_id], heights[b.rack_id]),
                forbidden=forbidden[category],
            )
            if route is None:
                result['status'] = STATUS_NO_ROUTE
            else:
                result['route_length'] = round(route['length'])
                result['length'] = recommended_length(route['length'])
                result['standard'] = standard_length(result['length'])
                result['short'] = current is not None and current * 1000 < route['length']
                result['too_long'] = limit is not None and result['length'] > limit
                result['points'] = route['points']
                result['trays'] = route['trays']

                section = math.pi * cable_diameter(cable.type) ** 2 / 4
                for segment in set(route['segments']):
                    load[segment] = load.get(segment, 0) + section
                for tray_id in route['trays']:
                    carried[tray_id].add(cable.pk)
        results.append(result)

    # A tray is as full as its fullest stretch
    limit_percent = _setting('max_fill_percent')
    fullest = {}
    for (tray_id, _a, _b), section in load.items():
        fullest[tray_id] = max(fullest.get(tray_id, 0), section)
    tray_results = []
    for tray in trays:
        capacity = tray.width * tray.depth
        fill = 100 * fullest.get(tray.pk, 0) / capacity if capacity else 0
        tray_results.append({
            'id': tray.pk,
            'name': tray.name,
            'url': tray.get_absolute_url(),
            'category': tray.category,
            'category_label': tray.get_category_display(),
            'width': tray.width,
            'depth': tray.depth,
            'elevation': tray.elevation,
            'length': tray.length,
            'cables': len(carried[tray.pk]),
            'fill': round(fill, 1),
            'max_fill': limit_percent,
            'over': fill > limit_percent,
        })

    # Cables to buy: by type and standard length; those longer than every standard length are listed one by one
    groups = {}
    for result in results:
        if result['status'] != STATUS_OK:
            continue
        length = result['standard'] if result['standard'] is not None else result['length']
        key = (result['type'] or '', length, result['standard'] is None)
        groups[key] = groups.get(key, 0) + 1
    order = [
        {'type': cable_type or None, 'length': length, 'custom': custom, 'count': count, 'total': round(length * count, 1)}
        for (cable_type, length, custom), count in sorted(groups.items())
    ]

    report = {'cables': results, 'trays': tray_results, 'order': order}
    if links:
        # End-to-end links through patch panels (see links.py)
        report['links'] = room_links(room, results, _visible(Cable.objects.all(), user))
    return report


def room_cables(room, user):
    """
    The cables of `room` with their route and lengths (see room_report).
    """
    return room_report(room, user, links=False)['cables']


def _computed(room, user=None, cable_ids=None):
    """
    {cable id: recommended length as a Decimal} for the routed cables of `room`.
    """
    return {
        item['id']: Decimal(str(item['length']))
        for item in room_cables(room, user)
        if item['status'] == STATUS_OK and (cable_ids is None or item['id'] in cable_ids)
    }


def _write(changes):
    """
    Store the lengths of [(cable, length in metres), ...] in NetBox's cables, in a few queries rather than a full
    save per cable (which also takes a snapshot and traces the cable again: about 10 ms each). A length does not
    change the path of a cable, so only its fields and the change log are written. As with NetBox, the change log
    is kept when the change comes from a request (a user); event rules are not triggered for these changes.
    Returns {cable id: length} for _remember.
    """
    if not changes:
        return {}
    from core.models import ObjectChange
    from netbox.config import get_config
    from netbox.context import current_request
    from utilities.conversion import to_meters
    from utilities.serialization import serialize_object

    request = current_request.get()
    log = request is not None
    exclude = ['last_updated'] if get_config().CHANGELOG_SKIP_EMPTY_CHANGES else []
    terminations = {}
    if log:
        for cable_id, cable_end, pk in (
            CableTermination.objects.filter(cable__in=[cable for cable, _length in changes])
            .values_list('cable_id', 'cable_end', 'pk')
        ):
            terminations.setdefault(cable_id, {'A': [], 'B': []})[cable_end].append(pk)

    def snapshot(cable):
        ends = terminations.get(cable.pk, {'A': [], 'B': []})
        return serialize_object(cable, exclude=exclude, extra={
            'a_terminations': sorted(ends['A']), 'b_terminations': sorted(ends['B']),
        })

    now = timezone.now()
    cables, records = [], []
    for cable, length in changes:
        before = snapshot(cable) if log else None
        cable.length = length
        cable.length_unit = 'm'
        cable._abs_length = to_meters(length, 'm')
        cable.last_updated = now
        cables.append(cable)
        if log:
            user = request.user if getattr(request.user, 'is_authenticated', False) else None
            records.append(ObjectChange(
                time=now,
                user=user,
                user_name=user.username if user else '',
                request_id=request.id,
                action='update',
                changed_object_type=ContentType.objects.get_for_model(Cable),
                changed_object_id=cable.pk,
                object_repr=str(cable)[:200],
                prechange_data=before,
                postchange_data=snapshot(cable),
            ))
    Cable.objects.bulk_update(cables, ['length', 'length_unit', '_abs_length', 'last_updated'], batch_size=500)
    if records:
        ObjectChange.objects.bulk_create(records, batch_size=500)
    return {cable.pk: length for cable, length in changes}


def write_cable_lengths(room, user, cable_ids='all', overwrite=False):
    """
    Store the recommended length in NetBox's cables. `cable_ids` is 'all' or a list of cable ids;
    cables that already have a length are skipped unless `overwrite` is set. `user` None writes as the server.
    Returns the number written.
    """
    computed = _computed(room, user, None if cable_ids == 'all' else set(cable_ids))
    done = {}
    changes = []
    with transaction.atomic(), writing():
        for cable in _visible(Cable.objects.all(), user, 'change').filter(pk__in=list(computed)).prefetch_related('tags'):
            if cable.length is not None and not overwrite:
                continue
            length = computed[cable.pk]
            if cable.length == length and cable.length_unit == 'm':
                # Already right: from now on it is kept up to date
                done[cable.pk] = length
                continue
            changes.append((cable, length))
        written = len(changes)
        done.update(_write(changes))
        _remember(done)
    return written


def adopt_lengths(room):
    """
    Before racks, devices or trays of `room` change: the cables whose length is the one computed now are
    kept up to date from then on, as if the plugin had written them. Returns the number of cables adopted.
    """
    computed = _computed(room)
    matching = {
        cable_id: length
        for cable_id, length in Cable.objects.filter(pk__in=list(computed), length__isnull=False, length_unit='m')
        .values_list('pk', 'length')
        if length == computed[cable_id]
    }
    return _remember(matching)


def _remember(lengths):
    """
    Record {cable id: length} as kept up to date by the plugin, in a few queries; only what differs from the
    record is written. Returns the number of cables recorded.
    """
    if not lengths:
        return 0
    known = dict(ManagedCableLength.objects.filter(cable_id__in=list(lengths)).values_list('cable_id', 'length'))
    now = timezone.now()
    changed = [ManagedCableLength(cable_id=pk, length=length, updated=now) for pk, length in lengths.items()
               if pk in known and known[pk] != length]
    new = [ManagedCableLength(cable_id=pk, length=length) for pk, length in lengths.items() if pk not in known]
    if changed:
        ManagedCableLength.objects.bulk_update(changed, ['length', 'updated'], batch_size=1000)
    if new:
        ManagedCableLength.objects.bulk_create(new, batch_size=1000, ignore_conflicts=True)
    return len(lengths)


def is_managed(cable, managed):
    """
    The plugin keeps the length of `cable` up to date: it wrote it (or adopted it) and nobody has changed it
    since. `managed` is {cable id: length the plugin last wrote}.
    """
    return cable.length is not None and cable.length_unit == 'm' and managed.get(cable.pk) == cable.length


def update_lengths(room, mode=None):
    """
    Bring the lengths of the cables of `room` in line with the room, as the `auto_lengths` setting says:
    'missing' fills the cables without a length, 'managed' also updates those the plugin keeps up to date,
    'off' does nothing. Lengths typed by hand are never changed. Returns the number written.
    """
    mode = mode or _setting('auto_lengths')
    if mode not in ('missing', 'managed'):
        return 0
    computed = _computed(room)
    managed = dict(
        ManagedCableLength.objects.filter(cable_id__in=list(computed)).values_list('cable_id', 'length')
    )
    changes = []
    with transaction.atomic(), writing():
        for cable in Cable.objects.filter(pk__in=list(computed)).prefetch_related('tags'):
            length = computed[cable.pk]
            if cable.length is None or (mode == 'managed' and is_managed(cable, managed) and cable.length != length):
                changes.append((cable, length))
        _remember(_write(changes))
    return len(changes)
