from dcim.api.serializers import LocationSerializer, RackSerializer
from netbox.api.serializers import NetBoxModelSerializer, PrimaryModelSerializer

from ..models import CableTray, RackPlacement, Room

__all__ = ('CableTraySerializer', 'RackPlacementSerializer', 'RoomSerializer')


class RoomSerializer(PrimaryModelSerializer):
    location = LocationSerializer(nested=True)

    class Meta:
        model = Room
        fields = (
            'id', 'url', 'display_url', 'display', 'location', 'width', 'depth', 'height', 'raised_floor',
            'tile_size', 'description', 'owner', 'comments', 'tags', 'custom_fields', 'created', 'last_updated',
        )
        brief_fields = ('id', 'url', 'display', 'location')


class RackPlacementSerializer(NetBoxModelSerializer):
    room = RoomSerializer(nested=True)
    rack = RackSerializer(nested=True)

    class Meta:
        model = RackPlacement
        fields = (
            'id', 'url', 'display_url', 'display', 'room', 'rack', 'x', 'y', 'rotation', 'cable_side', 'cable_face',
            'tags', 'custom_fields',
            'created', 'last_updated',
        )
        brief_fields = ('id', 'url', 'display', 'room', 'rack', 'x', 'y', 'rotation')


class CableTraySerializer(PrimaryModelSerializer):
    room = RoomSerializer(nested=True)

    class Meta:
        model = CableTray
        fields = (
            'id', 'url', 'display_url', 'display', 'room', 'name', 'type', 'category', 'elevation', 'width', 'depth',
            'path',
            'length', 'description', 'owner', 'comments', 'tags', 'custom_fields', 'created', 'last_updated',
        )
        read_only_fields = ('length',)
        brief_fields = ('id', 'url', 'display', 'name', 'room')
