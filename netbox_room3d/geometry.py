"""
Sizes of NetBox objects in millimetres.
"""
from netbox.plugins import get_plugin_config

RACK_UNIT_MM = 44.45
INCH_MM = 25.4

# Outer width guessed from the rail-to-rail width (inches) when NetBox has no outer width
RAIL_WIDTH_TO_OUTER_MM = {
    10: 350,
    19: 600,
    21: 650,
    23: 700,
}


def _to_mm(value, unit):
    if value is None:
        return None
    return float(value) * INCH_MM if unit == 'in' else float(value)


def rack_dimensions(rack):
    """
    Return (width, depth, height) of a rack in millimetres. NetBox's outer dimensions are used
    when they are set, otherwise sensible defaults are derived from the rack's width and height in U.
    """
    width = _to_mm(rack.outer_width, rack.outer_unit)
    depth = _to_mm(rack.outer_depth, rack.outer_unit)
    height = _to_mm(rack.outer_height, rack.outer_unit)

    if not width:
        width = RAIL_WIDTH_TO_OUTER_MM.get(rack.width) or get_plugin_config('netbox_room3d', 'default_rack_width')
    if not depth:
        depth = get_plugin_config('netbox_room3d', 'default_rack_depth')
    if not height:
        height = rack.u_height * RACK_UNIT_MM + get_plugin_config('netbox_room3d', 'default_rack_extra_height')

    return float(width), float(depth), float(height)


def footprints_overlap(a, b, tolerance=1):
    """
    True when two (x_min, y_min, x_max, y_max) rectangles overlap by more than `tolerance` millimetres.
    Racks standing side by side share an edge and do not overlap.
    """
    return (
        min(a[2], b[2]) - max(a[0], b[0]) > tolerance and
        min(a[3], b[3]) - max(a[1], b[1]) > tolerance
    )
