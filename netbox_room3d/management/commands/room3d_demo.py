from django.core.management.base import BaseCommand
from django.db import transaction

from dcim.models import (
    Cable, Device, DeviceRole, DeviceType, FrontPort, Interface, Location, Manufacturer, PortMapping, Rack, RackRole,
    RearPort, Site,
)

from netbox_room3d.models import CableTray, RackPlacement, Room


class Command(BaseCommand):
    help = 'Create a demonstration site with one room, two rows of racks, devices, cable trays and cables.'

    @transaction.atomic
    def handle(self, *args, **options):
        site, _ = Site.objects.get_or_create(slug='room3d-demo', defaults={'name': 'Room 3D demo'})
        location, _ = Location.objects.get_or_create(
            site=site, slug='server-room-a', defaults={'name': 'Server room A'}
        )
        manufacturer, _ = Manufacturer.objects.get_or_create(slug='room3d-generic', defaults={'name': 'Generic'})

        roles = {}
        for slug, name, color in (
            ('room3d-server', 'Server', '2196f3'),
            ('room3d-switch', 'Switch', '4caf50'),
            ('room3d-storage', 'Storage', 'ff9800'),
            ('room3d-patch-panel', 'Patch panel', '9e9e9e'),
        ):
            roles[slug], _ = DeviceRole.objects.get_or_create(slug=slug, defaults={'name': name, 'color': color})

        types = {}
        for slug, model, u_height, full_depth in (
            ('room3d-server-1u', 'Server 1U', 1, True),
            ('room3d-server-2u', 'Server 2U', 2, True),
            ('room3d-switch-1u', 'Switch 1U', 1, False),
            ('room3d-storage-4u', 'Storage 4U', 4, True),
            ('room3d-patch-1u', 'Patch panel 1U', 1, False),
        ):
            types[slug], _ = DeviceType.objects.get_or_create(
                manufacturer=manufacturer, slug=slug,
                defaults={'model': model, 'u_height': u_height, 'is_full_depth': full_depth},
            )

        network_role, _ = RackRole.objects.get_or_create(
            slug='room3d-network', defaults={'name': 'Network', 'color': '4caf50'}
        )

        room, _ = Room.objects.get_or_create(
            location=location,
            defaults={'width': 7200, 'depth': 6000, 'height': 3000, 'raised_floor': 400, 'tile_size': 600},
        )

        # Two rows of five racks facing each other across a cold aisle
        rows = (
            ('A', 1500, 180),   # row A: fronts towards Y max
            ('B', 3700, 0),     # row B: fronts towards Y = 0
        )
        created_devices = 0
        for row_name, y, rotation in rows:
            for index in range(5):
                name = f'{row_name}{index + 1:02d}'
                network = index == 2
                rack, _ = Rack.objects.get_or_create(
                    site=site, location=location, name=name,
                    defaults={
                        'u_height': 42, 'width': 19,
                        'outer_width': 800 if network else 600, 'outer_depth': 1000, 'outer_height': 2000,
                        'outer_unit': 'mm',
                        'role': network_role if network else None,
                    },
                )
                x = 1500 + index * 600 + (100 if index >= 2 else 0) + (100 if index > 2 else 0)
                placement = RackPlacement(room=room, rack=rack, x=x, y=y, rotation=rotation)
                if not RackPlacement.objects.filter(rack=rack).exists():
                    placement.full_clean()
                    placement.save()

                if Device.objects.filter(rack=rack).exists():
                    continue

                if network:
                    layout = [
                        (42, 'room3d-patch-1u', 'room3d-patch-panel', 'pp'),
                        (41, 'room3d-patch-1u', 'room3d-patch-panel', 'pp'),
                        (39, 'room3d-switch-1u', 'room3d-switch', 'sw'),
                        (38, 'room3d-switch-1u', 'room3d-switch', 'sw'),
                        (36, 'room3d-switch-1u', 'room3d-switch', 'core'),
                    ]
                else:
                    layout = [(42, 'room3d-switch-1u', 'room3d-switch', 'tor')]
                    layout += [(u, 'room3d-server-1u', 'room3d-server', 'srv') for u in range(30, 40 - index)]
                    layout += [(u, 'room3d-server-2u', 'room3d-server', 'srv') for u in range(12, 12 + 2 * (3 + index), 2)]
                    layout += [(u, 'room3d-storage-4u', 'room3d-storage', 'sto') for u in range(2, 2 + 4 * (1 + index % 2), 4)]

                for number, (position, type_slug, role_slug, prefix) in enumerate(layout, start=1):
                    Device.objects.create(
                        name=f'{prefix}-{name.lower()}-{number:02d}',
                        site=site, location=location, rack=rack,
                        device_type=types[type_slug], role=roles[role_slug],
                        position=position, face='front',
                    )
                    created_devices += 1

        self.stdout.write(self.style.SUCCESS(
            f'Room {room} (id {room.pk}): {room.placements.count()} racks placed, {created_devices} devices created.'
        ))

        # Cable trays: one ladder above each row, a link between them and a run under the floor. Only in a room
        # without trays: trays deleted or changed since the first run are left as they are.
        trays = 0
        demo_trays = () if CableTray.objects.filter(room=room).exists() else (
            ('Overhead A', 2300, [[900, 1500], [4700, 1500]]),
            ('Overhead B', 2300, [[900, 3700], [4700, 3700]]),
            ('Cross link', 2450, [[900, 1500], [900, 3700]]),
            ('Underfloor', -300, [[2800, 900], [2800, 4300]]),
        )
        for name, elevation, path in demo_trays:
            tray = CableTray(room=room, name=name, elevation=elevation, path=path)
            tray.full_clean()
            tray.save()
            trays += 1

        # Cables: each top-of-rack switch to the core switch of its row, the two cores together,
        # and one server to its top-of-rack switch
        def interface(device, name):
            return Interface.objects.get_or_create(device=device, name=name, defaults={'type': '1000base-t'})[0]

        def connect(a, a_port, b, b_port):
            if a is None or b is None:
                return 0
            first, second = interface(a, a_port), interface(b, b_port)
            if first.cable_id or second.cable_id:
                return 0
            Cable(a_terminations=[first], b_terminations=[second]).save()
            return 1

        def device(name):
            return Device.objects.filter(site=site, name=name).first()

        cables = 0
        for row in ('a', 'b'):
            core = device(f'core-{row}03-05')
            for port, rack in enumerate(('01', '02', '04', '05'), start=1):
                cables += connect(device(f'tor-{row}{rack}-01'), 'uplink1', core, f'eth{port}')
        cables += connect(device('core-a03-05'), 'eth10', device('core-b03-05'), 'eth10')
        cables += connect(device('srv-a01-02'), 'eth0', device('tor-a01-01'), 'eth1')

        self.stdout.write(self.style.SUCCESS(f'{trays} cable trays and {cables} cables created.'))

        # Links through patch panels: a copper one and a fibre one, from row A to row B. Each goes server ->
        # patch panel of its row -> trunk across the room -> patch panel of the other row -> server.
        def panel_port(panel, number, kind):
            rear, _ = RearPort.objects.get_or_create(device=panel, name=f'R{number}', defaults={'type': kind, 'positions': 1})
            front, _ = FrontPort.objects.get_or_create(device=panel, name=f'F{number}', defaults={'type': kind, 'positions': 1})
            PortMapping.objects.get_or_create(
                device=panel, front_port=front, rear_port=rear,
                defaults={'front_port_position': 1, 'rear_port_position': 1},
            )
            return front, rear

        def link(a_name, b_name, port, panels, kind, cable_type):
            a, b = device(a_name), device(b_name)
            panel_a, panel_b = device(panels[0]), device(panels[1])
            if None in (a, b, panel_a, panel_b):
                return 0
            front_a, rear_a = panel_port(panel_a, 1, kind)
            front_b, rear_b = panel_port(panel_b, 1, kind)
            end_a = Interface.objects.get_or_create(device=a, name=port, defaults={'type': interface_type})[0]
            end_b = Interface.objects.get_or_create(device=b, name=port, defaults={'type': interface_type})[0]
            made = 0
            for first, second in ((end_a, front_a), (rear_a, rear_b), (front_b, end_b)):
                if first.cable_id or second.cable_id:
                    continue
                Cable(a_terminations=[first], b_terminations=[second], type=cable_type).save()
                made += 1
            return made

        interface_type = '1000base-t'
        links = link('srv-a05-02', 'srv-b05-02', 'eth1', ('pp-a03-01', 'pp-b03-01'), '8p8c', 'cat6')
        interface_type = '10gbase-x-sfpp'
        links += link('srv-a01-03', 'sto-b02-15', 'fc0', ('pp-a03-02', 'pp-b03-02'), 'lc', 'mmf-om4')
        self.stdout.write(self.style.SUCCESS(f'{links} cables of links through patch panels created.'))
