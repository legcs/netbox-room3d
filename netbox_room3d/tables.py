import django_tables2 as tables
from django.utils.translation import gettext_lazy as _

from netbox.tables import NetBoxTable, PrimaryModelTable, columns

from .models import CableTray, RackPlacement, Room

__all__ = ('CableTrayTable', 'RackPlacementTable', 'RoomTable')


class RoomTable(PrimaryModelTable):
    location = tables.Column(
        verbose_name=_('Room'),
        linkify=lambda record: record.get_absolute_url(),
    )
    site = tables.Column(
        accessor='location__site',
        verbose_name=_('Site'),
        linkify=True,
    )
    rack_count = columns.LinkedCountColumn(
        viewname='plugins:netbox_room3d:rackplacement_list',
        url_params={'room_id': 'pk'},
        verbose_name=_('Racks placed'),
    )
    tags = columns.TagColumn(
        url_name='plugins:netbox_room3d:room_list',
    )

    class Meta(PrimaryModelTable.Meta):
        model = Room
        fields = (
            'pk', 'id', 'location', 'site', 'width', 'depth', 'height', 'raised_floor', 'tile_size', 'rack_count',
            'description', 'comments', 'tags', 'created', 'last_updated', 'actions',
        )
        default_columns = ('location', 'site', 'width', 'depth', 'height', 'rack_count', 'description')


class RackPlacementTable(NetBoxTable):
    rack = tables.Column(
        verbose_name=_('Rack'),
        linkify=lambda record: record.get_absolute_url(),
    )
    room = tables.Column(
        verbose_name=_('Room'),
        linkify=True,
    )
    rotation = tables.Column(
        verbose_name=_('Rotation'),
    )
    tags = columns.TagColumn(
        url_name='plugins:netbox_room3d:rackplacement_list',
    )

    class Meta(NetBoxTable.Meta):
        model = RackPlacement
        fields = (
            'pk', 'id', 'rack', 'room', 'x', 'y', 'rotation', 'cable_side', 'cable_face', 'tags', 'created',
            'last_updated', 'actions',
        )
        default_columns = ('rack', 'room', 'x', 'y', 'rotation', 'cable_side', 'cable_face')


class CableTrayTable(PrimaryModelTable):
    name = tables.Column(
        verbose_name=_('Name'),
        linkify=True,
    )
    room = tables.Column(
        verbose_name=_('Room'),
        linkify=True,
    )
    type = tables.Column(
        verbose_name=_('Type'),
    )
    length = tables.Column(
        verbose_name=_('Length (mm)'),
        orderable=False,
    )
    tags = columns.TagColumn(
        url_name='plugins:netbox_room3d:cabletray_list',
    )

    class Meta(PrimaryModelTable.Meta):
        model = CableTray
        fields = (
            'pk', 'id', 'name', 'room', 'type', 'category', 'elevation', 'width', 'depth', 'length', 'description',
            'comments',
            'tags', 'created', 'last_updated', 'actions',
        )
        default_columns = ('name', 'room', 'type', 'category', 'elevation', 'width', 'length')
