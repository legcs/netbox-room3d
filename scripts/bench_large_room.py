# Timings of the plugin on a large room, built for the occasion in a transaction that is rolled back:
# ROWS x PER_ROW racks, trays above the rows and across them, and CABLES cables between racks picked at random.
#   docker compose exec -T netbox /opt/netbox/venv/bin/python /opt/netbox/netbox/manage.py shell < scripts/bench_large_room.py
# Sizes can be given in the environment: BENCH_ROWS, BENCH_PER_ROW, BENCH_CABLES.
import os
import random
import time
import uuid
from types import SimpleNamespace

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction

from dcim.models import (
    Cable, Device, DeviceRole, DeviceType, FrontPort, Interface, Location, Manufacturer, PortMapping, Rack, RearPort, Site,
)
from netbox.context import current_request
from netbox_room3d.cables import adopt_lengths, room_report, update_lengths, write_cable_lengths
from netbox_room3d.links import room_links
from netbox_room3d.models import CableTray, RackPlacement, Room
from netbox_room3d.scene import build_scene
from netbox_room3d.signals import _flush, schedule

ROWS = int(os.environ.get('BENCH_ROWS', 10))
PER_ROW = int(os.environ.get('BENCH_PER_ROW', 20))
CABLES = int(os.environ.get('BENCH_CABLES', 3000))
# Links through patch panels: device -> panel of its rack -> trunk -> panel of the other rack -> device (3 cables)
LINKS = int(os.environ.get('BENCH_LINKS', 300))
random.seed(1)
# Computed in this process, to time it; see the end for the background worker
config = settings.PLUGINS_CONFIG.setdefault('netbox_room3d', {})
background = config.get('auto_lengths_background')
config['auto_lengths_background'] = False
user = get_user_model().objects.filter(is_superuser=True).first()
timings = []


def timed(name, fn):
    start = time.perf_counter()
    result = fn()
    elapsed = time.perf_counter() - start
    timings.append((name, elapsed))
    print(f'{name:<58} {elapsed:8.2f} s', flush=True)
    return result


class Rollback(Exception):
    pass


try:
    with transaction.atomic():
        site = Site.objects.create(name='Bench site', slug='bench-site')
        location = Location.objects.create(site=site, name='Bench room', slug='bench-room')
        maker = Manufacturer.objects.get_or_create(slug='bench', defaults={'name': 'Bench'})[0]
        kind = DeviceType.objects.create(manufacturer=maker, model='Bench 1U', slug='bench-1u', u_height=1)
        role = DeviceRole.objects.get_or_create(slug='bench', defaults={'name': 'Bench', 'color': '2196f3'})[0]
        racks_count = ROWS * PER_ROW
        room = Room.objects.create(location=location, width=PER_ROW * 600 + 2400, depth=ROWS * 2400 + 1200,
                                   height=3500, tile_size=600)

        def build():
            racks = Rack.objects.bulk_create([
                Rack(site=site, location=location, name=f'R{row:02d}-{n:02d}', u_height=42, width=19,
                     outer_width=600, outer_depth=1000, outer_height=2000, outer_unit='mm', status='active')
                for row in range(ROWS) for n in range(PER_ROW)
            ])
            placements = []
            for index, rack in enumerate(racks):
                row, n = divmod(index, PER_ROW)
                placements.append(RackPlacement(room=room, rack=rack, x=1200 + n * 600 + 300, y=1200 + row * 2400 + 500,
                                                rotation=0 if row % 2 else 180))
            RackPlacement.objects.bulk_create(placements)
            for row in range(ROWS):
                y = 1200 + row * 2400 + 500
                CableTray.objects.create(room=room, name=f'Row {row}', elevation=2300,
                                         path=[[900, y], [1200 + PER_ROW * 600 + 300, y]])
            CableTray.objects.create(room=room, name='Spine west', elevation=2450,
                                     path=[[900, 1700], [900, 1200 + (ROWS - 1) * 2400 + 500]])
            CableTray.objects.create(room=room, name='Spine east', elevation=2450,
                                     path=[[1200 + PER_ROW * 600 + 300, 1700], [1200 + PER_ROW * 600 + 300, 1200 + (ROWS - 1) * 2400 + 500]])
            # Two devices a rack, enough ports for the cables
            ports = max(4, (CABLES + LINKS) * 2 // (racks_count * 2) + 4)
            devices = []
            for rack in racks:
                for position in (40, 20):
                    device = Device(site=site, location=location, rack=rack, position=position, face='front',
                                    device_type=kind, role=role, name=f'{rack.name}-u{position}')
                    device.save()
                    devices.append(device)
            Interface.objects.bulk_create([
                Interface(device=device, name=f'p{p}', type='1000base-t') for device in devices for p in range(ports)
            ])
            return devices

        devices = timed(f'build: {racks_count} racks, {racks_count * 2} devices, trays', build)

        def cable_all():
            free = {device.pk: list(Interface.objects.filter(device=device).order_by('pk')) for device in devices}
            made = 0
            while made < CABLES:
                a, b = random.sample(devices, 2)
                if not free[a.pk] or not free[b.pk]:
                    continue
                Cable(a_terminations=[free[a.pk].pop()], b_terminations=[free[b.pk].pop()], type='cat6').save()
                made += 1
            return made

        # Cables created in one transaction: the plugin only notes the room (no computation until the commit)
        timed(f'create {CABLES} cables in one transaction (NetBox + signals)', cable_all)

        def link_all():
            panels = {}
            for rack in Rack.objects.filter(location=location):
                panels[rack.pk] = Device.objects.create(site=site, location=location, rack=rack, position=2, face='front',
                                                        device_type=kind, role=role, name=f'{rack.name}-pp')
            used = {}
            taken = set(Interface.objects.filter(device__in=devices, cable__isnull=False).values_list('pk', flat=True))
            spare = {device.pk: [i for i in Interface.objects.filter(device=device).order_by('-pk') if i.pk not in taken]
                     for device in devices}
            made = 0
            while made < LINKS:
                a, b = random.sample(devices, 2)
                if a.rack_id == b.rack_id or not spare[a.pk] or not spare[b.pk]:
                    continue
                ends = []
                for device in (a, b):
                    panel = panels[device.rack_id]
                    number = used[panel.pk] = used.get(panel.pk, 0) + 1
                    rear = RearPort.objects.create(device=panel, name=f'R{number}', type='8p8c', positions=1)
                    front = FrontPort.objects.create(device=panel, name=f'F{number}', type='8p8c', positions=1)
                    PortMapping.objects.create(device=panel, front_port=front, rear_port=rear,
                                               front_port_position=1, rear_port_position=1)
                    ends.append((device, front, rear))
                Cable(a_terminations=[ends[0][2]], b_terminations=[ends[1][2]], type='cat6a').save()
                for device, front, _rear in ends:
                    Cable(a_terminations=[spare[device.pk].pop()], b_terminations=[front], type='cat6').save()
                made += 1
            return made

        if LINKS:
            timed(f'create {LINKS} links through patch panels ({LINKS * 3} cables)', link_all)

        timed('room_report: routes, fill, order (no links)', lambda: room_report(room, None, links=False))
        report = timed('room_report with end-to-end links', lambda: room_report(room, user))
        cables_only = report['cables']
        timed('room_links alone', lambda: room_links(room, cables_only, Cable.objects.all()))
        print(f'   {len(report["links"])} end-to-end links', flush=True)
        timed('room_report for a user (permissions applied)', lambda: room_report(room, user, links=False))
        timed('build_scene (what the 3D view loads)', lambda: build_scene(room, user))
        routed = sum(1 for cable in report['cables'] if cable['status'] == 'ok')
        print(f'   {len(report["cables"])} cables in the report, {routed} routed', flush=True)

        # First lengths: what `room3d_lengths` or the first commit after installing does
        written = timed('update_lengths: first fill of every cable', lambda: update_lengths(room, mode='managed'))
        print(f'   {written} lengths written', flush=True)
        # The same from a request (the button of the 3D view), with the change log of each cable
        Cable.objects.filter(pk__in=[c['id'] for c in report['cables']]).update(length=None, length_unit=None, _abs_length=None)
        token = current_request.set(SimpleNamespace(id=uuid.uuid4(), user=user))
        try:
            timed('fill every length from a request (with change log)', lambda: write_cable_lengths(room, user))
        finally:
            current_request.reset(token)
        timed('adopt_lengths (before a change)', lambda: adopt_lengths(room))
        timed('update_lengths when nothing changed', lambda: update_lengths(room, mode='managed'))

        # One change committed: what a single cable or device save costs in a large room
        def one_change():
            schedule({room.pk})
            _flush()
        timed('one change in the room (schedule + flush)', one_change)
        # With the worker, the request only queues the room (the room is not committed: the worker finds nothing)
        config['auto_lengths_background'] = True
        timed('one change, handed to the background worker', one_change)
        raise Rollback()
except Rollback:
    pass

if background is None:
    config.pop('auto_lengths_background', None)
else:
    config['auto_lengths_background'] = background
print('rolled back:', not Site.objects.filter(slug='bench-site').exists())
