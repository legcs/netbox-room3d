"""
End-to-end links: the paths NetBox traces from one device port to another through patch panels
(interface -> front port | rear port -> trunk -> rear port | front port -> interface).

For each link of a room: the cables it is made of, its total length, how many patch panels it goes through,
and the checks that only make sense on the whole link: the length of a copper channel (100 m for Ethernet,
whatever the number of cords), the number of connections of a copper channel, and the optical loss of a fibre
channel (attenuation of the fibre plus the loss of each mated connector pair).
"""
from decimal import Decimal

from django.contrib.contenttypes.models import ContentType
from django.db.models import Func, IntegerField

from dcim.models import Cable, CablePath, FrontPort
from netbox.plugins import get_plugin_config


def _setting(name):
    return get_plugin_config('netbox_room3d', name)


def _by_type(table, cable_type):
    """
    Value of `table` for a cable type: exact key first, then the longest key the type starts with.
    """
    if not cable_type:
        return None
    if cable_type in table:
        return table[cable_type]
    matches = [key for key in table if cable_type.startswith(key)]
    return table[max(matches, key=len)] if matches else None


def _is_fibre(cable_type):
    return bool(cable_type) and cable_type.startswith(('mmf', 'smf'))


def _is_copper(cable_type):
    return bool(cable_type) and cable_type.startswith('cat')


def _end(objects):
    """
    One end of a link: the port (or ports) NetBox names as origin or destination.
    """
    if not objects:
        return None
    port = objects[0]
    device = getattr(port, 'device', None)
    return {
        'device': device.pk if device else None,
        'device_name': (device.name or str(device)) if device else None,
        'rack': device.rack.name if device and device.rack_id else None,
        'rack_id': device.rack_id if device else None,
        'port': ', '.join(str(item) for item in objects),
        'url': device.get_absolute_url() if device else port.get_absolute_url(),
    }


def _load_objects(paths):
    """
    The objects of the nodes of `paths`, fetched in one query per kind of object (ports with their device and rack)
    instead of one per node: {"ct:id": object}.
    """
    by_type = {}
    for path in paths:
        for group in path.path:
            for node in group:
                ct_id, object_id = node.split(':')
                by_type.setdefault(int(ct_id), set()).add(int(object_id))
    found = {}
    for ct_id, ids in by_type.items():
        model = ContentType.objects.get_for_id(ct_id).model_class()
        if model is None:
            continue
        queryset = model.objects.filter(pk__in=ids)
        if any(field.name == 'device' for field in model._meta.get_fields()):
            queryset = queryset.select_related('device__rack')
        for obj in queryset:
            found[f'{ct_id}:{obj.pk}'] = obj
    return found


def room_links(room, cables, visible_cables):
    """
    The end-to-end links that use at least one cable of the room and more than one cable in all.
    `cables` are the cables of the room as room_report computes them (their recommended lengths are used for
    cables without a length in NetBox); `visible_cables` is the queryset of the cables the user may see.
    """
    known = {cable['id']: cable for cable in cables}
    if not known:
        return []
    cable_type = ContentType.objects.get_for_model(Cable)
    nodes = [f'{cable_type.pk}:{pk}' for pk in known]
    cable_prefix = f'{cable_type.pk}:'
    # A path of one cable has its two ends and the cable: three nodes, more only with several terminations a side.
    # Paths through patch panels have more; the rest are left in the database.
    paths = (
        CablePath.objects
        .filter(_nodes__overlap=nodes)
        .annotate(node_count=Func('_nodes', function='cardinality', output_field=IntegerField()))
        .filter(node_count__gt=3)
        .only('pk', 'path', '_nodes', 'is_complete', 'is_active')
    )

    # Each link is traced from both ends: keep one path per set of cables
    chosen = {}
    for path in paths:
        cable_ids = [int(node[len(cable_prefix):]) for node in path._nodes if node.startswith(cable_prefix)]
        if len(cable_ids) < 2:
            continue
        key = tuple(sorted(cable_ids))
        if key not in chosen:
            chosen[key] = (path, cable_ids)
    if not chosen:
        return []

    objects_by_node = _load_objects([path for path, _ids in chosen.values()])
    all_ids = {pk for key in chosen for pk in key}
    rows = {row['pk']: row for row in visible_cables.filter(pk__in=all_ids).values('pk', 'type', '_abs_length')}

    connector_loss = Decimal(str(_setting('connector_loss_db')))
    fibre_loss = _setting('fibre_loss')
    max_lengths = _setting('max_lengths')
    max_connections = _setting('max_copper_connections')

    links = {}
    for key, (path, cable_ids) in chosen.items():
        objects = [[objects_by_node[node] for node in group if node in objects_by_node] for group in path.path]
        a = _end(objects[0]) if objects else None
        b = _end(objects[-1]) if path.is_complete and objects else None
        passes = sum(1 for group in objects if group and isinstance(group[0], FrontPort))
        panels = []
        for group in objects:
            if group and isinstance(group[0], FrontPort):
                name = group[0].device.name
                if name not in panels:
                    panels.append(name)

        segments = []
        total = Decimal(0)
        unknown = 0
        for pk in cable_ids:
            row = rows.get(pk)
            computed = known.get(pk)
            if row and row['_abs_length'] is not None:
                length, source = Decimal(str(row['_abs_length'])), 'netbox'
            elif computed and computed['status'] == 'ok':
                length, source = Decimal(str(computed['length'])), 'computed'
            else:
                length, source = None, None
            if length is None:
                unknown += 1
            else:
                total += length
            segments.append({
                'id': pk,
                'label': computed['label'] if computed else f'#{pk}',
                'type': row['type'] if row else None,
                'length': float(length) if length is not None else None,
                'source': source,
                'in_room': pk in known,
            })

        types = [segment['type'] for segment in segments if segment['type']]
        limits = [limit for limit in (_by_type(max_lengths, kind) for kind in types) if limit is not None]
        max_length = min(limits) if limits else None

        # Optical loss: each fibre at its own attenuation, plus one mated pair per patch panel crossed
        loss = max_loss = None
        fibres = [segment for segment in segments if _is_fibre(segment['type'])]
        if fibres:
            loss = connector_loss * passes
            for segment in fibres:
                attenuation = _by_type(fibre_loss, segment['type'])
                if attenuation and segment['length'] is not None:
                    loss += Decimal(str(attenuation[0])) * Decimal(str(segment['length'])) / 1000
            budgets = [budget[1] for budget in (_by_type(fibre_loss, segment['type']) for segment in fibres) if budget]
            max_loss = min(budgets) if budgets else None

        copper = any(_is_copper(kind) for kind in types)
        links[key] = {
            'id': '-'.join(map(str, key)),
            'a': a,
            'b': b,
            'complete': path.is_complete,
            'active': path.is_active,
            'cables': segments,
            'cable_ids': cable_ids,
            'passes': passes,
            'panels': panels,
            'length': float(total) if not unknown else None,
            'partial_length': float(total),
            'unknown': unknown,
            'medium': 'fibre' if fibres else 'copper' if copper else None,
            'max_length': max_length,
            'too_long': bool(max_length is not None and not unknown and total > max_length),
            'loss': round(float(loss), 2) if loss is not None else None,
            'max_loss': max_loss,
            'over_loss': bool(loss is not None and max_loss is not None and loss > Decimal(str(max_loss))),
            'max_connections': max_connections if copper else None,
            'too_many_connections': bool(copper and max_connections is not None and passes > max_connections),
        }

    return sorted(links.values(), key=lambda link: ((link['a'] or {}).get('device_name') or '', link['id']))
