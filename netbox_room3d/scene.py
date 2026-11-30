"""
Builds the description of a room that the 3D viewer draws. Everything is plain data in millimetres,
so the same description can feed a 2D plan, the REST API or the cable routing of later versions.
"""
from dcim.models import Device, Rack

from .geometry import RACK_UNIT_MM, rack_dimensions


def _device(device, rack):
    device_type = device.device_type
    u_height = float(device_type.u_height)
    position = float(device.position)

    # Height of the bottom of the device above the bottom of the rails, in U
    if rack.desc_units:
        offset_u = rack.u_height - (position - rack.starting_unit) - u_height
    else:
        offset_u = position - rack.starting_unit

    return {
        'id': device.pk,
        'name': device.name or str(device),
        'url': device.get_absolute_url(),
        'position': position,
        'u_height': u_height,
        'offset': offset_u * RACK_UNIT_MM,
        'height': u_height * RACK_UNIT_MM,
        'face': device.face or 'front',
        'full_depth': device_type.is_full_depth,
        'model': str(device_type),
        'role': str(device.role) if device.role_id else None,
        'color': f'#{device.role.color}' if device.role_id and device.role.color else None,
        'status': device.status,
        'status_label': device.get_status_display(),
        'status_color': device.get_status_color(),
    }


def _rack(rack, devices):
    width, depth, height = rack_dimensions(rack)
    rack_devices = [_device(d, rack) for d in devices if d.device_type.u_height]
    used_u = sum(d['u_height'] for d in rack_devices)
    return {
        'id': rack.pk,
        'name': rack.name,
        'url': rack.get_absolute_url(),
        'width': width,
        'depth': depth,
        'height': height,
        'u_height': rack.u_height,
        'starting_unit': rack.starting_unit,
        'desc_units': rack.desc_units,
        'rails_height': rack.u_height * RACK_UNIT_MM,
        'status': rack.status,
        'status_label': rack.get_status_display(),
        'status_color': rack.get_status_color(),
        'role': str(rack.role) if rack.role_id else None,
        'color': f'#{rack.role.color}' if rack.role_id and rack.role.color else None,
        'used_u': used_u,
        'utilization': round(100 * used_u / rack.u_height) if rack.u_height else 0,
        'devices': rack_devices,
    }


def build_scene(room, user):
    """
    Return the scene of `room` as a dict, limited to what `user` is allowed to view.
    """
    racks = Rack.objects.restrict(user, 'view')
    devices = Device.objects.restrict(user, 'view')

    placements = list(
        room.placements
        .filter(rack__in=racks)
        .select_related('rack', 'rack__role')
    )

    # Racks of the location (and of its child locations) that have not been placed yet
    unplaced = list(
        racks
        .filter(
            location__in=room.location.get_descendants(include_self=True),
            room3d_placement__isnull=True,
        )
        .select_related('role')
        .order_by('name')
    )

    rack_ids = [p.rack_id for p in placements] + [r.pk for r in unplaced]
    devices_by_rack = {}
    racked = (
        devices
        .filter(rack_id__in=rack_ids, position__isnull=False)
        .select_related('device_type', 'device_type__manufacturer', 'role')
    )
    for device in racked:
        devices_by_rack.setdefault(device.rack_id, []).append(device)

    scene_racks = []
    for placement in placements:
        scene_racks.append({
            **_rack(placement.rack, devices_by_rack.get(placement.rack_id, [])),
            'x': placement.x,
            'y': placement.y,
            'rotation': placement.rotation,
            'cable_side': placement.cable_side,
            'cable_face': placement.cable_face,
        })

    # Placements of racks the user cannot view still take room on the floor
    hidden = [
        {'footprint': p.footprint}
        for p in room.placements.exclude(rack__in=racks).select_related('rack')
    ]

    return {
        'room': {
            'id': room.pk,
            'name': str(room),
            'width': room.width,
            'depth': room.depth,
            'height': room.height,
            'raised_floor': room.raised_floor,
            'tile_size': room.tile_size,
        },
        'racks': scene_racks,
        'unplaced': [_rack(rack, devices_by_rack.get(rack.pk, [])) for rack in unplaced],
        'hidden': hidden,
        'trays': [
            {
                'id': tray.pk,
                'name': tray.name,
                'url': tray.get_absolute_url(),
                'type': tray.get_type_display(),
                'type_value': tray.type,
                'category': tray.category,
                'category_label': tray.get_category_display(),
                'elevation': tray.elevation,
                'width': tray.width,
                'depth': tray.depth,
                'length': tray.length,
                'path': tray.path,
            }
            for tray in room.trays.all()
        ],
    }
