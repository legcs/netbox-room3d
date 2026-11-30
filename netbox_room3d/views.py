import json
from pathlib import Path

from django.core.exceptions import PermissionDenied
from django.db.models import Count
from django.http import JsonResponse
from django.shortcuts import get_object_or_404
from django.views.generic import View
from django.utils.translation import gettext, gettext_lazy as _

from extras.ui.panels import CustomFieldsPanel, TagsPanel
from netbox.ui import actions, attrs, layout, panels
from netbox.plugins import get_plugin_config
from netbox.views import generic
from utilities.views import ViewTab, register_model_view

from . import filtersets, forms, tables
from .cables import draft_trays, room_report, write_cable_lengths
from .js_strings import JS_STRINGS
from .layout import LayoutError, apply_layout
from .models import CableTray, RackPlacement, Room
from .scene import build_scene


#
# Panels
#

class RoomPanel(panels.ObjectAttributesPanel):
    location = attrs.RelatedObjectAttr('location', linkify=True)
    site = attrs.RelatedObjectAttr('location.site', linkify=True, label=_('Site'))
    description = attrs.TextAttr('description')


class RoomDimensionsPanel(panels.ObjectAttributesPanel):
    title = _('Dimensions')

    width = attrs.NumericAttr('width', label=_('Width (mm)'))
    depth = attrs.NumericAttr('depth', label=_('Depth (mm)'))
    height = attrs.NumericAttr('height', label=_('Height (mm)'))
    raised_floor = attrs.NumericAttr('raised_floor', label=_('Raised floor (mm)'))
    tile_size = attrs.NumericAttr('tile_size', label=_('Tile size (mm)'))


class RackPlacementPanel(panels.ObjectAttributesPanel):
    room = attrs.RelatedObjectAttr('room', linkify=True)
    rack = attrs.RelatedObjectAttr('rack', linkify=True)
    x = attrs.NumericAttr('x', label=_('X (mm)'))
    y = attrs.NumericAttr('y', label=_('Y (mm)'))
    rotation = attrs.ChoiceAttr('rotation')
    cable_side = attrs.ChoiceAttr('cable_side')
    cable_face = attrs.ChoiceAttr('cable_face')


#
# Rooms
#

@register_model_view(Room, 'list', path='', detail=False)
class RoomListView(generic.ObjectListView):
    queryset = Room.objects.annotate(rack_count=Count('placements'))
    filterset = filtersets.RoomFilterSet
    filterset_form = forms.RoomFilterForm
    table = tables.RoomTable


@register_model_view(Room)
class RoomView(generic.ObjectView):
    queryset = Room.objects.all()
    template_name = 'generic/object.html'
    layout = layout.SimpleLayout(
        left_panels=[
            RoomPanel(),
            RoomDimensionsPanel(),
            TagsPanel(),
            CustomFieldsPanel(),
            panels.CommentsPanel(),
        ],
        right_panels=[
            panels.ObjectsTablePanel(
                model='netbox_room3d.RackPlacement',
                title=_('Racks placed'),
                filters={'room_id': lambda ctx: ctx['object'].pk},
                actions=[
                    actions.AddObject(
                        'netbox_room3d.RackPlacement',
                        url_params={'room': lambda ctx: ctx['object'].pk},
                    ),
                ],
            ),
        ],
    )


@register_model_view(Room, '3d', path='3d')
class Room3DView(generic.ObjectView):
    queryset = Room.objects.all()
    template_name = 'netbox_room3d/room_3d.html'
    tab = ViewTab(
        label=_('3D view'),
        badge=lambda obj: obj.placements.count(),
        permission='netbox_room3d.view_room',
        weight=500,
        hide_if_empty=False,
    )

    def get_extra_context(self, request, instance):
        user = request.user
        # Static files are cached for a day by the server: tie their address to the file, so that a new
        # script is fetched as soon as it changes
        static = Path(__file__).parent / 'static' / 'netbox_room3d'
        return {
            'static_version': max(int((static / name).stat().st_mtime) for name in ('room3d.js', 'room3d.css')),
            # Texts of the script, in the language of the user
            'room3d_i18n': {text: gettext(text) for text in JS_STRINGS},
            'can_add_tray': user.has_perm('netbox_room3d.add_cabletray'),
            'can_change_tray': user.has_perm('netbox_room3d.change_cabletray'),
            'can_change_cable': user.has_perm('dcim.change_cable'),
            'auto_lengths': get_plugin_config('netbox_room3d', 'auto_lengths'),
            'can_edit_layout': any(
                user.has_perm(f'netbox_room3d.{action}_rackplacement') for action in ('add', 'change', 'delete')
            ),
        }


class RoomLayoutView(View):
    """
    Receives the whole layout of a room from the placement editor and saves it in one transaction.
    """
    def post(self, request, pk):
        if not request.user.is_authenticated:
            return JsonResponse({'errors': [{'rack': None, 'message': _('Authentication required.')}]}, status=403)
        room = get_object_or_404(Room.objects.restrict(request.user, 'view'), pk=pk)
        try:
            payload = json.loads(request.body)
            created, updated, deleted = apply_layout(room, request.user, payload.get('placements'))
        except (ValueError, AttributeError):
            return JsonResponse({'errors': [{'rack': None, 'message': _('Invalid request.')}]}, status=400)
        except LayoutError as error:
            return JsonResponse({'errors': error.errors}, status=400)
        except PermissionDenied as error:
            return JsonResponse({'errors': [{'rack': None, 'message': str(error)}]}, status=403)
        return JsonResponse({
            'created': created,
            'updated': updated,
            'deleted': deleted,
            'scene': build_scene(room, request.user),
        })


@register_model_view(Room, 'add', detail=False)
@register_model_view(Room, 'edit')
class RoomEditView(generic.ObjectEditView):
    queryset = Room.objects.all()
    form = forms.RoomForm


@register_model_view(Room, 'delete')
class RoomDeleteView(generic.ObjectDeleteView):
    queryset = Room.objects.all()


@register_model_view(Room, 'bulk_edit', path='edit', detail=False)
class RoomBulkEditView(generic.BulkEditView):
    queryset = Room.objects.annotate(rack_count=Count('placements'))
    filterset = filtersets.RoomFilterSet
    table = tables.RoomTable
    form = forms.RoomBulkEditForm


@register_model_view(Room, 'bulk_delete', path='delete', detail=False)
class RoomBulkDeleteView(generic.BulkDeleteView):
    queryset = Room.objects.all()
    filterset = filtersets.RoomFilterSet
    table = tables.RoomTable


#
# Rack placements
#

@register_model_view(RackPlacement, 'list', path='', detail=False)
class RackPlacementListView(generic.ObjectListView):
    queryset = RackPlacement.objects.select_related('room__location', 'rack')
    filterset = filtersets.RackPlacementFilterSet
    filterset_form = forms.RackPlacementFilterForm
    table = tables.RackPlacementTable


@register_model_view(RackPlacement)
class RackPlacementView(generic.ObjectView):
    queryset = RackPlacement.objects.all()
    template_name = 'generic/object.html'
    layout = layout.SimpleLayout(
        left_panels=[
            RackPlacementPanel(),
        ],
        right_panels=[
            TagsPanel(),
            CustomFieldsPanel(),
        ],
    )


@register_model_view(RackPlacement, 'add', detail=False)
@register_model_view(RackPlacement, 'edit')
class RackPlacementEditView(generic.ObjectEditView):
    queryset = RackPlacement.objects.all()
    form = forms.RackPlacementForm


@register_model_view(RackPlacement, 'delete')
class RackPlacementDeleteView(generic.ObjectDeleteView):
    queryset = RackPlacement.objects.all()


@register_model_view(RackPlacement, 'bulk_edit', path='edit', detail=False)
class RackPlacementBulkEditView(generic.BulkEditView):
    queryset = RackPlacement.objects.select_related('room__location', 'rack')
    filterset = filtersets.RackPlacementFilterSet
    table = tables.RackPlacementTable
    form = forms.RackPlacementBulkEditForm


@register_model_view(RackPlacement, 'bulk_delete', path='delete', detail=False)
class RackPlacementBulkDeleteView(generic.BulkDeleteView):
    queryset = RackPlacement.objects.all()
    filterset = filtersets.RackPlacementFilterSet
    table = tables.RackPlacementTable


#
# Cable trays
#

class CableTrayPanel(panels.ObjectAttributesPanel):
    room = attrs.RelatedObjectAttr('room', linkify=True)
    name = attrs.TextAttr('name')
    type = attrs.ChoiceAttr('type')
    category = attrs.ChoiceAttr('category')
    description = attrs.TextAttr('description')


class CableTrayDimensionsPanel(panels.ObjectAttributesPanel):
    title = _('Dimensions')

    elevation = attrs.NumericAttr('elevation', label=_('Elevation (mm)'))
    width = attrs.NumericAttr('width', label=_('Width (mm)'))
    depth = attrs.NumericAttr('depth', label=_('Depth (mm)'))
    length = attrs.NumericAttr('length', label=_('Length (mm)'))


@register_model_view(CableTray, 'list', path='', detail=False)
class CableTrayListView(generic.ObjectListView):
    queryset = CableTray.objects.select_related('room__location')
    filterset = filtersets.CableTrayFilterSet
    filterset_form = forms.CableTrayFilterForm
    table = tables.CableTrayTable


@register_model_view(CableTray)
class CableTrayView(generic.ObjectView):
    queryset = CableTray.objects.all()
    template_name = 'generic/object.html'
    layout = layout.SimpleLayout(
        left_panels=[
            CableTrayPanel(),
            CableTrayDimensionsPanel(),
            TagsPanel(),
        ],
        right_panels=[
            panels.JSONPanel('path', title=_('Tray path')),
            CustomFieldsPanel(),
            panels.CommentsPanel(),
        ],
    )


@register_model_view(CableTray, 'add', detail=False)
@register_model_view(CableTray, 'edit')
class CableTrayEditView(generic.ObjectEditView):
    queryset = CableTray.objects.all()
    form = forms.CableTrayForm


@register_model_view(CableTray, 'delete')
class CableTrayDeleteView(generic.ObjectDeleteView):
    queryset = CableTray.objects.all()


@register_model_view(CableTray, 'bulk_edit', path='edit', detail=False)
class CableTrayBulkEditView(generic.BulkEditView):
    queryset = CableTray.objects.select_related('room__location')
    filterset = filtersets.CableTrayFilterSet
    table = tables.CableTrayTable
    form = forms.CableTrayBulkEditForm


@register_model_view(CableTray, 'bulk_delete', path='delete', detail=False)
class CableTrayBulkDeleteView(generic.BulkDeleteView):
    queryset = CableTray.objects.all()
    filterset = filtersets.CableTrayFilterSet
    table = tables.CableTrayTable


#
# Cable lengths
#

class RoomCableLengthsView(View):
    """
    Writes the lengths computed from the room into NetBox's cables.
    Body: {"cables": [ids] or "all", "overwrite": bool}
    """
    def post(self, request, pk):
        if not request.user.is_authenticated:
            return JsonResponse({'errors': [{'message': _('Authentication required.')}]}, status=403)
        room = get_object_or_404(Room.objects.restrict(request.user, 'view'), pk=pk)
        if not request.user.has_perm('dcim.change_cable'):
            return JsonResponse({'errors': [{'message': _('You are not allowed to change cables.')}]}, status=403)
        try:
            payload = json.loads(request.body)
            cables = payload.get('cables', 'all')
            overwrite = bool(payload.get('overwrite', False))
            if cables != 'all':
                cables = [int(value) for value in cables]
        except (ValueError, TypeError, AttributeError):
            return JsonResponse({'errors': [{'message': _('Invalid request.')}]}, status=400)

        written = write_cable_lengths(room, request.user, cables, overwrite)
        return JsonResponse({'written': written, **room_report(room, request.user)})


class RoomCablePreviewView(View):
    """
    What the cables of the room would become with the trays sent by the tray editor. Nothing is saved.
    Body: {"trays": [{"id", "name", "category", "elevation", "width", "depth", "path"}, ...]}
    """
    def post(self, request, pk):
        if not request.user.is_authenticated:
            return JsonResponse({'errors': [{'message': _('Authentication required.')}]}, status=403)
        room = get_object_or_404(Room.objects.restrict(request.user, 'view'), pk=pk)
        try:
            trays = draft_trays(room, json.loads(request.body)['trays'])
        except (ValueError, TypeError, KeyError, AttributeError):
            return JsonResponse({'errors': [{'message': _('Invalid request.')}]}, status=400)
        return JsonResponse(room_report(room, request.user, trays=trays))
