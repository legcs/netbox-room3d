import django_filters
from django.db.models import Q
from django.utils.translation import gettext_lazy as _

from dcim.models import Location, Rack, Site
from netbox.filtersets import NetBoxModelFilterSet, PrimaryModelFilterSet

from .choices import RotationChoices, TrayCategoryChoices, TrayTypeChoices
from .models import CableTray, RackPlacement, Room

__all__ = ('CableTrayFilterSet', 'RackPlacementFilterSet', 'RoomFilterSet')


class RoomFilterSet(PrimaryModelFilterSet):
    site_id = django_filters.ModelMultipleChoiceFilter(
        field_name='location__site',
        queryset=Site.objects.all(),
        label=_('Site (ID)'),
    )
    location_id = django_filters.ModelMultipleChoiceFilter(
        queryset=Location.objects.all(),
        label=_('Location (ID)'),
    )

    class Meta:
        model = Room
        fields = ('id', 'width', 'depth', 'height', 'raised_floor', 'tile_size', 'description')

    def search(self, queryset, name, value):
        if not value.strip():
            return queryset
        return queryset.filter(
            Q(location__name__icontains=value) |
            Q(description__icontains=value) |
            Q(comments__icontains=value)
        )


class RackPlacementFilterSet(NetBoxModelFilterSet):
    room_id = django_filters.ModelMultipleChoiceFilter(
        queryset=Room.objects.all(),
        label=_('Room (ID)'),
    )
    rack_id = django_filters.ModelMultipleChoiceFilter(
        queryset=Rack.objects.all(),
        label=_('Rack (ID)'),
    )
    rotation = django_filters.MultipleChoiceFilter(
        choices=RotationChoices,
    )

    class Meta:
        model = RackPlacement
        fields = ('id', 'x', 'y')

    def search(self, queryset, name, value):
        if not value.strip():
            return queryset
        return queryset.filter(
            Q(rack__name__icontains=value) |
            Q(room__location__name__icontains=value)
        )


class CableTrayFilterSet(PrimaryModelFilterSet):
    room_id = django_filters.ModelMultipleChoiceFilter(
        queryset=Room.objects.all(),
        label=_('Room (ID)'),
    )
    type = django_filters.MultipleChoiceFilter(
        choices=TrayTypeChoices,
    )

    class Meta:
        model = CableTray
        fields = ('id', 'name', 'category', 'elevation', 'width', 'depth', 'description')

    def search(self, queryset, name, value):
        if not value.strip():
            return queryset
        return queryset.filter(
            Q(name__icontains=value) |
            Q(description__icontains=value) |
            Q(room__location__name__icontains=value)
        )
