from django import forms
from django.utils.translation import gettext_lazy as _

from dcim.models import Location, Rack, Site
from netbox.forms import (
    NetBoxModelBulkEditForm, NetBoxModelFilterSetForm, NetBoxModelForm, PrimaryModelBulkEditForm,
    PrimaryModelFilterSetForm, PrimaryModelForm,
)
from utilities.forms import add_blank_choice
from utilities.forms.fields import CommentField, DynamicModelChoiceField, DynamicModelMultipleChoiceField, TagFilterField
from utilities.forms.rendering import FieldSet

from .choices import CableFaceChoices, CableSideChoices, RotationChoices, TrayCategoryChoices, TrayTypeChoices
from .models import CableTray, RackPlacement, Room

__all__ = (
    'CableTrayBulkEditForm', 'CableTrayFilterForm', 'CableTrayForm', 'RackPlacementBulkEditForm',
    'RackPlacementFilterForm', 'RackPlacementForm', 'RoomBulkEditForm', 'RoomFilterForm', 'RoomForm',
)


class RoomForm(PrimaryModelForm):
    site = DynamicModelChoiceField(
        label=_('Site'),
        queryset=Site.objects.all(),
        required=False,
    )
    location = DynamicModelChoiceField(
        label=_('Location'),
        queryset=Location.objects.all(),
        query_params={'site_id': '$site'},
    )
    comments = CommentField()

    fieldsets = (
        FieldSet('site', 'location', 'description', 'tags', name=_('Room')),
        FieldSet('width', 'depth', 'height', name=_('Dimensions')),
        FieldSet('raised_floor', 'tile_size', name=_('Floor')),
    )

    class Meta:
        model = Room
        fields = (
            'site', 'location', 'description', 'width', 'depth', 'height', 'raised_floor', 'tile_size', 'owner',
            'comments', 'tags',
        )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if self.instance.pk and 'site' not in self.initial:
            self.initial['site'] = self.instance.location.site_id


class RackPlacementForm(NetBoxModelForm):
    room = DynamicModelChoiceField(
        label=_('Room'),
        queryset=Room.objects.all(),
    )
    rack = DynamicModelChoiceField(
        label=_('Rack'),
        queryset=Rack.objects.all(),
    )

    fieldsets = (
        FieldSet('room', 'rack', 'tags', name=_('Rack placement')),
        FieldSet('x', 'y', 'rotation', name=_('Position')),
        FieldSet('cable_side', 'cable_face', name=_('Cables')),
    )

    class Meta:
        model = RackPlacement
        fields = ('room', 'rack', 'x', 'y', 'rotation', 'cable_side', 'cable_face', 'tags')


class RoomFilterForm(PrimaryModelFilterSetForm):
    model = Room
    fieldsets = (
        FieldSet('q', 'filter_id', 'tag'),
        FieldSet('site_id', 'location_id', name=_('Location')),
        FieldSet('owner_group_id', 'owner_id', name=_('Ownership')),
    )
    site_id = DynamicModelMultipleChoiceField(
        label=_('Site'),
        queryset=Site.objects.all(),
        required=False,
    )
    location_id = DynamicModelMultipleChoiceField(
        label=_('Location'),
        queryset=Location.objects.all(),
        required=False,
        query_params={'site_id': '$site_id'},
    )
    tag = TagFilterField(model)


class RackPlacementFilterForm(NetBoxModelFilterSetForm):
    model = RackPlacement
    fieldsets = (
        FieldSet('q', 'filter_id', 'tag'),
        FieldSet('room_id', 'rotation', name=_('Rack placement')),
    )
    room_id = DynamicModelMultipleChoiceField(
        label=_('Room'),
        queryset=Room.objects.all(),
        required=False,
    )
    rotation = forms.MultipleChoiceField(
        label=_('Rotation'),
        choices=RotationChoices,
        required=False,
    )
    tag = TagFilterField(model)


class CableTrayForm(PrimaryModelForm):
    room = DynamicModelChoiceField(
        label=_('Room'),
        queryset=Room.objects.all(),
    )
    path_text = forms.CharField(
        label=_('Tray path'),
        widget=forms.Textarea(attrs={'rows': 5, 'class': 'font-monospace'}),
        help_text=_('One point per line, as "X, Y" in millimetres from the origin of the room'),
    )
    comments = CommentField()

    fieldsets = (
        FieldSet('room', 'name', 'type', 'category', 'description', 'tags', name=_('Cable tray')),
        FieldSet('elevation', 'width', 'depth', name=_('Dimensions')),
        FieldSet('path_text', name=_('Tray path')),
    )

    class Meta:
        model = CableTray
        fields = (
            'room', 'name', 'type', 'category', 'description', 'elevation', 'width', 'depth', 'owner', 'comments', 'tags',
        )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if self.instance.pk and self.instance.path:
            self.initial.setdefault('path_text', '\n'.join(f'{x}, {y}' for x, y in self.instance.path))

    def clean_path_text(self):
        points = []
        for number, line in enumerate(self.cleaned_data['path_text'].splitlines(), start=1):
            line = line.strip()
            if not line:
                continue
            parts = line.replace(';', ',').replace('\t', ',').split(',')
            try:
                x, y = (float(part) for part in parts)
            except ValueError:
                raise forms.ValidationError(_('Line {number}: "X, Y" expected.').format(number=number))
            points.append([round(x), round(y)])
        return points

    def clean(self):
        # The path is not a form field of its own: hand it to the instance before the model is validated
        super().clean()
        if 'path_text' in self.cleaned_data:
            self.instance.path = self.cleaned_data['path_text']
        return self.cleaned_data

    def _post_clean(self):
        super()._post_clean()
        # Errors raised by the model about the path belong to the text field
        if 'path' in self.errors:
            for error in self.errors.pop('path'):
                self.add_error('path_text', error)


class CableTrayFilterForm(PrimaryModelFilterSetForm):
    model = CableTray
    fieldsets = (
        FieldSet('q', 'filter_id', 'tag'),
        FieldSet('room_id', 'type', name=_('Cable tray')),
        FieldSet('owner_group_id', 'owner_id', name=_('Ownership')),
    )
    room_id = DynamicModelMultipleChoiceField(
        label=_('Room'),
        queryset=Room.objects.all(),
        required=False,
    )
    type = forms.MultipleChoiceField(
        label=_('Type'),
        choices=TrayTypeChoices,
        required=False,
    )
    tag = TagFilterField(model)


#
# Bulk edit
#

class RoomBulkEditForm(PrimaryModelBulkEditForm):
    height = forms.IntegerField(label=_('Height (mm)'), min_value=500, required=False)
    raised_floor = forms.IntegerField(label=_('Raised floor (mm)'), min_value=0, required=False)
    tile_size = forms.IntegerField(label=_('Tile size (mm)'), min_value=50, required=False)

    model = Room
    fieldsets = (
        FieldSet('height', 'raised_floor', 'tile_size', 'description', name=_('Room')),
    )
    nullable_fields = ('description', 'comments')


class RackPlacementBulkEditForm(NetBoxModelBulkEditForm):
    rotation = forms.TypedChoiceField(
        label=_('Rotation'),
        choices=add_blank_choice(RotationChoices),
        coerce=int,
        empty_value=None,
        required=False,
    )
    cable_side = forms.ChoiceField(
        label=_('Cable side'),
        choices=add_blank_choice(CableSideChoices),
        required=False,
        help_text=_('Side of the rack its cables run along, seen from the front'),
    )
    cable_face = forms.ChoiceField(
        label=_('Cable face'),
        choices=add_blank_choice(CableFaceChoices),
        required=False,
        help_text=_('Face of the rack its cables are plugged on and leave from'),
    )

    model = RackPlacement
    fieldsets = (
        FieldSet('rotation', name=_('Position')),
        FieldSet('cable_side', 'cable_face', name=_('Cables')),
    )
    nullable_fields = ()


class CableTrayBulkEditForm(PrimaryModelBulkEditForm):
    type = forms.ChoiceField(label=_('Type'), choices=add_blank_choice(TrayTypeChoices), required=False)
    category = forms.ChoiceField(label=_('Carries'), choices=add_blank_choice(TrayCategoryChoices), required=False)
    elevation = forms.IntegerField(label=_('Elevation (mm)'), required=False)
    width = forms.IntegerField(label=_('Width (mm)'), min_value=10, required=False)
    depth = forms.IntegerField(label=_('Depth (mm)'), min_value=10, required=False)

    model = CableTray
    fieldsets = (
        FieldSet('type', 'category', 'description', name=_('Cable tray')),
        FieldSet('elevation', 'width', 'depth', name=_('Dimensions')),
    )
    nullable_fields = ('description', 'comments')
