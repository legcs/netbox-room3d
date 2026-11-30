from django.urls import reverse
from django.utils.html import format_html
from django.utils.translation import gettext as _

from netbox.plugins import PluginTemplateExtension

from .models import Room


class LocationRoomButton(PluginTemplateExtension):
    """
    On a location's page: open its 3D view, or offer to describe the room when it has none yet.
    """
    models = ['dcim.location']

    def buttons(self):
        location = self.context['object']
        user = self.context['request'].user

        room = Room.objects.filter(location=location).first()
        if room is not None:
            if not user.has_perm('netbox_room3d.view_room'):
                return ''
            return format_html(
                '<a href="{}" class="btn btn-primary"><i class="mdi mdi-cube-outline"></i> {}</a>',
                reverse('plugins:netbox_room3d:room_3d', args=[room.pk]),
                _('3D view'),
            )

        if not user.has_perm('netbox_room3d.add_room'):
            return ''
        return format_html(
            '<a href="{}?site={}&location={}" class="btn btn-outline-primary">'
            '<i class="mdi mdi-cube-outline"></i> {}</a>',
            reverse('plugins:netbox_room3d:room_add'),
            location.site_id,
            location.pk,
            _('Describe the room'),
        )


template_extensions = [LocationRoomButton]
