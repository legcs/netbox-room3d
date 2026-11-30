from django.core.exceptions import ValidationError
from django.core.validators import MinValueValidator
from django.db import models
from django.urls import reverse
from django.utils.translation import gettext_lazy as _

from netbox.models import NetBoxModel, PrimaryModel

from .choices import CableFaceChoices, CableSideChoices, RotationChoices, TrayCategoryChoices, TrayTypeChoices
from .geometry import footprints_overlap, rack_dimensions

__all__ = ('CableTray', 'ManagedCableLength', 'RackPlacement', 'Room')


class Room(PrimaryModel):
    """
    The physical shape of a NetBox location. All lengths are in millimetres. The origin is one
    corner of the room at floor level, X runs along the width and Y along the depth.
    """
    location = models.OneToOneField(
        to='dcim.Location',
        on_delete=models.CASCADE,
        related_name='room3d',
        verbose_name=_('location'),
    )
    width = models.PositiveIntegerField(
        verbose_name=_('width (mm)'),
        validators=[MinValueValidator(500)],
        help_text=_('Size of the room along the X axis'),
    )
    depth = models.PositiveIntegerField(
        verbose_name=_('depth (mm)'),
        validators=[MinValueValidator(500)],
        help_text=_('Size of the room along the Y axis'),
    )
    height = models.PositiveIntegerField(
        verbose_name=_('height (mm)'),
        default=3000,
        validators=[MinValueValidator(500)],
        help_text=_('From the floor the racks stand on to the ceiling'),
    )
    raised_floor = models.PositiveIntegerField(
        verbose_name=_('raised floor (mm)'),
        default=0,
        help_text=_('Depth of the void under the floor, 0 if there is none'),
    )
    tile_size = models.PositiveIntegerField(
        verbose_name=_('tile size (mm)'),
        default=600,
        validators=[MinValueValidator(50)],
        help_text=_('Size of a floor tile, used as the grid of the room'),
    )

    clone_fields = ('width', 'depth', 'height', 'raised_floor', 'tile_size')

    class Meta:
        ordering = ('location',)
        verbose_name = _('room')
        verbose_name_plural = _('rooms')

    def __str__(self):
        return str(self.location)

    def get_absolute_url(self):
        return reverse('plugins:netbox_room3d:room', args=[self.pk])

    @property
    def site(self):
        return self.location.site


class RackPlacement(NetBoxModel):
    """
    Where a rack stands in a room. (x, y) is the centre of the rack's footprint.
    """
    room = models.ForeignKey(
        to=Room,
        on_delete=models.CASCADE,
        related_name='placements',
        verbose_name=_('room'),
    )
    rack = models.OneToOneField(
        to='dcim.Rack',
        on_delete=models.CASCADE,
        related_name='room3d_placement',
        verbose_name=_('rack'),
    )
    x = models.PositiveIntegerField(
        verbose_name=_('X (mm)'),
        help_text=_('Centre of the rack along the width of the room'),
    )
    y = models.PositiveIntegerField(
        verbose_name=_('Y (mm)'),
        help_text=_('Centre of the rack along the depth of the room'),
    )
    rotation = models.PositiveSmallIntegerField(
        verbose_name=_('rotation'),
        choices=RotationChoices,
        default=RotationChoices.ROTATION_0,
        help_text=_('Direction faced by the front of the rack, clockwise seen from above'),
    )
    cable_side = models.CharField(
        verbose_name=_('cable side'),
        max_length=10,
        choices=CableSideChoices,
        default=CableSideChoices.SIDE_RIGHT,
        help_text=_('Side of the rack its cables run along, seen from the front'),
    )
    cable_face = models.CharField(
        verbose_name=_('cable face'),
        max_length=10,
        choices=CableFaceChoices,
        default=CableFaceChoices.FACE_FRONT,
        help_text=_('Face of the rack its cables are plugged on and leave from'),
    )

    clone_fields = ('room', 'rotation', 'cable_side', 'cable_face')

    class Meta:
        ordering = ('room', 'rack')
        verbose_name = _('rack placement')
        verbose_name_plural = _('rack placements')

    def __str__(self):
        return str(self.rack)

    def get_absolute_url(self):
        return reverse('plugins:netbox_room3d:rackplacement', args=[self.pk])

    @property
    def footprint(self):
        """
        (x_min, y_min, x_max, y_max) of the rack on the floor, rotation applied.
        """
        width, depth, _height = rack_dimensions(self.rack)
        if self.rotation in (RotationChoices.ROTATION_90, RotationChoices.ROTATION_270):
            width, depth = depth, width
        return (
            self.x - width / 2, self.y - depth / 2,
            self.x + width / 2, self.y + depth / 2,
        )

    def clean(self):
        super().clean()

        room = getattr(self, 'room', None)
        rack = getattr(self, 'rack', None)
        if room is None or rack is None or self.x is None or self.y is None:
            return

        # The rack must belong to the location of the room, or to one of its children (a row, a cage)
        location = room.location
        if rack.site_id != location.site_id:
            raise ValidationError({
                'rack': _('Rack {rack} is in site {site}, not in the site of this room.').format(
                    rack=rack, site=rack.site
                )
            })
        if rack.location_id is not None and rack.location_id != location.pk:
            if not location.get_descendants().filter(pk=rack.location_id).exists():
                raise ValidationError({
                    'rack': _('Rack {rack} is in location {location}, which is not part of this room.').format(
                        rack=rack, location=rack.location
                    )
                })

        # One millimetre of slack: centres are whole millimetres, half sizes are not always
        x_min, y_min, x_max, y_max = footprint = self.footprint
        if x_min < -1 or x_max > room.width + 1:
            raise ValidationError({'x': _('The rack does not fit within the width of the room.')})
        if y_min < -1 or y_max > room.depth + 1:
            raise ValidationError({'y': _('The rack does not fit within the depth of the room.')})

        # The layout editor checks the whole room at once and skips this
        if getattr(self, '_skip_overlap_check', False):
            return
        others = room.placements.exclude(pk=self.pk).select_related('rack')
        for other in others:
            if footprints_overlap(footprint, other.footprint):
                raise ValidationError(
                    _('The rack would overlap rack {rack}.').format(rack=other.rack)
                )


class CableTray(PrimaryModel):
    """
    A cable tray, ladder or trunking running through a room at a constant elevation. Its path is a list of
    [x, y] points in millimetres. Trays whose paths cross or touch are joined, whatever their elevations:
    cables are assumed to drop from one to the other.
    """
    room = models.ForeignKey(
        to=Room,
        on_delete=models.CASCADE,
        related_name='trays',
        verbose_name=_('room'),
    )
    name = models.CharField(
        verbose_name=_('name'),
        max_length=100,
    )
    type = models.CharField(
        verbose_name=_('type'),
        max_length=30,
        choices=TrayTypeChoices,
        default=TrayTypeChoices.TYPE_LADDER,
    )
    category = models.CharField(
        verbose_name=_('carries'),
        max_length=30,
        choices=TrayCategoryChoices,
        default=TrayCategoryChoices.CATEGORY_ANY,
        help_text=_('Reserve the tray for data or for power cables to keep them apart'),
    )
    elevation = models.IntegerField(
        verbose_name=_('elevation (mm)'),
        default=2300,
        help_text=_('Height of the bottom of the tray above the floor; negative under a raised floor'),
    )
    width = models.PositiveIntegerField(
        verbose_name=_('width (mm)'),
        default=300,
        validators=[MinValueValidator(10)],
    )
    depth = models.PositiveIntegerField(
        verbose_name=_('depth (mm)'),
        default=100,
        validators=[MinValueValidator(10)],
        help_text=_('Height of the sides of the tray'),
    )
    path = models.JSONField(
        verbose_name=_('path'),
        help_text=_('Points the tray goes through, as [x, y] in millimetres'),
    )

    clone_fields = ('room', 'type', 'category', 'elevation', 'width', 'depth')

    class Meta:
        ordering = ('room', 'name')
        constraints = (
            models.UniqueConstraint(fields=('room', 'name'), name='%(app_label)s_%(class)s_unique_room_name'),
        )
        verbose_name = _('cable tray')
        verbose_name_plural = _('cable trays')

    def __str__(self):
        return self.name

    def get_absolute_url(self):
        return reverse('plugins:netbox_room3d:cabletray', args=[self.pk])

    @property
    def length(self):
        """
        Length of the path in millimetres.
        """
        points = self.path or []
        return round(sum(
            ((bx - ax) ** 2 + (by - ay) ** 2) ** 0.5
            for (ax, ay), (bx, by) in zip(points, points[1:])
        ))

    def clean(self):
        super().clean()

        path = self.path
        valid = (
            isinstance(path, list) and len(path) >= 2 and
            all(
                isinstance(point, (list, tuple)) and len(point) == 2 and
                all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in point)
                for point in path
            )
        )
        if not valid:
            raise ValidationError({'path': _('The path needs at least two points, each made of an X and a Y.')})
        self.path = [[round(x), round(y)] for x, y in path]
        if any(a == b for a, b in zip(self.path, self.path[1:])):
            raise ValidationError({'path': _('Two consecutive points of the path are identical.')})

        room = getattr(self, 'room', None)
        if room is None:
            return
        for x, y in self.path:
            if not (0 <= x <= room.width and 0 <= y <= room.depth):
                raise ValidationError({
                    'path': _('Point ({x}, {y}) is outside the room.').format(x=x, y=y)
                })
        if self.elevation is not None:
            if self.elevation + self.depth > room.height:
                raise ValidationError({'elevation': _('The tray would be above the ceiling.')})
            if self.elevation < -room.raised_floor:
                raise ValidationError({'elevation': _('The tray would be below the raised floor void.')})


class ManagedCableLength(models.Model):
    """
    The length this plugin last wrote into a NetBox cable. While the cable still has that length, nobody has
    changed it by hand, and the plugin keeps it up to date when racks, devices or trays move.
    """
    cable = models.OneToOneField(
        to='dcim.Cable',
        on_delete=models.CASCADE,
        related_name='room3d_length',
        primary_key=True,
    )
    length = models.DecimalField(
        verbose_name=_('length (m)'),
        max_digits=8,
        decimal_places=2,
    )
    updated = models.DateTimeField(
        auto_now=True,
    )

    class Meta:
        verbose_name = _('managed cable length')
        verbose_name_plural = _('managed cable lengths')

    def __str__(self):
        return f'{self.cable}: {self.length} m'
