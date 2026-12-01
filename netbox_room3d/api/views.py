from rest_framework.decorators import action
from rest_framework.response import Response

from netbox.api.viewsets import NetBoxModelViewSet

from .. import filtersets
from ..models import CableTray, RackPlacement, Room
from ..cables import room_report
from ..jobs import pending
from ..scene import build_scene
from .serializers import CableTraySerializer, RackPlacementSerializer, RoomSerializer


class RoomViewSet(NetBoxModelViewSet):
    queryset = Room.objects.select_related('location__site')
    serializer_class = RoomSerializer
    filterset_class = filtersets.RoomFilterSet

    @action(detail=True, methods=['get'])
    def scene(self, request, pk=None):
        """
        Everything the 3D viewer needs to draw the room: its shape, the racks placed in it and their devices.
        """
        return Response(build_scene(self.get_object(), request.user))

    @action(detail=True, methods=['get'])
    def cables(self, request, pk=None):
        """
        The cables of the room with their routes and lengths, the fill of the trays and the list to order.
        """
        room = self.get_object()
        report = room_report(room, request.user)
        # Lengths still being computed by the background worker (see jobs.py)
        report['pending'] = pending(room.pk)
        return Response(report)


class RackPlacementViewSet(NetBoxModelViewSet):
    queryset = RackPlacement.objects.select_related('room__location', 'rack')
    serializer_class = RackPlacementSerializer
    filterset_class = filtersets.RackPlacementFilterSet


class CableTrayViewSet(NetBoxModelViewSet):
    queryset = CableTray.objects.select_related('room__location')
    serializer_class = CableTraySerializer
    filterset_class = filtersets.CableTrayFilterSet
