from django.utils.translation import gettext_lazy as _

from netbox.plugins import PluginMenu, PluginMenuButton, PluginMenuItem

menu = PluginMenu(
    label=_('Rooms 3D'),
    icon_class='mdi mdi-cube-outline',
    groups=(
        (_('Rooms'), (
            PluginMenuItem(
                link='plugins:netbox_room3d:room_list',
                link_text=_('Rooms'),
                permissions=['netbox_room3d.view_room'],
                buttons=(
                    PluginMenuButton(
                        link='plugins:netbox_room3d:room_add',
                        title=_('Add'),
                        icon_class='mdi mdi-plus-thick',
                        permissions=['netbox_room3d.add_room'],
                    ),
                ),
            ),
            PluginMenuItem(
                link='plugins:netbox_room3d:cabletray_list',
                link_text=_('Cable trays'),
                permissions=['netbox_room3d.view_cabletray'],
                buttons=(
                    PluginMenuButton(
                        link='plugins:netbox_room3d:cabletray_add',
                        title=_('Add'),
                        icon_class='mdi mdi-plus-thick',
                        permissions=['netbox_room3d.add_cabletray'],
                    ),
                ),
            ),
            PluginMenuItem(
                link='plugins:netbox_room3d:rackplacement_list',
                link_text=_('Rack placements'),
                permissions=['netbox_room3d.view_rackplacement'],
                buttons=(
                    PluginMenuButton(
                        link='plugins:netbox_room3d:rackplacement_add',
                        title=_('Add'),
                        icon_class='mdi mdi-plus-thick',
                        permissions=['netbox_room3d.add_rackplacement'],
                    ),
                ),
            ),
        )),
    ),
)
