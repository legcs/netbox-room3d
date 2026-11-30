from django.urls import include, path

from utilities.urls import get_model_urls

from . import views  # noqa: F401  (registers the model views)

urlpatterns = [
    path('rooms/<int:pk>/layout/', views.RoomLayoutView.as_view(), name='room_layout'),
    path('rooms/<int:pk>/cable-lengths/', views.RoomCableLengthsView.as_view(), name='room_cable_lengths'),
    path('rooms/<int:pk>/cable-preview/', views.RoomCablePreviewView.as_view(), name='room_cable_preview'),
    path('rooms/', include(get_model_urls('netbox_room3d', 'room', detail=False))),
    path('rooms/<int:pk>/', include(get_model_urls('netbox_room3d', 'room'))),
    path('cable-trays/', include(get_model_urls('netbox_room3d', 'cabletray', detail=False))),
    path('cable-trays/<int:pk>/', include(get_model_urls('netbox_room3d', 'cabletray'))),
    path('rack-placements/', include(get_model_urls('netbox_room3d', 'rackplacement', detail=False))),
    path('rack-placements/<int:pk>/', include(get_model_urls('netbox_room3d', 'rackplacement'))),
]
