from netbox.api.routers import NetBoxRouter

from .views import CableTrayViewSet, RackPlacementViewSet, RoomViewSet

app_name = 'netbox_room3d'

router = NetBoxRouter()
router.register('rooms', RoomViewSet)
router.register('rack-placements', RackPlacementViewSet)
router.register('cable-trays', CableTrayViewSet)

urlpatterns = router.urls
